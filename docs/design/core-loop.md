# 核心循环与输出解析设计

本文档说明无状态核心循环 `runCoreLoop` 的双层执行流程、CST-Pilot 风格强打断 Steering 与 Follow-up 排队机制，以及模型输出解析和协议回注规则。顶层宿主调度见 [runtime.md](runtime.md)，各生命周期时机的 Hook 契约见 [hooks.md](hooks.md)，会话层状态机见 [session.md](session.md)。

源码位置：`src/loops/core-loop.ts`、`src/loops/prompts.ts`、`src/llm/client.ts`、`src/llm/parser.ts`、`src/trace/logger.ts`

## 一、双层循环执行流程

`runCoreLoop(params)` 不持有内部状态，也不原地修改调用方传入的 `messages`。运行时由 `AgentRuntime` 注入当前会话的 `sessionId`、`userId`、`projectPath` 与队列句柄，内部由外层 Follow-up 排队循环与内层「工具调用 + 强打断 Steering」循环共同运行。

```mermaid
flowchart TD
    START["agent_start: 拷贝 messages 并初始化待投递输入"] --> OUTER{"外层循环"}
    OUTER --> INNER{"hasMoreToolCalls 或存在 pendingMessages ?"}

    INNER -- 否 --> FU{"Follow-up 队列有消息 ?"}
    FU -- 是 --> DEQUEUE["出队 1 条 Follow-up 写入 pendingMessages"]
    DEQUEUE --> OUTER
    FU -- 否 --> DONE["agent_end 并返回 AgentRunResult"]

    INNER -- 是 --> MAX{"达到 maxSteps ?"}
    MAX -- 是 --> STOP["写入上限中止回复并退出"]
    MAX -- 否 --> TS["turn_start: 合并待投递消息并记录 steerBaseline"]
    TS --> BL["before_llm_request: Hook 裁剪/压缩/注入"]
    BL --> RACE["调用 llm.stream 或 llm.chat 并与 Steering 抢占竞态"]

    RACE -- 抢占点 A: 被 Steering 强打断 --> STEER_LLM["中止请求，写入 steered 标记，拉取 steering 队列"]
    STEER_LLM --> INNER

    RACE -- 正常返回 --> PARSE["parseModelOutput + after_llm_response Hook"]
    PARSE --> KIND{"决策类型"}
    KIND -- final_answer --> ANS["写入 assistant 回复并触发 turn_end"]
    ANS --> DRAIN1["检查 steering 队列"]
    DRAIN1 --> INNER

    KIND -- tool_call --> TOOLS["按序执行工具 (before_tool_call -> execute -> after_tool_call)"]
    TOOLS -- 抢占点 B: 执行中被 Steering 打断 --> SKIP["中止当前工具，跳过剩余工具并补齐合法 tool 消息"]
    SKIP --> OBS["按协议回注 Observation 并触发 turn_end"]
    TOOLS -- 全部完成 --> OBS
    OBS --> DRAIN2["拉取 steering 队列并继续内层循环"]
    DRAIN2 --> INNER
```

## 二、CST-Pilot 风格强打断 Steering

参照 `cst-pilot` 的 `SteeringPreemptSignal` 设计，单会话队列维护单调递增的 `steeringEpoch`。循环在 `runAgentStart` 之前即锁定 `turnSteerBaseline`，并在每次消费 Steering 或 Follow-up 队列时刷新基线，确保只响应此后新到达的转向指令，同时覆盖首步请求前的微任务窗口。

1. **抢占点 A（LLM 请求进行中）**：`raceWithPreempt` 将外部取消信号与抢占等待器合并为当前步的 `AbortController`。新 Steering 入队后立刻中止底层 HTTP 请求，写入带 `steered: true` 的助手标记，不保留残缺工具调用，随后立刻消费 Steering 队列开始新回合。
2. **抢占点 B（多工具顺序执行期间）**：正在运行的工具收到 `AbortSignal` 立即取消。同一批次里尚未执行的后续工具全部跳过，并逐条补写合法的 `role: 'tool'` 跳过结果，保持 OpenAI 协议 1-to-1 配对完整。
3. **与 Follow-up 排队的区别**：Steering 走高优先级立即抢占路径。Follow-up 不打断当前回答或工具链，等内层循环自然结束后由外层循环逐条出队衔接执行。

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

