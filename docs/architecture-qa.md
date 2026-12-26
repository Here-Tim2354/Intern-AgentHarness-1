# 架构设计题定稿

本文档记录 5 个架构模块的选题与工程方案，覆盖上下文压缩和跨时间记忆召回，同时包含长程任务目标保持、会话并发事件处理以及模型工具协议对比。每个模块各选 1 题，并与本仓 `Intern-AgentHarness-1` 的实际实现口径保持一致。

## 一、选题总表

| 模块 | 选题 | 对应本仓实现 |
| --- | --- | --- |
| 模块一 Context / Performance | 200 轮长对话上下文压缩与流畅衔接 | `src/loops/compaction.ts`、`src/hooks/compaction-hook.ts` |
| 模块二 Memory | 熟悉半个月后追问历史问题的召回策略 | `src/memory/sqlite-store.ts`、`src/hooks/memory-hook.ts`、`src/tools/memory.ts`、`src/loops/memory-dream.ts` |
| 模块三 Task | 长程任务防忘目标方案对比 | `src/tools/todo.ts`、`src/loops/compaction.ts`、`src/memory/sqlite-store.ts` |
| 模块四 Tool / Session Runtime | Session 处于 `busy` 时新消息与异步结果并发处理 | `src/session/queue.ts`、`src/loops/core-loop.ts`、`src/runtime/agent-runtime.ts` |
| 模块五 Runtime 架构对比 | Claude Code 工具输出 vs OpenAI-compatible Function Calling | `src/llm/client.ts`、`src/llm/parser.ts` |

---

## 二、模块一：200 轮长对话上下文压缩与流畅衔接

### 1. 目标与约束

200 轮对话常见痛点有三项。窗口体积随工具大输出线性膨胀、每次改写历史头都会击穿前缀缓存（Prompt Cache）、按字符硬截断容易劈断 `assistant(toolCalls)` 和 `role = 'tool'` 的配对导致接口报错。

### 2. 分层处理流程

```mermaid
flowchart TB
    IN["新请求进入 before_llm_request"] --> TRUNC["工具输出实时截断 (单条上限 4000 字符)"]
    TRUNC --> CHECK{"总字符数 >= maxContextChars ?"}
    CHECK -- 否 --> SEND["原样透传静态 system + 最近历史 + 请求副本注入"]
    CHECK -- 是 --> SPLIT["按完整用户 Turn 边界切分 (保留最近 N 轮原话)"]
    SPLIT --> COMP["独立 runCompactionLoop 生成结构化滚动摘要"]
    COMP -- 成功 --> WRITE["commitWorkingMessages 写回工作历史与 JSONL"]
    COMP -- 超时或报错 --> FALL["规则摘要降级 (提取目标、决定和未完项)"]
    FALL --> WRITE
    WRITE --> SEND
```

### 3. 核心设计要点

| 设计维度 | 具体策略 | 工程收益与权衡 |
| --- | --- | --- |
| 先裁剪低价值体积 | 单条工具输出超过 4000 字符时立即在 `after_tool_call` 截断并附截断标记，思考文本仅存入内部 Trace | 降低压缩触发频率，避免为一条 12KB 日志提前丢弃早期对话 |
| Turn 边界保护 | 只在 `role = 'user'` 的完整轮次起点切分待压区域，绝不劈断工具调用链 | 保证压缩后 `assistant(toolCalls)` 与 `role = 'tool'` 严格 1-to-1 配对 |
| 滚动摘要加近期原文 | 将旧轮折叠为固定结构摘要（用户目标、已确认事实、关键工具结果、未完成事项），并保留最近 `keepRecentTurns` 轮原话 | 兼顾长程连续性与近期指代准确度，防止刚说完的参数失真 |
| 压缩写回防重复触发 | 通过 `commitWorkingMessages` 同步替换运行期工作数组，并向 `.jsonl` 写入 `messages_replaced` 事件 | 避免超过阈值后每一轮都重复触发压缩浪费 Token |
| 前缀缓存友好 | `messages[0]` 静态系统提示词保持字节不变，动态记忆放在请求副本的 `after_system` 位置，仅在跨阈值时批量折叠旧轮 | 绝大多数正常轮次维持缓存前缀命中 |
| 失败兜底 | 摘要模型超时或上游 5xx 时，切换为确定性规则摘要提取关键行 | 聊天主流程保持可用，不会因为后台压缩故障直接报错中断 |

---

## 三、模块二：熟悉半个月后追问历史问题的召回策略

### 1. 场景拆解

用户与助手交流半个月后，历史信息分散在两处。第一处是跨会话提炼出的长期事实与偏好，第二处是散落在旧对话文件中的订单号、报错栈或原话细节。若把全量记录塞进每一轮 `system` 提示词，会同时带来高成本、上下文稀释和旧结论干扰新判断。

### 2. 三层渐进召回架构

