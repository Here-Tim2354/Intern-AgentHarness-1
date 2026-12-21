# 会话管理设计

本文档说明多窗口会话隔离与状态机流转，以及并发互斥校验和 CLI 会话指令。会话内有状态工具（如 `todo`）的绑定校验与存储生命周期细节见 [tools.md](tools.md)。

源码位置：`src/session/manager.ts`、`src/cli.ts`

## 一、多窗口隔离模型

同一用户可开启多个独立会话。每个会话只保存纯数据（`metadata` 和 `messages`），对话时调用无状态函数 `runAgentLoop`，共用 `LLMClient` 和 `ToolRegistry`，并通过 `sessionId` 透传隔离会话级资源。

```mermaid
flowchart LR
    SM["SessionManager"] --> S1["Session: win-1 (metadata + messages)"]
    SM --> S2["Session: win-2 (metadata + messages)"]

    S1 --> LOOP["无状态函数 runAgentLoop"]
    S2 --> LOOP

    LOOP --> REG["共享 ToolRegistry"]
    REG -- "透传 ctx.sessionId" --> RES["各会话专属工具状态"]
```

## 二、会话生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle: createSession() 初始化会话与绑定资源
    idle --> running: chat() 校验存在、未关闭且绑定状态正常
    running --> idle: runAgentLoop() 结束并写回 messages 后复位
    idle --> closed: closeSession() 冻结为只读归档
    idle --> [*]: deleteSession() 移除会话并释放资源
    closed --> [*]: deleteSession() 移除会话并释放资源
```

### 状态允许操作表

| 会话状态 | `chat()` 对话 | 只读查询 (`getSession`/`getMessages`) | `closeSession` | `deleteSession` |
| --- | --- | --- | --- | --- |
| `idle` | 允许 | 允许 | 允许 | 允许 |
| `running` | 拒绝（同会话防重入） | 允许 | 拒绝 | 拒绝 |
| `closed` | 拒绝（只读归档） | 允许 | 拒绝（防重复） | 允许 |
| 已删除 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

## 三、核心校验与并发规则

1. **ID 合法性与唯一性**：`validateSessionId` 限制为 1-64 位字母、数字、下划线或连字符，创建时拦截重名会话。
2. **原子创建与回滚**：`createSession` 按顺序初始化绑定资源与会话初始消息，任一步失败自动清理已分配资源，防止残留孤儿状态。
3. **单会话互斥、跨会话并发**：同一会话处于 `running` 时拒绝并发重入、关闭和删除。不同会话互不阻塞，可并发执行。
4. **生命周期联动与校验**：`createSession`、`closeSession`、`deleteSession` 同步更新绑定资源的状态，`verifyConsistency()` 用于核查绑定一致性（详见 [tools.md](tools.md)）。

## 四、核心生命周期代码骨架

源码位置：`src/session/manager.ts`

```ts
createSession(options: CreateSessionOptions = {}): SessionMetadata {
  const id = options.id ? validateSessionId(options.id) : this.allocateSessionId();
  if (this.sessions.has(id)) throw new Error(`会话 "${id}" 已存在`);

  this.todoStore.createForSession(id);
  try {
    const metadata = { id, userId, title, status: 'idle', createdAt, updatedAt };
    this.sessions.set(id, { metadata, messages: createInitialMessages(this.systemPrompt) });
    return { ...metadata };
  } catch (err) {
    if (this.todoStore.hasSession(id)) this.todoStore.destroyForSession(id);
    throw err;
  }
}

async chat(sessionId: string, userInput: string): Promise<AgentRunResult> {
  const managed = this.requireSession(sessionId);
  const { metadata } = managed;
  if (metadata.status === 'closed') throw new Error(`会话 "${metadata.id}" 已关闭`);
  if (metadata.status === 'running') throw new Error('禁止同会话并发重入');

  metadata.status = 'running';
  try {
    const result = await runAgentLoop({
      sessionId: metadata.id,
      messages: managed.messages,
      userInput,
      llm: this.llm,
      registry: this.registry,
      transformContext: this.transformContext,
    });
    managed.messages = result.messages;
    return result;
  } finally {
    metadata.status = 'idle';
  }
}

closeSession(sessionId: string): SessionMetadata {
  // 拒绝 running 或已 closed 状态，同步切为只读归档
}

deleteSession(sessionId: string): void {
  // 拒绝 running 状态，移除会话并释放绑定资源
}
```

## 五、CLI 多会话指令

| 指令 | 作用 |
| --- | --- |
| `/new [标题]` | 新建独立会话并切换到该窗口 |
| `/sessions` | 列出所有会话的状态、消息数与待办统计 |
| `/switch <id>` | 切换到指定会话继续聊天 |
| `/todos` | 查看当前会话的待办列表 |
| `/close [id]` | 关闭当前或指定会话（只读归档） |
| `/delete <id>` | 删除指定会话并释放关联资源 |
| `/help` / `/exit` | 查看帮助或退出 CLI |
