# 记忆系统设计

本文档说明基于 `node:sqlite` 的记忆存储结构与两层遗忘机制，同时给出工具召回和放置方式，以及独立整理循环 `runMemoryDreamLoop` 的调度与权限控制。宿主装配见 [runtime.md](runtime.md)，工具注册校验机制见 [tools.md](tools.md)。

源码位置：`src/types/memory.ts`、`src/memory/sqlite-store.ts`、`src/memory/scoring.ts`、`src/tools/memory.ts`、`src/hooks/memory-hook.ts`、`src/loops/memory-dream.ts`

## 一、整体结构与双级作用域

记忆层围绕单一存储实现 `SqliteMemoryStore` 构建，通过两类工具分别对接主对话循环和记忆整理循环：

```mermaid
flowchart TB
    RT["AgentRuntime (注入 userId / projectPath)"] --> CORE["runCoreLoop (主对话循环)"]
    RT --> DREAM["runMemoryDreamLoop (独立整理循环)"]
    RT --> TIMER["30 分钟定时器 / CLI /dream"]
    TIMER --> DREAM

    CORE --> T_MEM["memory 工具 (按需读写与深查)"]
    CORE --> IDX["createMemoryIndexHook (默认随 system 注入简要记忆，上限 4000 字)"]
    DREAM --> T_DREAM["memory_dream 工具 (当前作用域完整增删查改)"]

    T_MEM --> STORE["SqliteMemoryStore (node:sqlite)"]
    T_MEM --> SESS["SessionTranscriptStore (*.jsonl 会话文件)"]
    T_DREAM --> STORE
    T_DREAM --> SESS
    IDX --> STORE

    STORE --> TBL1["memories 表 (条目与状态)"]
    STORE --> TBL2["memory_dream_state 表 (dirty 标记与上次整理记录)"]
```

每条记忆同时带有 `userId` 和预留的 `projectPath` 两个作用域维度：

1. **按用户隔离**：`userId` 由 `AgentRuntime` 从当前会话注入，工具参数 Schema 禁止模型自填，不同用户完全隔离。
2. **预留项目地址**：`projectPath` 为空时代表用户全局记忆（个人偏好与通用习惯），有值时代表特定项目目录的局部记忆（如构建命令与仓库约定）。从会话层到核心循环，再到 Hook 与工具上下文均已贯通 `projectPath`，便于后续接入多工作区 TUI。
3. **默认检索范围**：`memory` 工具默认联合查询「当前项目 + 全局」记忆，并硬拦截跨其他项目的读写请求。

## 二、SQLite 存储与数据结构

存储层采用 Node 内置 `node:sqlite`（`DatabaseSync`，要求 Node `>= 22.5.0`），无需第三方 C++ 原生编译，支持 `:memory:` 内存测试和本地 `.sqlite` 文件持久化（开启 WAL 模式，关闭或周期整理时通过 `checkpoint()` 收缩 WAL 文件）。

库内维护两张表：

1. `memories`：保存全部记忆条目，并对 `(user_id, project_path, status, updated_at)` 与 `(user_id, status, expires_at)` 建索引。
2. `memory_dream_state`：按 `(user_id, project_path)` 记录 `dirty` 变更标记、`last_dream_at` 和上次整理摘要，重启进程后也能准确识别哪些作用域需要整理。

### `MemoryEntry` 核心字段

| 字段 | 说明 |
| --- | --- |
| `id` / `userId` / `projectPath` | 记忆编号、所属用户与预留项目路径 |
| `kind` | `semantic` 存长期稳定的事实与偏好（默认不过期）。`episodic` 存具体时间点发生的事件记录（默认 30 天过期） |
| `title` / `content` / `tags` | 一句话精简标题、完整正文与主题标签 |
| `importance` / `pinned` | 重要度（1 到 5）与置顶开关。置顶条目不参与自动过期与容量驱逐 |
| `status` | `active` 正常参与检索。`superseded` 已被更新的事实替代。`archived` 已归档，不参与默认检索 |
| `createdAt` / `updatedAt` / `lastAccessedAt` / `accessCount` | 创建与更新时间，以及最近命中时间和累计访问次数 |
| `expiresAt` | 过期时间，主要用于 `episodic` 记忆自动淘汰 |
| `supersededBy` / `mergedFrom` | 事实替代链与合并来源，保留审计轨迹 |

## 三、召回时机与上下文放置方式

系统结合了**随系统提示词注入的简要记忆（默认开启，上限 4000 字）**和**`memory` 工具按需深查**：

| 召回层级 | 触发时机 | 上下文放置位置 | 对缓存与 Token 的影响 |
| --- | --- | --- | --- |
| 默认简要注入（`createMemoryIndexHook`） | 核心循环的 `before_llm_request` 时机 | 放入 `after_system`（紧随 `messages[0]` 系统提示词作为独立 `role: 'system'` 块） | 严格截断在 4000 字符以内，只放高优先活跃记忆的标题与短预览。组装时操作请求副本，不写入持久化历史，也不改写 `messages[0]` 静态系统提示词 |
| 按需深查长期记忆（`memory` 工具） | 模型在推理中需要查看被省略记忆或读取完整正文时主动调用 | 结果作为标准 `role: 'tool'` 消息进入当前步上下文 | 仅在需要时按 `id` 拉取全文或关键词检索，避免把全部历史原文放入每次请求 |
| 回查历史会话文件（`memory` 工具） | 模型需要核对几周前的原始问答或简要记忆里未提炼的细节时调用 `list_sessions` / `search_sessions` / `read_session` | 结果作为标准 `role: 'tool'` 消息进入当前步上下文 | 先按关键词检索命中片段，再按 `offset` 和 `limit` 分页读取指定 `.jsonl` 会话文件，严格受 `(userId, projectPath)` 边界保护 |