| 召回层级 | 触发时机 | 检索与排序 | 上下文放置位置 | 解决的问题 |
| --- | --- | --- | --- | --- |
| 第一层：简要记忆注入 | 每次 `before_llm_request` | 仅取当前 `(userId, projectPath)` 作用域下高优先级活跃条目的标题与短预览，硬上限 **4000 字符** | 当次请求副本的 `after_system` 独立块，不改写 `messages[0]`，不写回对话历史 | 让模型每轮低成本知道用户存在哪些长期背景，判断下一步该直接回答还是深查 |
| 第二层：长期记忆工具深查 | 模型发现简要记忆信息不足，或涉及规则冲突时主动调用 `memory` | 中英文切词 + BM25 词频，叠加重要度与时间衰减，跳过被替代和已归档项 | 标准 `role = 'tool'` 返回值 | 命中后按 `read` 拉取完整正文，支持 `supersede` 替代链确保返回最新结论 |
| 第三层：历史会话原文回查 | 用户追问半个月前的原话、单号或代码片段，且长期记忆未覆盖时 | `search_sessions` 在落盘 `.jsonl` 上做 BM25 检索，再用 `read_session` 按 `offset` 和 `limit` 分页读取 | 标准 `role = 'tool'` 返回值 | 保留未经摘要的原始证据，避免提炼阶段丢细节 |

### 3. 遗忘、冲突与权限边界

1. **双级作用域隔离**：`userId` 与 `projectPath` 由宿主 `AgentRuntime` 强制注入，工具 Schema 禁止模型自填。`projectPath` 为空存全局偏好，有值存项目约束，跨用户和跨项目访问会被存储层拦截。
2. **规则遗忘**：`episodic` 事件记忆默认 30 天过期（每次命中自动顺延 7 天），`semantic` 事实记忆默认不过期。单作用域活跃条目超过 200 条时，跳过置顶 `pinned` 项，按综合分淘汰旧条目。
3. **冲突覆盖**：用户预算、地址或技术选型变化时，调用 `supersede` 建立新旧替代链，旧条目退出默认检索结果，保留审计追溯能力。
4. **周期整理**：每 30 分钟扫描 `dirty = 1` 的作用域执行独立 `runMemoryDreamLoop`，没有新写入直接跳过，降低空闲开销。

---

## 四、模块三：长程任务防忘目标方案对比

### 1. 常见方案对比

| 方案 | 原理 | 优点 | 缺点 | 适用场景 |
| --- | --- | --- | --- | --- |
| 仅依赖对话历史 | 把目标放在首轮用户消息里，靠模型注意力回看 | 零额外代码与工具调用 | 长对话进入窗口中部后注意力衰减，压缩时容易把目标细节折叠掉 | 10 轮以内的短对话 |
| 外部化 `todo` 清单 | 维护与会话 1-to-1 绑定的结构化待办，每步推进时读写更新 | 目标与进度独立于对话长度，模型可随时核对已完成项和阻塞项 | 模型忘记主动查询或更新时，状态会落后于实际进展 | 多步编码、排查和分阶段执行 |
| 压缩摘要固定目标槽 | 在 `compaction` 提示词里强制保留「用户目标」和「未完成事项」字段 | 即使经过多次滚动压缩，顶层意图仍留在摘要首位 | 摘要仍属有损文本，细粒度约束可能在多次复述中漂移 | 几十轮到数百轮的长程协作 |
| 独立校验器（Verifier） | 在完成前运行宿主侧测试、Schema 或不变量检查，未通过则回传错误继续循环 | 防止模型主观宣告完成，保证客观约束成立 | 需要为不同任务准备可执行断言，配置成本较高 | 代码开发、算子优化和批处理流程 |
| 长期置顶记忆（`pinned`） | 将跨会话不变的硬目标写入 `pinned` 记忆，随简要记忆注入 | 重启或新开窗口后依然可见 | 塞入过多内容会挤占 4000 字预算，容易把临时目标当长期约束 | 跨多天持续的项目约束 |

### 2. 推荐组合策略

长程任务采用「外部 `todo` 清单 + 压缩摘要固定目标槽 + 客观 Verifier 复跑」三层组合。

1. 短期多步执行用会话独占 `todo` 跟踪拆分项和状态。
2. 跨阈值压缩时，由 `runCompactionLoop` 把总目标、最新硬约束和未决事项单独保留在结构化摘要头部。
3. 工程类任务在宿主侧执行独立验收测试（例如算子精度与加速比评测脚本、DAG 调度器 `node --test`），通过工具错误回传迫使模型继续修正直到通过。

---

## 五、模块四：Session `busy` 时新消息与异步结果并发处理

### 1. 问题定义

当某个会话正在调用模型或执行耗时工具（状态为 `running`）时，同一时间可能到达两类外部事件。第一类是用户追发的新消息（可能是补充限制、纠偏改需求，也可能是下一个独立任务），第二类是先前派发的异步工具完成事件。若直接并发启动第二个循环，会造成消息交错、`tool_call` 配对损坏以及资源竞态。