1. **思考过程隔离与双协议流式回传**：`reasoning_content`、`reasoning`、`<think>`、`<thought>` 和 `Thought:` 都会归入 `thought`，保存在内部消息与 `TraceEvent` 中供观测，默认不拼接回后续发给模型的 `content`。`OpenAIAdapter` 默认优先使用 OpenAI Responses API（`apiMode = 'auto'`，固定 `store: false`，多步工具调用原样回传 `reasoningItems` 与 `function_call` / `function_call_output` 配对），仅在上游明确不支持 `/responses` 时自动降级到 Chat Completions 并兼容 DeepSeek `reasoning_content` 字段。当上层通过 `AgentRuntime.subscribeStream` 订阅流式事件时，主循环自动调用 `llm.stream()`（否则回退 `llm.chat()`），经 `createVisibleTextStreamFilter` 缓冲跨分片 UTF-16 代理对（CJK 扩展 B-I 与 Emoji）并剥离跨分片 `<think>` / `<tool_call>` 标签，遇到工具调用、强打断转向、取消或异常时发出 `reset` 事件清空临时草稿。
2. **参数容错**：参数字符串为空时解析为 `{}`。JSON 损坏或非对象时不抛异常，写入 `ToolCall.parseError`，交由工具执行层包装为错误 Observation 回传给模型自纠。
3. **多协议兼容**：优先走 OpenAI 原生 `tool_calls`，并回退支持 `<tool_call>{...}</tool_call>` 和经典 ReAct `Action / Action Input` 文本格式。

## 四、协议不变量与异常策略

| 场景 | 处理策略 | 保障的不变量 |
| --- | --- | --- |
| 原生工具调用（`native`） | 写入 `assistant(toolCalls)` 后逐条写入同 `toolCallId` 的 `role: 'tool'` | 严格满足 OpenAI `tool_calls` 与 `tool` 消息 1-to-1 配对 |
| 文本格式回退调用（`text_fallback`） | 写入普通 `assistant` 后，将结果合并写入 `role: 'user'` 的 `[Observation]` | 避免向 OpenAI 协议发送孤立 `role: 'tool'` 引发 400 错误 |
| 工具解析校验失败，或被拦截与执行抛错 | 封装为 `ok: false` 的结果照常回注，循环继续 | 模型可读取报错并在下一轮修正参数 |
| 被 Steering 抢占 | 丢弃未完成的模型调用或补齐跳过工具的 `role: 'tool'` 消息 | 转向后上下文始终合法闭合，不触发协议报错 |
| LLM 接口报错或主动取消 | 放弃工作副本，返回原始 `baseMessages` 且 `newMessages` 为空 | 历史中不残留未闭合对话，支持直接重试 |
| 触及 `maxSteps` 上限 | 追加一条 `assistant` 中止提示后返回 `status = max_steps_exceeded` | 对话历史合法闭合，防止死循环与无限消耗 Token |

## 五、Trace 事件序列

单次 `runCoreLoop()` 产出的所有 `TraceEvent` 均带有 `loopName = 'core'`，可通过参数 `onTrace` 实时消费或从 `result.traces` 统一读取：

1. `run_start` / `turn_start` / `turn_end`：记录循环起止与每轮待投递消息数。
2. `llm_request` / `llm_response`：请求侧记录消息数与工具数。响应侧记录实际协议接口（`responses` 或 `chat_completions`）、决策类型与协议来源，同时记录耗时和 Token 用量。
3. `tool_call` / `tool_result`：调用前记录工具名、入参与解析错误。执行后记录状态、输出摘要与耗时。
4. `steered` / `follow_up_dequeued` / `hook_error`：记录强打断转向、排队出队与 Hook 隔离异常。
5. `run_complete` / `max_steps_reached` / `error`：记录终止状态与原因。
