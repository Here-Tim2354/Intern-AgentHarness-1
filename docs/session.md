# 会话管理设计

本文档说明 `SessionManager` 的纯数据容器结构、生命周期状态机，以及队列投递和 CLI 指令。顶层宿主装配与资源联动见 [runtime.md](runtime.md)，有状态工具 `todo` 的资源适配器细节见 [tools.md](tools.md)。

源码位置：`src/session/manager.ts`、`src/session/queue.ts`、`src/session/id.ts`、`src/session/transcript-store.ts`、`src/cli.ts`

## 一、纯会话容器与队列模型

`SessionManager` 只持有会话数据和队列状态，不依赖 `LLMClient`、`ToolRegistry`、`HookRegistry` 或任何具体工具存储。每个会话保存三部分独立数据：元数据 `metadata`、对话历史 `messages` 和专属输入队列 `SessionInputQueue`。循环执行和附属资源联动由上层 `AgentRuntime` 统一驱动。

```mermaid
flowchart LR
    RT["AgentRuntime"] --> SM["SessionManager (纯会话状态机)"]
    SM --> S1["Session: win-1 (metadata + messages + queue)"]
    SM --> S2["Session: win-2 (metadata + messages + queue)"]

    RT -- "取出消息副本与 queue 调度" --> LOOP["runCoreLoop"]
    RT -- "手动折叠历史" --> COMP["runCompactionLoop"]
    RT -- "同步驱动 onCreate/onClose/onDelete" --> RES["SessionResourceLifecycle[]"]
```

## 二、会话生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle: create() 初始化元数据、消息与队列
    idle --> running: beginRun() 锁定运行并创建 AbortController
    running --> running: queue.enqueueSteer() 抢占 / queue.enqueueFollowUp() 排队
    running --> idle: finishRun() 写回已提交历史并释放锁
    idle --> idle: replaceMessages() 写回压缩后的历史
    idle --> closed: close() 清空队列并冻结为只读归档
    idle --> [*]: delete() 清空队列并移除会话记录
    closed --> [*]: delete() 移除归档会话记录
```

### Runtime 对外投递状态允许操作表

| 会话状态 | `chat()` | `submit(..., 'steer')` | `submit(..., 'queue')` | `abortSession` | `compactSession` | `closeSession` | `deleteSession` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `idle` | 允许 | 启动运行 | 启动运行 | 返回 false | 允许 | 允许 | 允许 |
| `running` | 拒绝 | 立即强打断转向 | 入 Follow-up 队列 | 立即取消 | 拒绝 | 拒绝 | 拒绝 |
| `closed` | 拒绝 | 拒绝 | 拒绝 | 返回 false | 拒绝 | 拒绝 | 允许 |
| 已删除 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

## 三、隔离与并发规则

1. **身份与项目字段校验**：`validateSessionId` 限制为 1-64 位字母、数字、下划线或连字符，创建时拦截重名会话。`validateUserId` 拦住空白用户标识。`normalizeProjectPath` 规范化预留的项目路径字段，供多工作区记忆隔离使用。
2. **只读防御拷贝**：`getMessages`、`getMetadata` 和 `getSnapshot` 均返回浅拷贝，避免外部直接篡改会话内部数组和状态。
3. **空闲直跑、忙碌按策略分流**：空闲会话经由 `AgentRuntime.submit` 调用 `beginRun` 启动 `runCoreLoop`。运行中的会话按投递模式进入 `SessionInputQueue`，`steer` 递增 epoch 立即抢占，`queue` 排入 Follow-up 队列等待当前轮收尾后衔接执行。
4. **单会话串行提交、跨会话并发**：同一会话通过 `running` 状态锁保证历史写回串行，运行中禁止 `close`、`delete` 和手动 `compactSession`。不同会话互不阻塞，可并发执行。
5. **主动取消回滚**：`abort` 清空待处理队列并触发当前步的 `AbortController`，循环退出后由 `finishRun` 保留取消前的历史并复位为 `idle`。

## 四、会话记录 JSONL 落盘与检索

源码位置：`src/session/transcript-store.ts`

`SessionTranscriptStore` 抽象了会话记录的持久化与检索，内置两套实现：`FileSessionTranscriptStore`（按 `<sessionsDir>/<sessionId>.jsonl` 追加写盘）和 `InMemorySessionTranscriptStore`（内存模式，供单测和无盘环境复用同一检索接口）。

1. **追加写 JSONL 格式**：每条记录占一行，包含三类事件。`session_meta` 记录建档与关闭状态，`message` 按轮次追加新增消息，`messages_replaced` 在压缩替换历史时记录快照。
2. **重启与崩溃恢复**：进程重启时 `AgentRuntime` 调用 `SessionManager.restoreFromStore()` 重放全部 `.jsonl` 文件，同步驱动各 `SessionResourceLifecycle.onSessionRestore`（如恢复 `TodoStore` 1-to-1 分桶），并将崩溃遗留的 `running` 重置为 `idle`，自动跳过断电导致的残缺尾行。
3. **删档同步清理**：`deleteSession` 同步移除对应的 `.jsonl` 文件，不残留已删除会话。
4. **供 AI 按需检索**：提供 `listTranscripts`、`searchTranscripts`（中英文切词 + BM25 命中片段）和 `readTranscript`（按 `offset` / `limit` 分页读取），强制按 `(userId, projectPath)` 校验访问边界，并通过 `memory` 与 `memory_dream` 工具暴露给模型（详见 [memory.md](memory.md)）。

## 五、CLI 多会话指令

`src/cli.ts` 通过 `createDefaultRuntime` 初始化完整运行环境（配置 `AGENT_SESSIONS_DIR` 后自动落盘并在下次启动恢复历史窗口），支持在单个终端内切换多窗口会话：

| 指令 | 作用 |
| --- | --- |
| `/new [标题]` | 新建独立会话并切换到该窗口 |
| `/sessions` | 列出所有会话的状态与消息数，以及待办统计和摘要状态 |
| `/switch <id>` | 切换到指定会话继续聊天 |
| `/todos` | 查看当前会话的待办列表 |
| `/memories [状态]` | 查看当前用户的长期记忆列表（支持 `active`、`archived`、`superseded`、`all`） |
| `/dream` | 手动触发当前作用域的记忆整理循环（`runMemoryDreamLoop`） |
| `/compact` | 对当前会话调度独立压缩循环折叠旧历史 |
| `/close [id]` | 关闭当前或指定会话（只读归档） |
| `/delete <id>` | 删除指定会话并释放关联资源 |
| `/help` / `/exit` | 查看帮助或退出 CLI |
