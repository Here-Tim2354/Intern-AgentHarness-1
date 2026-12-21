# ReAct 循环与输出解析架构

本文档说明无状态函数 `runAgentLoop` 的执行循环与异常处理方式，并列出模型输出解析流程和协议回注规则。

源码位置：`src/core/react-loop.ts`、`src/core/prompt.ts`、`src/llm/client.ts`、`src/llm/parser.ts`、`src/trace/logger.ts`

## 一、单次请求执行时序

一次 `runAgentLoop(params)` 基于传入的 `messages` 副本循环执行「推理 → 行动 → 观察」，直到模型输出最终答案、触及最大步数或发生接口异常，不原地修改调用方数组。

```mermaid
sequenceDiagram
    actor Caller as 调用方 (SessionManager)
    participant Loop as runAgentLoop
    participant LLM as LLMClient (OpenAIAdapter)
    participant Parser as parseModelOutput
    participant Reg as ToolRegistry
    participant Trace as TraceLogger

    Caller->>Loop: runAgentLoop(messages, userInput, ...)
    Loop->>Loop: 拷贝 messages 并写入 user 消息
    Loop->>Trace: run_start

    loop step = 1 .. maxSteps
        Loop->>Loop: 执行可选 transformContext(working)
        Loop->>Trace: llm_request
        Loop->>LLM: chat(requestMessages, tools)
        LLM-->>Loop: RawLLMResponse
        Loop->>Parser: parseModelOutput(raw)
        Parser-->>Loop: ParsedModelOutput
        Loop->>Trace: llm_response

        alt kind == final_answer
            Loop->>Loop: 写入 assistant 最终回复
            Loop->>Trace: run_complete
            Loop-->>Caller: AgentRunResult (messages + newMessages)
        else kind == tool_call
            Loop->>Loop: 写入 assistant 行动消息
            loop 遍历本步 toolCalls
                Loop->>Trace: tool_call
                Loop->>Reg: execute(call, sessionId, step)
                Reg-->>Loop: ToolResult (ok 或结构化错误)
                Loop->>Trace: tool_result
            end
            Loop->>Loop: 按协议回注 Observation 到 working
        end
    end

    Loop->>Loop: 写入安全中止 assistant 消息
    Loop->>Trace: max_steps_reached
    Loop-->>Caller: AgentRunResult (max_steps_exceeded)
```

## 二、主循环状态与异常分支

```mermaid
flowchart TD
    START["Step 1: 拷贝 messages 并写入 user 消息"] --> LOOP{"step <= maxSteps ?"}
    LOOP -- 否 --> MAX["写入上限中止 assistant 消息"]
    MAX --> RET_MAX["返回 status = max_steps_exceeded"]

    LOOP -- 是 --> CTX["可选 transformContext(working)"]
    CTX --> CALL_LLM["Step 2: 调用 llm.chat"]
    CALL_LLM -- 抛出异常 --> ROLLBACK["放弃 working，返回未修改的 baseMessages"]
    ROLLBACK --> RET_ERR["记录 error Trace 并返回 status = error"]

    CALL_LLM -- 返回响应 --> PARSE["调用 parseModelOutput"]
    PARSE --> KIND{"决策类型"}

    KIND -- final_answer --> APPEND_ANS["写入 assistant 最终回复"]
    APPEND_ANS --> RET_OK["返回 status = completed"]

    KIND -- tool_call --> EXEC["Step 3: 逐个调用 ToolRegistry.execute"]
    EXEC --> PROTO{"工具调用协议来源"}
    PROTO -- native --> OBS_TOOL["Step 4: 逐条写入 role = tool 消息"]
    PROTO -- text_fallback --> OBS_USER["Step 4: 合并写入 role = user Observation"]
    OBS_TOOL --> NEXT["step + 1"]
    OBS_USER --> NEXT
    NEXT --> LOOP
```

### 主循环核心代码骨架

