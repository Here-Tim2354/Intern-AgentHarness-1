# 上下文压缩循环设计

本文档说明独立压缩循环 `runCompactionLoop` 的切分边界与滚动摘要流程，同时给出失败降级和自动触发方式。

源码位置：`src/loops/compaction.ts`、`src/loops/prompts.ts`、`src/hooks/compaction-hook.ts`

## 一、独立生命周期与触发流程

上下文压缩作为独立 AgentLoop 放在 `src/loops/compaction.ts`，拥有专属系统提示词 `COMPACTION_SYSTEM_PROMPT`、独立超时控制和 `loopName = 'compaction'` 的 Trace 归属。

```mermaid
flowchart TD
    IN["收到 messages 与可选 previousSummary"] --> SPLIT["splitMessagesByTurnBoundary 按完整 Turn 切分"]
    SPLIT --> CHECK{"存在可压缩的旧轮次 ?"}
    CHECK -- 否 --> NOOP["返回 compacted = false 与原消息副本"]
    CHECK -- 是 --> PREP["裁剪旧工具长文本，拼接既有摘要与待压缩轮次"]
    PREP --> HAS_LLM{"是否配置压缩 LLM ?"}
    HAS_LLM -- 否 --> FALLBACK["执行 buildRuleBasedSummary 规则摘要"]
    HAS_LLM -- 是 --> CALL["带独立超时调用 llm.chat (tools = [])"]
    CALL -- 成功返回非空 --> ASSEMBLE["组装 system + [历史对话摘要] + keptMessages"]
    CALL -- 超时或异常 --> FALLBACK
    FALLBACK --> ASSEMBLE
    ASSEMBLE --> OUT["记录 compaction_end Trace 并返回 CompactionResult"]
```

## 二、Turn 边界保护规则

`splitMessagesByTurnBoundary(messages, keepRecentTurns)` 严格遵守三条约束：

1. **头部静态系统消息原样保留**：过滤掉旧的 `[历史对话摘要]` 块，防止多层摘要嵌套。
2. **只按用户轮次切分**：切分点只落在非 `[Observation]` 的 `role === 'user'` 消息处，保持 `assistant(toolCalls)` 与紧随其后的 `role === 'tool'` 完整配对。
3. **保留近期原文**：最近 `keepRecentTurns` 轮（默认 2 轮）完整保留在摘要之后，保证短期追问流畅承接。

## 三、滚动摘要与规则降级

1. **滚动更新**：首次压缩读取滑出窗口的旧轮次生成摘要。再次超阈值时，把上一次摘要与新增旧轮次一起交给压缩模型合并，无需从第一轮重读全量原文。
2. **结构化槽位**：`COMPACTION_SYSTEM_PROMPT` 规定输出包含用户目标与已确认事实，以及关键工具结果和未完成事项，避免丢失具体数字和待办状态。
3. **规则降级**：压缩接口报错、超时或未提供 LLM 时，自动切换到 `buildRuleBasedSummary` 提取旧轮次的用户提问、关键工具结果和答复结论，标记 `usedFallback = true`，不中断主对话。

## 四、两种调用入口

| 入口 | 调用位置 | 适用场景 |
| --- | --- | --- |
| 自动触发（`createAutoCompactionHook`） | 挂载在核心循环的 `before_llm_request` 时机，通过 `createDefaultRuntime({ autoCompaction })` 一键接入 `TraceHub`（见 [hooks.md](hooks.md)、[runtime.md](runtime.md)） | 每次请求模型前检测字符数，超过 `maxContextChars` 自动压缩并通过 `commitWorkingMessages` 写回工作历史与 `.jsonl` 持久化记录，内置 `maxCachedSessions`（默认 500），按最近最少使用策略淘汰旧会话摘要缓存 |
| 手动触发（`AgentRuntime.compactSession`） | 空闲会话显式调用或 CLI 执行 `/compact`（见 [runtime.md](runtime.md)、[session.md](session.md)） | 主动折叠当前会话历史并写回持久化 `messages` |
