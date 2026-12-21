# 会话管理与 Todo 生命周期设计

本文档说明多窗口会话隔离机制、单会话与单 Todo 列表的 1-to-1 绑定校验以及会话全生命周期管理。

源码位置：`src/session/manager.ts`、`src/tools/builtin.ts`、`src/cli.ts`

## 一、会话与 Todo 1-to-1 绑定模型

同一用户可开启多个独立会话，每个会话独占一份 `ReActAgent` 消息历史和一个 `TodoStore` 分桶，共用无状态的 `LLMClient` 与 `ToolRegistry`。

```mermaid
flowchart LR
    SM["SessionManager"] --> S1["Session: win-1 (idle)"]
    SM --> S2["Session: win-2 (idle)"]

    S1 --> A1["ReActAgent (独立 messages)"]
    S1 -. 1-to-1 绑定 .-> T1["TodoBucket: win-1 (active)"]

    S2 --> A2["ReActAgent (独立 messages)"]
    S2 -. 1-to-1 绑定 .-> T2["TodoBucket: win-2 (active)"]

    A1 --> REG["共享 ToolRegistry"]
    A2 --> REG
    REG -- "通过 ctx.sessionId 路由" --> T1
    REG -- "通过 ctx.sessionId 路由" --> T2
```

## 二、生命周期状态机

会话与对应待办列表的状态严格同步演进，禁止跳过状态守卫。

```mermaid
stateDiagram-v2
    [*] --> idle: createSession() 同步调用 todoStore.createForSession
    idle --> running: chat() 校验存在、未关闭且 Todo 为 active
    running --> idle: run() 结束或异常回滚后 finally 复位
    idle --> closed: closeSession() 同步调用 todoStore.closeForSession
    idle --> [*]: deleteSession() 同步调用 todoStore.destroyForSession
    closed --> [*]: deleteSession() 同步调用 todoStore.destroyForSession
```

### 状态与允许操作对照表

| 会话状态 | Todo 状态 | `chat()` 对话 | 修改 Todo (`add/complete/delete`) | 只读查看 (`getMessages`/`getTodos`) | `closeSession` | `deleteSession` |
| --- | --- | --- | --- | --- | --- | --- |
| `idle` | `active` | 允许 | 允许 | 允许 | 允许 | 允许 |
| `running` | `active` | 拒绝（防重入） | 仅当前运行中的工具调用允许 | 允许 | 拒绝 | 拒绝 |
| `closed` | `closed` | 拒绝 | 拒绝（只读归档） | 允许 | 拒绝（防重复） | 允许 |
| 已删除 | 已销毁 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

## 三、校验与防越权规则

1. **ID 合法性与唯一性校验**：`validateSessionId` 限制为 1-64 位字母、数字、下划线或连字符，创建时拦截重名会话与重名 Todo 分桶。
2. **原子创建与回滚**：`createSession` 先在 `TodoStore` 创建分桶再实例化 `ReActAgent`，若初始化失败立即销毁分桶，避免残留孤儿数据。
3. **禁止隐式懒创建**：`TodoStore` 不再为未注册的 `sessionId` 自动建桶；任何未绑定或已销毁的会话读写 Todo 均直接报错。
4. **防模型参数越权**：`todo` 工具的 Schema 不暴露 `sessionId` 且开启 `additionalProperties: false`，执行时仅信任 `ToolExecutionContext.sessionId`。
5. **运行前一致性守卫与巡检**：每次 `chat()` 校验对应 Todo 处于 `active` 状态；`verifyConsistency()` 可随时核查全部会话与 Todo 分桶是否严格 1-to-1 且状态一致。
6. **单会话互斥、跨会话并发**：同一会话处于 `running` 时拒绝并发重入、关闭和删除；不同会话互不阻塞，可并发执行。

## 四、核心生命周期代码骨架

源码位置：`src/session/manager.ts`

```ts
createSession(options: CreateSessionOptions = {}): SessionMetadata {
  const id = options.id ? validateSessionId(options.id) : this.allocateSessionId();
  if (this.sessions.has(id)) throw new Error(`会话 "${id}" 已存在`);

  this.todoStore.createForSession(id);
  try {
    const agent = new ReActAgent({ llm: this.llm, registry: this.registry, sessionId: id });
    this.sessions.set(id, { metadata: { id, userId, title, status: 'idle', createdAt, updatedAt }, agent });
    return { ...metadata };
  } catch (err) {
    if (this.todoStore.hasSession(id)) this.todoStore.destroyForSession(id);
    throw err;
  }
}

async chat(sessionId: string, userInput: string): Promise<AgentRunResult> {
  const { metadata, agent } = this.requireSession(sessionId);
  if (metadata.status === 'closed') throw new Error(`会话 "${metadata.id}" 已关闭`);
  if (metadata.status === 'running') throw new Error(`禁止同会话并发重入`);
  if (this.todoStore.getSessionState(metadata.id) !== 'active') throw new Error('绑定状态异常');

  metadata.status = 'running';
  try {
    return await agent.run(userInput);
  } finally {
    metadata.status = 'idle';
  }
}

closeSession(sessionId: string): SessionMetadata {
  // 拒绝 running / 已 closed 状态，同步冻结会话与 TodoBucket 为只读
}

deleteSession(sessionId: string): void {
  // 拒绝 running 状态，同步移除会话与 TodoBucket，防止内存泄漏
}
```

## 五、CLI 多会话指令

| 指令 | 作用 |
| --- | --- |
| `/new [标题]` | 新建独立会话并切换到该窗口 |
| `/sessions` | 列出所有会话的状态、消息数与待办统计 |
| `/switch <id>` | 切换到指定会话继续聊天 |
| `/todos` | 查看当前会话的专属待办列表 |
| `/close [id]` | 关闭当前或指定会话（只读归档、冻结待办） |
| `/delete <id>` | 删除指定会话并同步销毁待办 |
| `/help` / `/exit` | 查看帮助或退出 CLI |
