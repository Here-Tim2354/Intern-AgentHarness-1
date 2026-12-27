# Runtime 宿主设计

本文档说明 `AgentRuntime` 的职责边界与资源生命周期联动，并列出身份上下文注入、记忆定时整理调度和 `TraceHub` 多订阅分发机制。纯会话状态机见 [session.md](session.md)，核心循环、压缩循环与记忆整理循环见 [core-loop.md](core-loop.md)、[compaction.md](compaction.md) 和 [memory.md](memory.md)。

源码位置：`src/types/runtime.ts`、`src/runtime/agent-runtime.ts`、`src/runtime/trace-hub.ts`、`src/runtime/defaults.ts`、`src/runtime/app-dir.ts`、`src/runtime/index.ts`

## 一、定位与依赖方向

`AgentRuntime` 是整个系统的顶层宿主与对外主入口。外部调用方（CLI、测试用例或服务接口）只与 `AgentRuntime` 交互，不直接手工拼接 `SessionManager`、`ToolRegistry`、`HookRegistry` 和各类循环。

```mermaid
flowchart TB
    CALLER["CLI / 测试 / 外部入口"] --> RT["AgentRuntime (src/runtime/agent-runtime.ts)"]

    RT --> SM["SessionManager (纯会话容器与状态机)"]
    RT --> RES["SessionResourceLifecycle[] (如 TodoStore 资源)"]
    RT --> TREG["ToolRegistry (工具注册表)"]
    RT --> HREG["HookRegistry (纯代码 Hook 注册表)"]
    RT --> HUB["TraceHub (多订阅 Trace 分发)"]

    RT -- "注入 sessionId / userId / projectPath / signal / queues" --> CORE["runCoreLoop (src/loops/core-loop.ts)"]
    RT -- "独立超时调度" --> COMP["runCompactionLoop (src/loops/compaction.ts)"]
    RT -- "30 分钟定时或 /dream 调度" --> DREAM["runMemoryDreamLoop (src/loops/memory-dream.ts)"]

    CORE --> TREG
    CORE --> HREG
    CORE --> HUB
    COMP --> HUB
    DREAM --> HUB
```

分层后的依赖方向保持单向无环：

1. `SessionManager` 只管会话数据与状态流转，不依赖 `LLMClient`、`ToolRegistry`、`HookRegistry` 或任何具体工具存储。
2. `AgentRuntime` 持有共享依赖与用户级 `MemoryStore`，并统一调度 `runCoreLoop`、`runCompactionLoop` 和 `runMemoryDreamLoop`。
3. 工具与 Hook 通过执行上下文获取受控身份信息，不直接持有 `SessionManager` 引用。

## 二、会话资源生命周期联动

有状态的会话级工具（例如按会话 1-to-1 绑定的 `TodoStore`）通过实现 `SessionResourceLifecycle` 接入 `AgentRuntime`，无需修改核心调度代码。

```ts
export interface SessionResourceLifecycle {
  readonly name: string;
  onSessionCreate(session: SessionMetadata): void;
  onSessionRestore?(session: SessionMetadata): void;
  onSessionClose(session: SessionMetadata): void;
  onSessionDelete(session: SessionMetadata): void;
  hasSession?(sessionId: string): boolean;
  assertSessionReady?(session: SessionMetadata): void;
  verifyConsistency?(sessions: readonly SessionMetadata[]): string[];
  getSessionSummary?(sessionId: string): Record<string, unknown> | undefined;
}
```

| 阶段 | Runtime 执行顺序 | 异常与一致性保证 |
| --- | --- | --- |
| `createSession` | 先在 `SessionManager` 建记录，再依次调用各资源的 `onSessionCreate` | 任一资源初始化抛错时，按逆序调用已建资源的 `onSessionDelete` 并回滚会话记录 |
| 启动恢复（`sessionTranscriptStore`） | 从持久化 `.jsonl` 恢复全部历史会话，再依次调用各资源的 `onSessionRestore` | 进程重启后会话与附属资源（如 `TodoStore`）继续保持严格 1-to-1 一致 |
| `chat` / `submit` | 先检查会话未关闭，再依次调用各资源的 `assertSessionReady` | 外部破坏 1-to-1 绑定时在启动循环前直接拦截 |
| `closeSession` | 校验会话处于 `idle`，依次调用 `onSessionClose`，再冻结会话为 `closed` | 会话与所有附属资源同步进入只读归档态 |
| `deleteSession` | 校验会话非 `running`，移除会话记录并依次调用 `onSessionDelete` | 防止残留孤儿分桶数据 |
| `verifyConsistency` | 收集全量会话元数据，汇总各资源 `verifyConsistency` 报告 | 统一检出缺桶、状态错位与孤儿数据 |
| `getSession` / `listSessions` | 读取基础 `SessionSnapshot`，附加各资源的 `getSessionSummary` | 统一输出到 `snapshot.resources[name]` |