### 2. 单会话串行入口与事件分流

```mermaid
flowchart LR
    U["新用户消息"] --> D{"会话状态 == running ?"}
    D -- 否 --> START["直接启动 runCoreLoop"]
    D -- 是 --> KIND{"消息语义"}
    KIND -- "立即改向 (Steering)" --> SQ["写入 Steering 队列 + Abort 在途 LLM 请求"]
    KIND -- "顺序补充 (Follow-up)" --> FQ["写入 Follow-up 队列"]
    A["异步工具完成事件"] --> AQ["绑定 toolCallId + turnEpoch 写入结果队列"]

    SQ --> LOOP["当前 runCoreLoop 检查双抢占点"]
    AQ --> LOOP
    LOOP --> SAFE["补齐未执行 tool 的跳过结果，保证协议闭合"]
    LOOP --> NEXT["本轮结束后出队 Follow-up 启动下一轮"]
```

### 3. 四条并发安全不变量

| 机制 | 实现方式 | 防止的故障 |
| --- | --- | --- |
| 单会话互斥执行 | 同一 `sessionId` 同时只允许一个 `runCoreLoop` 持有运行权，运行中拒绝对该会话重入 `chat`、关闭和删除 | 避免两个循环并发写消息历史和 `TodoStore` |
| 两处抢占点 | 在途 LLM 请求支持 `AbortSignal` 强打断（Steering）。工具批量执行途中发现 Steering 时停止后续未启动工具 | 避免用户纠偏后模型仍白跑完整条旧工具链 |
| 协议闭合补齐 | 被强打断跳过或尚未完成的 `tool_call` 统一补写标准 `role = 'tool'` 占位结果 | 避免上游接口因缺少 `tool_result` 报 400 错误 |
| 幂等键与纪元校验 | 异步工具事件携带 `callId` 与 `sessionEpoch`。若会话已重置或该 `callId` 已处理，事件仅记日志并丢弃 | 避免过期异步结果污染新一轮对话或触发重复动作 |

---

## 六、模块五：Claude Code 工具输出 vs OpenAI-compatible Function Calling

### 1. 协议结构对比

| 对比维度 | Claude Code（Anthropic Messages 内容块） | OpenAI-compatible Function Calling（Chat Completions / Responses API） |
| --- | --- | --- |
| 消息组织形式 | `assistant.content` 为有序内容块数组，`thinking`、`text` 和 `tool_use` 块按生成顺序交错 | Chat Completions 把正文 `content`、扩展 `reasoning_content` 和扁平 `tool_calls` 数组拆成平级字段。Responses API 改用独立 `output` 项列表承载 `reasoning` 和 `function_call` |
| 思考链回传规则 | 思考块带签名字段，多步工具链原样回传对应 `thinking` 块即可校验完整性 | 不同兼容厂商实现差异较大。DeepSeek 要求多步工具链回传 `assistant` 的 `reasoning_content`，部分网关会过滤未知扩展字段。Responses API 要求回传结构化 `reasoningItems` |
| 工具结果绑定 | `user` 消息内嵌多个 `tool_result` 块，通过 `tool_use_id` 关联，并原生携带 `is_error` 布尔位 | Chat Completions 要求每个 `tool_call` 紧跟一条独立的 `role = 'tool'` 消息并用 `tool_call_id` 匹配，错误语义只能编码在文本或 JSON 内容中 |
| 参数校验与流式拼接 | `input_json_delta` 流式下发 JSON 片段，支持 `strict` 或客户端 Schema 复核 | `arguments` 在 Chat Completions 中是 JSON 字符串，兼容端点偶尔出现坏 JSON、多余包裹或截断，需要 `parser` 兜底修复并做严格 JSON Schema 校验 |
| 前缀缓存控制 | 支持在系统提示词、工具定义或指定内容块显式挂载缓存断点 | 大多数兼容端点依赖自动前缀匹配，动态内容插在头部或改写历史都会影响命中率 |
| 生态接入成本 | 协议字段规整，但强绑定 Anthropic 兼容层 | 行业覆盖面最广，国内 GLM、豆包和 DeepSeek 等网关均支持，但适配层需要处理大量方言差异 |

### 2. 对本仓适配层的工程启示

1. **统一内部消息模型**：业务循环只操作内部强类型 `Message`，隔离具体厂商字段。`thought` 仅用于观测，协议层按需保存并回传 `reasoningItems` 或 `reasoning_content`。
2. **双协议优先级**：`OpenAIAdapter` 默认优先调用 Responses API（固定 `store: false`），在上游明确返回不支持 `/responses` 时自动降级到 Chat Completions，避免不同网关切换时修改业务代码。
3. **不信任模型参数格式**：`parseModelOutput` 优先解析原生 `tool_calls`，兼容兜底文本调用格式，并在执行前统一经过 `validateToolArguments` 做 JSON Schema 校验，失败时把清晰错误回传给模型自纠。
