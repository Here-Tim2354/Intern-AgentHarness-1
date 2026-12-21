# 会话管理设计

本文档说明多窗口会话隔离与生命周期状态机，并列出排队、Steering 投递入口和 CLI 指令。有状态工具（如 `todo`）的绑定校验细节见 [tools.md](tools.md)。

源码位置：`src/session/manager.ts`、`src/session/queue.ts`、`src/cli.ts`

## 一、多窗口隔离与队列模型

同一用户可开启多个独立会话。每个会话只保存纯数据（`metadata` 和 `messages`）与专属输入队列 `SessionInputQueue`，对话时调用无状态函数 `runCoreLoop`（见 [core-loop.md](core-loop.md)），共用 `LLMClient`、`ToolRegistry` 和 `HookRegistry`。

```mermaid
flowchart LR
    SM["SessionManager"] --> S1["Session: win-1 (metadata + messages + queue)"]
    SM --> S2["Session: win-2 (metadata + messages + queue)"]

    S1 --> LOOP["src/loops/core-loop.ts (runCoreLoop)"]
    S2 --> LOOP
    S1 -. "手动或 Hook 触发" .-> COMP["src/loops/compaction.ts (runCompactionLoop)"]

    LOOP --> HOOKS["共享 HookRegistry"]
    LOOP --> REG["共享 ToolRegistry"]
    REG -- "透传 ctx.sessionId" --> RES["各会话专属工具状态"]
```

## 二、会话生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle: createSession() 初始化纯数据与绑定资源
    idle --> running: chat() 或 submit() 启动 runCoreLoop
    running --> running: steer() 强打断转向 / enqueue() 入 Follow-up 队列
    running --> idle: 循环结束、异常或 abortSession() 取消后复位
    idle --> idle: compactSession() 调度独立压缩循环更新历史
    idle --> closed: closeSession() 冻结为只读归档
    idle --> [*]: deleteSession() 移除会话并释放资源
    closed --> [*]: deleteSession() 移除会话并释放资源
```

### 状态允许操作表

| 会话状态 | `chat()` | `submit(..., 'steer')` | `submit(..., 'queue')` | `abortSession` | `compactSession` | `closeSession` | `deleteSession` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `idle` | 允许 | 启动运行 | 启动运行 | 返回 false | 允许 | 允许 | 允许 |
| `running` | 拒绝 | 立即强打断转向 | 入 Follow-up 队列 | 立即取消 | 拒绝 | 拒绝 | 拒绝 |
| `closed` | 拒绝 | 拒绝 | 拒绝 | 返回 false | 拒绝 | 拒绝 | 允许 |
| 已删除 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

## 三、投递模式与并发规则

1. **ID 合法性与唯一性**：`validateSessionId` 限制为 1-64 位字母、数字、下划线或连字符，创建时拦截重名会话。
2. **原子创建与回滚**：`createSession` 按顺序初始化绑定资源与会话初始消息，任一步失败自动清理已分配资源，防止残留孤儿状态。
3. **空闲直跑、忙碌按策略分流**：空闲会话收到 `submit` 立即启动 `runCoreLoop`。运行中的会话按投递模式分流，`steer` 通过 `SessionInputQueue.enqueueSteer` 递增 epoch 立即抢占，`queue` 排入 Follow-up 队列等待当前轮收尾后衔接执行。
4. **单会话串行提交、跨会话并发**：同一会话通过状态锁保证历史写回串行，运行中禁止 `closeSession`、`deleteSession` 和手动 `compactSession`。不同会话互不阻塞，可并发执行。
5. **生命周期联动与校验**：`createSession`、`closeSession`、`deleteSession` 同步更新绑定资源的状态，`verifyConsistency()` 用于核查绑定一致性（详见 [tools.md](tools.md)）。

## 四、CLI 多会话指令

| 指令 | 作用 |
| --- | --- |
| `/new [标题]` | 新建独立会话并切换到该窗口 |
| `/sessions` | 列出所有会话的状态与消息数，以及待办统计和摘要状态 |
| `/switch <id>` | 切换到指定会话继续聊天 |
| `/todos` | 查看当前会话的待办列表 |
| `/compact` | 对当前会话调度独立压缩循环折叠旧历史 |
| `/close [id]` | 关闭当前或指定会话（只读归档） |
| `/delete <id>` | 删除指定会话并释放关联资源 |
| `/help` / `/exit` | 查看帮助或退出 CLI |
