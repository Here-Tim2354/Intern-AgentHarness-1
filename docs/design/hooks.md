# Hook 系统设计

本文档说明独立纯代码 Hook 系统的职责边界与 8 个生命周期时机，并列出 4 种上下文放置位置和内置 Hook 实现。

源码位置：`src/types/hook.ts`、`src/hooks/runner.ts`、`src/hooks/builtin.ts`、`src/hooks/compaction-hook.ts`、`src/hooks/memory-hook.ts`

## 一、Hook 系统与 AgentLoop 的边界

Hook 系统由确定性的纯代码模块组成，在 AgentLoop 暴露的固定时机介入拦截、变换或观测。独立 AgentLoop 拥有自主模型决策与独立生命周期，两者职责分离。

| 维度 | 独立 AgentLoop (`src/loops/`) | 纯代码 Hook (`src/hooks/`) |
| --- | --- | --- |
| 执行本质 | 驱动模型决策与多步循环 | 纯代码按优先级顺序执行 |
| 生命周期 | 独立持有状态、超时与 Trace 归属 | 依附宿主循环的某个明确时机触发 |
| 典型用途 | 核心循环 `runCoreLoop`、压缩循环 `runCompactionLoop`、记忆整理循环 `runMemoryDreamLoop` | 输出截断与工具阻断，以及提示词注入和阈值触发压缩 |

## 二、8 个生命周期时机

```mermaid
flowchart TD
    S["agent_start (循环启动)"] --> TS["turn_start (本轮开始，可附加消息)"]
    TS --> BL["before_llm_request (请求模型前：裁剪/压缩/注入)"]
    BL --> LLM["调用 LLMClient.chat"]
    LLM --> AL["after_llm_response (解析响应后，可改写解析结果)"]
    AL --> DEC{"是否有工具调用 ?"}
    DEC -- 否 --> TE["turn_end (本轮闭合，可返回 continue 或 end)"]
    DEC -- 是 --> BT["before_tool_call (工具执行前：阻断或改写参数)"]
    BT --> EXEC["执行工具或返回阻断结果"]
    EXEC --> AT["after_tool_call (工具返回后：截断或脱敏)"]
    AT --> TE
    TE -- 继续下一轮 --> TS
    TE -- 结束运行 --> E["agent_end (循环收尾观测)"]
```

| 时机 | 触发点 | 允许返回的干预动作 |
| --- | --- | --- |
| `agent_start` | 整个循环开始前 | 纯观测与初始化 |
| `turn_start` | 每轮开始、合并待投递消息前 | `appendMessages` 附加消息 |
| `before_llm_request` | 每次调用 `llm.chat` 前 | 替换本次 `messages`、通过 `commitWorkingMessages` 写回工作历史，或提供 `ContextInjection[]` |
| `after_llm_response` | 模型响应解析后 | 替换或修正 `parsed` 结果 |
| `before_tool_call` | 单个工具执行前 | `block` 阻断调用，或改写 `arguments` |
| `after_tool_call` | 单个工具执行后 | 替换或截断 `ToolResult` |
| `turn_end` | 本轮助手与工具结果闭合后 | 返回 `action: 'continue' | 'end'` 干预续跑 |
| `agent_end` | 整个循环退出前（含异常或取消） | 纯观测与收尾统计 |

## 三、上下文注入与 4 种放置位置

在 `before_llm_request` 阶段，Hook 返回的 `ContextInjection` 必须显式声明 `timing` 与 `placement`，由 `applyContextInjections` 组装出当次请求消息。组装过程始终操作副本，不污染会话持久化历史。

| `placement` | 注入位置 | 典型用途与缓存特性 |
| --- | --- | --- |
| `system_static` | 追加到 `messages[0]` 系统消息末尾 | 固定规则补充，保持静态前缀稳定 |
| `after_system` | 插入系统消息之后的独立系统块 | 历史压缩摘要，仅在重新压缩时变动 |
| `before_current_user` | 拼接在当前最新一条 `user` 消息开头 | 按需召回的 Memory 片段，不改动前文前缀缓存 |
| `tail_ephemeral` | 临时附在请求尾部 | 单步进度提醒，仅对当前请求生效 |

## 四、注册与异常隔离

```ts
export interface AgentHook {
  name: string;
  priority?: number; // 数值越小越先执行，默认 100
  handlers: HookHandlers;
}
```

1. **优先级排序**：`HookRegistry.register` 拦截重名 Hook，并按 `priority` 升序排列执行。
2. **统一身份上下文**：所有时机上下文继承 `BaseHookContext`，均包含由 `AgentRuntime` 和主循环注入的 `sessionId`、`userId`、`projectPath`、`loopName`、`step` 与 `signal`。
3. **错误隔离**：默认模式下某个 Hook 抛错会写入 `hook_error` Trace 事件并跳过该 Hook，后续 Hook 与主循环继续执行。

## 五、内置纯代码 Hook

| 工厂函数 | 挂载时机 | 职责 |
| --- | --- | --- |
| `createPromptInjectionHook` | `before_llm_request` | 按显式 `placement` 动态注入提示词或记忆文本 |
| `createToolOutputTruncationHook` | `after_tool_call` | 按字符上限截断超长工具输出并附加省略字数提示 |
| `createToolBlockHook` | `before_tool_call` | 按工具名拦截受限调用并返回清晰拒绝原因 |
| `createAutoCompactionHook` | `before_llm_request` | 检测上下文字符超阈值，调度独立 `runCompactionLoop` 并通过 `commitWorkingMessages` 写回工作历史，同时以 `maxCachedSessions`（默认 500）LRU 上限缓存摘要（详见 [compaction.md](compaction.md)） |
| `createMemoryIndexHook` | `before_llm_request` | 默认开启：向 `after_system` 随系统提示词注入活跃记忆简要摘要，严格不超过 4000 字且不污染历史（详见 [memory.md](memory.md)） |