```ts
export async function runAgentLoop(params: AgentLoopParams): Promise<AgentRunResult> {
  const baseMessages = params.messages?.length
    ? params.messages.map((m) => ({ ...m }))
    : createInitialMessages(params.systemPrompt);
  const working = [...baseMessages];
  const turnStartIndex = working.length;
  working.push({ role: 'user', content: params.userInput });

  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      const requestMessages = params.transformContext
        ? await params.transformContext(working)
        : working;
      const raw = await params.llm.chat({ messages: requestMessages, tools });
      const parsed = parseModelOutput(raw);

      if (parsed.kind === 'final_answer') {
        working.push({ role: 'assistant', content: parsed.answer, thought: parsed.thought });
        return { status: 'completed', answer: parsed.answer, steps: step, sessionId, messages: working, newMessages: working.slice(turnStartIndex), traces };
      }

      working.push({ role: 'assistant', content: parsed.content ?? null, thought: parsed.thought, toolCalls: parsed.toolCalls, protocol: parsed.protocol });

      const results = [];
      for (const call of parsed.toolCalls) {
        results.push(await params.registry.execute(call, { sessionId, step }));
      }

      if (parsed.protocol === 'native') {
        for (const r of results) {
          working.push({ role: 'tool', toolCallId: r.toolCallId, toolName: r.toolName, content: r.content, isError: !r.ok });
        }
      } else {
        working.push({ role: 'user', content: formatFallbackObservations(results) });
      }
    }

    working.push({ role: 'assistant', content: stopAnswer });
    return { status: 'max_steps_exceeded', answer: stopAnswer, steps: executedSteps, sessionId, messages: working, newMessages: working.slice(turnStartIndex), traces };
  } catch (err) {
    return { status: 'error', answer: `执行失败：${errorMessage}`, steps: executedSteps, sessionId, messages: baseMessages, newMessages: [], traces, error: errorMessage };
  }
}
```

## 三、LLM 输出解析流程

`src/llm/parser.ts` 按固定优先级从 `RawLLMResponse` 中剥离思考过程、提取工具调用或确定最终答案。

```mermaid
flowchart LR
    RAW["RawLLMResponse"] --> T1["提取 reasoning_content / reasoning"]
    T1 --> T2["剥离 think / thought 标签"]
    T2 --> C1{"存在原生 toolCalls ?"}

    C1 -- 是 --> OUT_NATIVE["tool_call (protocol = native)"]
    C1 -- 否 --> C2{"存在 tool_call 文本标签 ?"}

    C2 -- 是 --> OUT_XML["tool_call (protocol = text_fallback)"]
    C2 -- 否 --> C3{"匹配 Action / Action Input ?"}

    C3 -- 是 --> OUT_REACT["tool_call (protocol = text_fallback)"]
    C3 -- 否 --> OUT_FINAL["提取 Final Answer 或清洗文本作为 final_answer"]
```

### 解析关键规则

1. **思考过程隔离**：`reasoning_content`、`reasoning`、`<think>`、`<thought>` 和 `Thought:` 都会归入 `thought`，保存在内部消息与 `TraceEvent` 中供观测，默认不拼接回后续发给模型的 `content`。
2. **参数容错**：参数字符串为空时解析为 `{}`。JSON 损坏或非对象时不抛异常，写入 `ToolCall.parseError`，交由工具执行层包装为错误 Observation 回传给模型自纠。
3. **多协议兼容**：优先走 OpenAI 原生 `tool_calls`，同时兜底 `<tool_call>{...}</tool_call>` 和经典 ReAct `Action / Action Input` 文本格式。

## 四、协议不变量与异常策略

| 场景 | 处理策略 | 保障的不变量 |
| --- | --- | --- |
| 原生工具调用（`native`） | 写入 `assistant(toolCalls)` 后逐条写入同 `toolCallId` 的 `role: 'tool'` | 严格满足 OpenAI `tool_calls` 与 `tool` 消息 1-to-1 配对 |
| 文本兜底调用（`text_fallback`） | 写入普通 `assistant` 后，将结果合并写入 `role: 'user'` 的 `[Observation]` | 避免向 OpenAI 协议发送孤立 `role: 'tool'` 引发 400 错误 |
| 工具解析、校验或执行失败 | 封装为 `ok: false` 的结果照常回注，循环继续 | 模型可读取报错并在下一轮修正参数 |
| LLM 接口报错（超时/网络/鉴权） | 放弃工作副本，返回原始 `baseMessages` 且 `newMessages` 为空 | 历史中不残留未闭合对话，支持直接重试 |
| 触及 `maxSteps` 上限 | 追加一条 `assistant` 中止提示后返回 `status = max_steps_exceeded` | 对话历史合法闭合，防止死循环与无限消耗 Token |

## 五、Trace 事件序列

单次 `runAgentLoop()` 按执行顺序产出以下事件，可通过参数 `onTrace` 实时消费或从 `result.traces` 统一读取：

1. `run_start`：记录用户输入长度与当前历史长度。
2. `llm_request` / `llm_response`：请求侧记录消息数与工具数。响应侧记录决策类型与协议来源，同时记录耗时和 Token 用量。
3. `tool_call` / `tool_result`：调用前记录工具名、入参与解析错误。执行后记录状态、输出摘要与耗时。
4. `run_complete` / `max_steps_reached` / `error`：记录终止状态与原因。