相关性检索由 `src/memory/scoring.ts` 完成：先过滤非 `active` 与过期条目，再对中英文混合文本切词（英文按词元、中文按单字与二元片段），结合 BM25 词频权重、重要度与时间衰减计算综合分，低于最低阈值的噪音结果直接过滤。

## 四、两层遗忘机制

为了避免长期运行后旧事实与新事实冲突、过时记录干扰检索结果，清理与遗忘分成两层协同：

### 1. 纯代码规则遗忘（零模型开销）

1. **分类有效期**：`episodic` 默认 30 天过期，到期在查询或写入时自动归档为 `archived`。被频繁命中的 `episodic` 记忆在检索时会顺延最低有效期（默认 7 天），避免活跃记录被误清。
2. **检索期衰减**：距离 `lastAccessedAt` 越久，检索权重越低（`episodic` 衰减快、`semantic` 衰减缓），长期不用的记录自然沉底。
3. **容量上限驱逐**：单个 `(userId, projectPath)` 作用域默认最多保留 200 条 `active` 记忆。超限时跳过 `pinned` 条目，按「重要度 × 访问活跃度 × 时间衰减」把最低分条目转入 `archived`。
4. **冲突替代与显式删除**：事实变更时通过 `supersede` 将旧记录标为 `superseded` 并指向新记录，确保默认检索只返回最新结论。用户要求忘掉某事时，由 `memory(action="delete")` 彻底删除。

### 2. 整理循环深度遗忘（模型自主整理）

纯代码规则无法识别表述不同但语义重复的碎片，也无法发现隐含的事实矛盾或失效的相对时间描述。这部分工作交给独立的整理循环 `runMemoryDreamLoop` 完成。

## 五、记忆整理循环与双触发调度

`runMemoryDreamLoop` 位于 `src/loops/memory-dream.ts`，作为第三个独立 AgentLoop 运行（`loopName = 'memory_dream'`），拥有独立提示词 `MEMORY_DREAM_SYSTEM_PROMPT`、独立步数上限（默认 8 步，首轮指令明确告知可用步数以引导并行批量读写）和超时控制。

```mermaid
flowchart TD
    TRIG["每 30 分钟定时器 或 CLI /dream"] --> LOCK["按 (userId, projectPath) 加整理互斥锁"]
    LOCK --> DIRTY{"定时触发且 dirty = false ?"}
    DIRTY -- 是 --> SKIP["直接返回 skipped，不消耗模型调用"]
    DIRTY -- 否 --> SWEEP["1. 执行确定性预清理 (sweepExpired + enforceCapacity)"]
    SWEEP --> EMPTY{"作用域为空且无清理项 ?"}
    EMPTY -- 是 --> MARK_EMPTY["标记完成并返回 skipped"]
    EMPTY -- 否 --> LOOP["2. 启动独立整理循环 (仅挂载 memory_dream 工具)"]
    LOOP --> ACT["自主 list 索引 -> 按需 search/read -> 增删改/合并/替代/归档/升级"]
    ACT -- 正常收敛 --> DONE["写入整理摘要，dirty 清零，上报 memory_dream_end"]
    ACT -- 超时或接口异常 --> FB["3. 自动降级执行确定性重复合并"]
    FB --> DONE
```

调度与并发保护规则：

1. **双触发入口**：`AgentRuntime.startMemoryDreamScheduler` 默认每 30 分钟扫描 `memory_dream_state` 中 `dirty = 1` 的作用域自动整理（定时器调用 `.unref()`，不阻塞进程退出）。CLI 同时提供 `/dream` 手动触发当前作用域整理，以及 `/memories` 查看记忆列表。
2. **按需跳过空跑**：定时整理开启 `onlyIfDirty = true`，距上次整理没有任何记忆写入或修改时直接跳过，避免浪费 Token。
3. **作用域互斥与对话解耦**：同一 `(userId, projectPath)` 同时只运行一个整理循环，定时器与 `/dream` 同时触发时直接复用进行中的任务。整理过程不锁定 `SessionManager`，不阻塞用户正常聊天。

## 六、权限控制与安全边界

整理循环本身也是 Agent，在其负责的记忆作用域内拥有完整的增删查改与整理权限，但通过四道硬代码边界约束风险：

| 控制维度 | 主对话循环 (`core`) | 记忆整理循环 (`memory_dream`) |
| --- | --- | --- |
| 工具范围隔离 | `todo`、`calculator`、`weather`、`memory`、`pwsh` | 使用独立 `ToolRegistry`，仅暴露 `memory_dream`，完全屏蔽业务与外部工具 |
| 可执行动作 | `list`、`search`、`read`、`save`、`update`、`supersede`、`delete`，以及历史会话 `list_sessions`、`search_sessions`、`read_session` | 完整记忆增删查改与整理（`list`、`search`、`read`、`save`、`update`、`delete`、`merge`、`supersede`、`archive`、`promote`），外加同作用域历史会话只读查阅（`list_sessions`、`search_sessions`、`read_session`） |
| 作用域硬隔离 | 按 `userId` 与「当前项目 + 全局」访问，禁止跨其他项目 | 严格锁定单一 `(userId, projectPath)`，硬拦截跨用户与跨项目合并或删除 |
| 预算与审计 | 受主循环 `maxSteps` 限制，`TraceHub` 记录 `loopName = 'core'` | 受独立 `maxSteps`、超时和单次写操作配额（默认 30 次）限制，`TraceHub` 记录 `loopName = 'memory_dream'` |