为维持 1-to-1 不变量，Runtime 禁止在已有会话存在后动态注册新的会话级资源。用户级跨会话资源（如按 `(userId, projectPath)` 隔离的 `SqliteMemoryStore`，详见 [memory.md](memory.md)）不绑定单个会话的销毁周期，随 Runtime 统一管理并在 `dispose()` 时释放连接。

## 三、身份上下文统一注入

Runtime 在调度 `runCoreLoop` 时，从当前会话的 `SessionMetadata` 提取 `id`、`userId` 和预留的 `projectPath`，统一透传给：

1. `CoreLoopParams`（`sessionId`、`userId`、`projectPath`）
2. `ToolExecutionContext`（`sessionId`、`userId`、`projectPath`、`step`、`signal`）
3. `BaseHookContext`（`sessionId`、`userId`、`projectPath`、`loopName`、`step`、`signal`）

有状态工具只需读取 Runtime 注入的受控身份与项目路径，参数 Schema 禁止模型自填，从协议层阻断跨会话、跨用户或跨项目越权。

## 四、记忆整理调度与生命周期回收

1. **手动与批量整理**：`runtime.dreamMemory(options)` 对指定 `(userId, projectPath)` 作用域运行 `runMemoryDreamLoop`，同一作用域加互斥锁避免并发冲突，且不阻塞正常对话。`dreamAllDirtyMemories()` 自动扫描所有存在未整理变更的作用域并顺序整理。
2. **定时自动整理**：`startMemoryDreamScheduler({ intervalMs })` 默认每 30 分钟执行一次 `dreamAllDirtyMemories`，底层定时器调用 `.unref()` 避免阻碍进程退出，可通过 `stopMemoryDreamScheduler()` 随时关闭。
3. **统一资源回收**：`runtime.dispose()` 负责停止定时整理器并关闭持有的 `MemoryStore`（SQLite 连接）。

## 五、TraceHub 多订阅分发

`TraceHub` 负责把 `runCoreLoop`、`runCompactionLoop`、`runMemoryDreamLoop` 以及内置 Hook 产生的 `TraceEvent` 广播给所有订阅者：

1. `runtime.subscribeTrace(sink)` 注册观察者并返回取消订阅函数，支持 CLI 实时打印、测试断言采集与文件落盘并存。
2. `runtime.subscribeStream(sink)` 注册流式事件观察者（`start`、`text_delta`、`reasoning_delta`、`reset`、`end`），主循环存在流式订阅时自动切换至 `llm.stream()`，单个订阅者抛错由 Runtime 内部隔离。
3. 单个订阅者回调抛错时由 `TraceHub` 内部隔离，不影响其他订阅者和主循环执行。
4. 构造时传入的 `onTrace` 等价于首条默认订阅。

## 六、两层构造入口

| 入口 | 适用场景 | 装配内容 |
| --- | --- | --- |
| `new AgentRuntime(options)` | 单测或自定义编排 | 只装配调用方显式传入的 `llm`、工具、Hook、`memoryStore` 和会话资源，无隐式默认依赖 |
| `createDefaultRuntime(options)` | CLI 与开箱即用接入 | 默认装配 `OpenAIAdapter`、`SqliteMemoryStore`、会话记录存储、五个默认工具（`todo`、`calculator`、`weather`、`memory`、`pwsh`）、`createTodoSessionResource`、工具输出截断 Hook 与简要记忆注入 Hook（上限 4000 字）。传入 `appDir` 时统一落盘到 `<appDir>/`（含 `config.json`、`sessions/`、`memory.sqlite`、`todos.json`、`logs/app.jsonl`），CLI 默认启用 `./app/` |
