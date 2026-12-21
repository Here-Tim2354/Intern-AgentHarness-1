# ReAct 循环与输出解析架构

本文档说明 `ReActAgent` 的核心执行循环、模型输出解析管道、协议回注规则及异常恢复机制。

源码位置：`src/core/react-loop.ts`、`src/core/prompt.ts`、`src/llm/client.ts`、`src/llm/parser.ts`、`src/trace/logger.ts`

## 一、单次请求执行时序

一次 `agent.run(userInput)` 在单次调用内循环执行「推理 → 行动 → 观察」，直到模型输出最终答案、触及最大步数或发生接口异常。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Agent as ReActAgent
    participant LLM as LLMClient (OpenAIAdapter)
    participant Parser as parseModelOutput
    participant Reg as ToolRegistry
    participant Trace as TraceLogger

    User->>Agent: run(userInput)
    Agent->>Agent: 写入 user 消息并记录 turnStartIndex
    Agent->>Trace: run_start

    loop step = 1 .. maxSteps
        Agent->>Trace: llm_request
        Agent->>LLM: chat(messages, tools)
        LLM-->>Agent: RawLLMResponse
        Agent->>Parser: parseModelOutput(raw)
        Parser-->>Agent: ParsedModelOutput
        Agent->>Trace: llm_response

        alt kind == final_answer
            Agent->>Agent: 写入 assistant 最终回复
            Agent->>Trace: run_complete
            Agent-->>User: AgentRunResult (completed)
        else kind == tool_call
            Agent->>Agent: 写入 assistant 行动消息
            loop 遍历本步 toolCalls
                Agent->>Trace: tool_call
                Agent->>Reg: execute(call, sessionId, step)
                Reg-->>Agent: ToolResult (ok 或结构化错误)
                Agent->>Trace: tool_result
            end
            Agent->>Agent: 按协议回注 Observation 到 messages
        end
    end

    Agent->>Agent: 写入安全中止 assistant 消息
    Agent->>Trace: max_steps_reached
    Agent-->>User: AgentRunResult (max_steps_exceeded)
```

## 二、主循环状态与异常分支

```mermaid
flowchart TD
    START["Step 1: 写入 user 消息并记录 turnStartIndex"] --> LOOP{"step <= maxSteps ?"}
    LOOP -- 否 --> MAX["写入上限中止 assistant 消息"]
    MAX --> RET_MAX["返回 status = max_steps_exceeded"]

    LOOP -- 是 --> CALL_LLM["Step 2: 调用 llm.chat"]
    CALL_LLM -- 抛出异常 --> ROLLBACK["回滚 messages 至 turnStartIndex"]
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
const turnStartIndex = this.messages.length;
this.messages.push({ role: 'user', content: userInput });

try {
  for (let step = 1; step <= this.maxSteps; step += 1) {
    const raw = await this.llm.chat({ messages: this.messages, tools });
    const parsed = parseModelOutput(raw);

    if (parsed.kind === 'final_answer') {
      this.messages.push({ role: 'assistant', content: parsed.answer, thought: parsed.thought });
      return this.buildResult('completed', parsed.answer, step, logger.getEvents());
    }

    this.messages.push({
      role: 'assistant',
      content: parsed.content ?? null,
      thought: parsed.thought,
      toolCalls: parsed.toolCalls,
      protocol: parsed.protocol,
    });

    const results = [];
    for (const call of parsed.toolCalls) {
      results.push(await this.registry.execute(call, { sessionId: this.sessionId, step }));
    }

    if (parsed.protocol === 'native') {
      for (const r of results) {
        this.messages.push({ role: 'tool', toolCallId: r.toolCallId, toolName: r.toolName, content: r.content, isError: !r.ok });
      }
    } else {
      this.messages.push({ role: 'user', content: formatFallbackObservations(results) });
    }
  }

  this.messages.push({ role: 'assistant', content: stopAnswer });
  return this.buildResult('max_steps_exceeded', stopAnswer, executedSteps, logger.getEvents());
} catch (err) {
  this.messages.length = turnStartIndex;
  return this.buildResult('error', `执行失败：${errorMessage}`, executedSteps, logger.getEvents(), errorMessage);
}
```

## 三、LLM 输出解析管道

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
2. **参数容错**：参数字符串为空时解析为 `{}`；JSON 损坏或非对象时不抛异常，写入 `ToolCall.parseError`，交由工具执行层包装为错误 Observation 回传给模型自纠。
3. **多协议兼容**：优先走 OpenAI 原生 `tool_calls`，同时兜底 `<tool_call>{...}</tool_call>` 和经典 ReAct `Action / Action Input` 文本格式。

## 四、协议不变量与异常策略

| 场景 | 处理策略 | 保障的不变量 |
| --- | --- | --- |
| 原生工具调用（`native`） | 写入 `assistant(toolCalls)` 后逐条写入同 `toolCallId` 的 `role: 'tool'` | 严格满足 OpenAI `tool_calls` 与 `tool` 消息 1-to-1 配对 |
| 文本兜底调用（`text_fallback`） | 写入普通 `assistant` 后，将结果合并写入 `role: 'user'` 的 `[Observation]` | 避免向 OpenAI 协议发送孤立 `role: 'tool'` 引发 400 错误 |
| 工具解析、校验或执行失败 | 封装为 `ok: false` 的结果照常回注，循环继续 | 模型可读取报错并在下一轮修正参数 |
| LLM 接口报错（超时/网络/鉴权） | 将 `this.messages` 回滚至 `turnStartIndex` 并返回 `status = error` | 历史中不残留未闭合对话，支持直接重试 |
| 触及 `maxSteps` 上限 | 追加一条 `assistant` 中止提示后返回 `status = max_steps_exceeded` | 对话历史合法闭合，防止死循环与无限消耗 Token |

## 五、Trace 事件序列

单次 `run()` 按执行顺序产出以下事件，可通过构造选项 `onTrace` 实时消费或从 `result.traces` 统一读取：

1. `run_start`：记录用户输入长度与当前历史长度。
2. `llm_request` / `llm_response`：记录请求消息数、工具数、决策类型、协议来源、耗时与 Token 用量。
3. `tool_call` / `tool_result`：记录工具名、入参、解析错误、执行状态、输出摘要与耗时。
4. `run_complete` / `max_steps_reached` / `error`：记录终止状态与原因。
