# Intern-AgentHarness-1

从零实现的最小可用 TypeScript Agent Harness，不依赖第三方 Agent 框架，基于官方 `openai` SDK 构建。核心能力包括多会话严格隔离、CST-Pilot 风格在途强打断（Steering）与排队（Follow-up），以及独立上下文滚动压缩和基于 `node:sqlite` 的跨会话长期记忆。配套提供纯代码 Hook 系统与 JSONL 会话持久化，外加基于 OpenTUI（Bun）的终端页面和多小时压力浸泡引擎。

## 一、运行方式

### 1. 环境准备

要求 Node.js `>= 22.5.0`（使用内置 `node:sqlite`）、`pnpm`，以及运行 OpenTUI 终端界面所需的 `bun`（实测 `1.5.0`，直接兼容 `node:sqlite`）。

```bash
pnpm install
```

### 2. 零 API Key 离线体验与测试（推荐先跑）

无需配置任何密钥即可运行全量质量校验、离线 TUI 页面和并发压测：

```bash
# 全量校验：Biome 检查 + 严格 TypeScript 类型检查 + 编译 + 90 条 Vitest 测试 + 5 条 OpenTUI 原生渲染测试
pnpm check

# 启动 4 标签 OpenTUI 全屏终端页面（内置确定性 SimulationLLMClient）
pnpm dev:sim

# 运行离线并发模拟压测（12 会话 × 4 轮，4 并发）
pnpm sim -- -s 12 -t 4 -c 4 -u 3

# 运行离线浸泡压测（30 秒，含中途磁盘重启恢复）
pnpm soak -- --mode sim --duration 30s --restarts 1
```

### 3. 连接真实模型运行

复制 `.env.example` 为 `.env` 并在本地填写密钥：

```bash
cp .env.example .env
```

支持标准 OpenAI 环境变量（`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL`），同时兼容 `DEEPSEEK_API_KEY` 自动配置（默认 `deepseek-flash`、`high` 思考档位）。协议层默认优先调用 OpenAI Responses API（`apiMode = auto`，固定 `store: false`），上游明确不支持 `/responses` 时自动降级到 Chat Completions。

```bash
# 启动真实模型 OpenTUI 页面（默认读写 ./app/ 配置与落盘目录；非 TTY 或传 --plain 时自动回退为纯文本行模式）
pnpm dev

# 指定自定义配置目录，或使用 --no-persist 切换为纯内存模式
pnpm dev -- --app-dir ./custom-app
pnpm dev:sim -- --no-persist

# 运行 14 条真实模型集成、压测与高难度工程测试（含算子优化与 DAG 调度器开发）
pnpm test:live

# 运行数小时真实模型浸泡压测（带每轮节流与硬 Token 预算熔断，按 Ctrl+C 优雅收尾）
pnpm soak -- --mode live --duration 4h --concurrency 2 --restarts 3 --turn-delay 3000 --max-tokens 2000000 --dream-every 30m --work-dir ./data/soak-live
```

## 二、系统设计

系统将顶层宿主和纯会话状态机解耦，并把三类无状态 AgentLoop、纯代码 Hook 与存储层严格分层，依赖保持单向无环。

```mermaid
flowchart TB
    ENTRY["CLI / OpenTUI / 测试与浸泡引擎 (src/cli.ts, src/tui/, src/simulation/)"] --> RT["AgentRuntime (src/runtime/)"]

    RT --> SM["SessionManager + SessionInputQueue (src/session/)"]
    RT --> TS["SessionTranscriptStore (*.jsonl 持久化与检索)"]
    RT --> RES["SessionResourceLifecycle (如 1-to-1 TodoStore)"]
    RT --> HUB["TraceHub -> StructuredLogger (src/logging/)"]

    RT -- "注入 sessionId / userId / projectPath" --> CORE["runCoreLoop (ReAct + Steering + Follow-up)"]
    RT -- "独立超时调度" --> COMP["runCompactionLoop (Turn 边界保护滚动摘要)"]
    RT -- "30 分钟定时 / /dream" --> DREAM["runMemoryDreamLoop (作用域隔离记忆整理)"]

    CORE --> HOOK["HookRunner (8 个时机 / 4 种放置位置)"]
    CORE --> REG["ToolRegistry (JSON Schema 校验)"]
    CORE --> LLM["OpenAIAdapter (Responses API 优先) + OutputParser"]
    COMP --> LLM
    DREAM --> LLM

    REG --> TOOLS["todo / calculator / weather(Open-Meteo) / memory / pwsh"]
    TOOLS --> SQLITE["SqliteMemoryStore (node:sqlite)"]
    DREAM --> SQLITE
    HOOK -. "超阈值触发" .-> COMP
    HOOK -. "4000 字简要记忆注入" .-> SQLITE
```

### 核心模块职责

| 模块 | 路径 | 职责说明 |
| --- | --- | --- |
| 顶层宿主 | `src/runtime/` | `AgentRuntime` 装配全局依赖并统一注入 `sessionId`、`userId` 与预留 `projectPath`，联动会话附属资源生命周期，提供多订阅 `TraceHub` |
| 纯会话状态机 | `src/session/` | `SessionManager` 仅管理元数据、消息历史与状态流转。`SessionInputQueue` 承载强打断 Steering 与 Follow-up 排队。`FileSessionTranscriptStore` 按 `<dir>/<sessionId>.jsonl` 落盘并支持重启恢复 |
| 三类独立循环 | `src/loops/` | 无状态函数设计：`runCoreLoop` 驱动双层 ReAct 与双抢占点，`runCompactionLoop` 保护 Turn 边界生成滚动摘要并支持规则降级，`runMemoryDreamLoop` 周期整理长期记忆 |
| 纯代码 Hook | `src/hooks/` | 暴露 8 个生命周期时机与 4 种显式 `placement`，负责工具输出截断和阻断，同时提供自动压缩写回与简要记忆注入，单个 Hook 抛错隔离不影响主循环 |
| 模型与工具层 | `src/llm/`、`src/tools/` | `OpenAIAdapter` 优先 Responses API 并自动透传 `reasoningItems`。`parseModelOutput` 优先原生 `tool_calls` 并回退解析文本格式。工具层负责 Schema 校验，内置 `todo`、`calculator`、`weather`、`memory` 和带安全提示词与高风险拦截的 `pwsh` |
| 日志与压测 | `src/logging/`、`src/tui/`、`src/simulation/` | 四级结构化日志与多槽落盘、4 标签实时 OpenTUI 页面，以及支持混沌故障注入、不变量全检与磁盘重启演练的长时浸泡引擎 |

### Context 信息边界与压缩策略

1. **进入 Context 的内容**：用户输入与助手回复，加上工具调用及截断后的工具结果（默认单条上限 4000 字符，防止大日志占满窗口），以及按需召回的记忆片段。
2. **思考过程隔离**：模型返回的 `reasoning_content`、`reasoning` 与 `<think>` 统一收入内部 `thought` 与 Trace 用于观测，不拼接回后续请求的 `content`。在 Responses API 多步工具调用链中，按协议原样回传结构化 `reasoningItems` 以保证推理连贯。
3. **上下文滚动压缩**：超过 `maxContextChars` 阈值时由 `createAutoCompactionHook` 触发独立 `runCompactionLoop`，只在完整用户 Turn 边界切分（保持 `assistant(toolCalls)` 与 `role = 'tool'` 完整配对），将旧轮折叠为结构化摘要后通过 `commitWorkingMessages` 写回工作历史与 `.jsonl`，模型异常时自动降级为确定性规则摘要。

## 三、Memory 召回时机与放置方式

长期记忆基于 `node:sqlite` 按 `(userId, projectPath)` 双级作用域隔离（`projectPath` 为空代表用户全局偏好，有值代表项目局部约束）。两个身份字段均由 `AgentRuntime` 强注入，参数 Schema 禁止模型自填。

### 三层召回时机与上下文放置

| 召回层级 | 触发时机 | 上下文放置方式 | 缓存与 Token 设计 |
| --- | --- | --- | --- |
| 默认简要记忆注入（`createMemoryIndexHook`） | 每次模型请求前的 `before_llm_request` 时机 | 放入 `after_system`（紧随 `messages[0]` 系统提示词作为独立 `role = 'system'` 块） | 仅取高优先活跃条目的标题与短预览，硬上限 **4000 字符**。组装时操作当次请求副本，不修改静态 `messages[0]`，也不写入持久化对话历史 |
| 按需深查长期记忆（`memory` 工具） | 模型推理中发现简要记忆信息不足，或需要读写、替代与删除时主动调用 | 作为标准 `role = 'tool'` 消息进入当前步上下文 | `search` 结合中英文切词与 BM25 词频，叠加重要度和时间衰减排序。命中后用 `read` 拉取完整正文，避免把全量历史放入每轮请求 |
| 回查历史会话文件（`memory` 工具） | 用户追问数周前细节且长期记忆未提炼时，模型主动调用 `list_sessions` / `search_sessions` / `read_session` | 作为标准 `role = 'tool'` 消息进入当前步上下文 | 先按 BM25 检索落盘 `.jsonl` 命中片段，再按 `offset` 与 `limit` 分页读取原始对话，严格受 `(userId, projectPath)` 边界校验 |

### 两层遗忘与独立整理循环

1. **纯代码规则遗忘（零模型开销）**：`episodic` 事件记忆默认 30 天过期（命中检索自动顺延 7 天），`semantic` 事实记忆默认不过期。检索期叠加时间衰减，单作用域上限 200 条活跃记录（跳过 `pinned` 置顶项按综合分归档淘汰）。事实变更时通过 `supersede` 建立替代链确保默认只召回最新结论。
2. **独立整理循环（`runMemoryDreamLoop`）**：每 30 分钟扫描 `memory_dream_state` 中 `dirty = 1` 的作用域自动整理（无变更直接跳过），也支持 CLI 执行 `/dream` 手动触发。整理循环使用独立 `ToolRegistry` 仅暴露 `memory_dream`（锁定单一作用域的全 CRUD 与历史会话只读查阅），受步数、超时和写配额限制，同作用域互斥且不阻塞聊天。

## 四、测试体系与实测基线

| 套件 | 命令 | 规模与覆盖范围 |
| --- | --- | --- |
| 离线确定性单测与压测 | `pnpm check` | **17 个 Vitest 文件 / 90 条用例 + 1 个 Bun OpenTUI 文件 / 5 条用例**（零 API Key）。涵盖核心循环、双窗口隔离、Hook、压缩写回、Steering / Follow-up 队列、SQLite 记忆、Dream 整理、`app/` 配置与全量落盘恢复、`pwsh` 安全拦截与进程中止、CJK 安全双协议流式输出、32 并发混沌浸泡和 OpenTUI 宽窄屏、详情展开、Markdown 表格与会话键盘切换 |
| 真实模型全链路与工程压测 | `pnpm test:live` | **3 个文件 / 14 条用例**（实跑 `deepseek-flash` `high` + OpenAI Responses API 全过）。涵盖真实 Open-Meteo 天气链和双窗口隔离，以及跨重启检索 `.jsonl`、真实压缩与 Dream 整理。高压与工程题包含 12KB 日志截断加 503 自纠、双纪元重启浸泡、**`256×256` GEMM + Softmax 算子优化（实测 3.32x–4.61x 加速，误差 `<= 2.22e-15`）**和**从零实现并发 DAG 调度器加 Steering 强插优先级需求（7/7 -> 8/8 独立测试验真）** |

## 五、文档索引

| 分类 | 文档 | 内容职责 |
| --- | --- | --- |
| 全局 | [docs/architecture.md](docs/architecture.md) | 分层架构、模块职责总表与代码阅读顺序 |
| 模块设计 | [docs/design/runtime.md](docs/design/runtime.md) | 顶层宿主装配、资源生命周期联动、身份注入与 TraceHub |
| 模块设计 | [docs/design/session.md](docs/design/session.md) | 纯会话状态机、并发队列与 JSONL 持久化恢复 |
| 模块设计 | [docs/design/core-loop.md](docs/design/core-loop.md) | 无状态 ReAct 双层循环、CST-Pilot 强打断与输出解析 |
| 模块设计 | [docs/design/compaction.md](docs/design/compaction.md) | Turn 边界保护、滚动摘要与规则降级 |
| 模块设计 | [docs/design/hooks.md](docs/design/hooks.md) | 纯代码 Hook 8 个时机、4 种放置位置与错误隔离 |
| 模块设计 | [docs/design/memory.md](docs/design/memory.md) | SQLite 存储结构、两层遗忘与 `memory_dream` 整理循环 |
| 模块设计 | [docs/design/tools.md](docs/design/tools.md) | 工具契约、Schema 校验、`todo` 绑定与真实天气接口 |
| 运行与验证 | [docs/usage/cli-and-logging.md](docs/usage/cli-and-logging.md) | CLI 参数、4 标签 OpenTUI 页面、快捷键、斜杠指令与结构化日志 |
| 运行与验证 | [docs/usage/testing.md](docs/usage/testing.md) | 离线单测、真模型测试与长时浸泡压测（含实测基线） |
| 过程记录 | [docs/records/design-questions.md](docs/records/design-questions.md) | 5 个模块的架构设计题解答与方案对比 |
| 过程记录 | [docs/records/development-log.md](docs/records/development-log.md) | 开发阶段关键 Prompt 摘要与 7 条故障修复记录 |
| 待办 | [TODO.md](TODO.md) | 后续可选扩展议题与已完成里程碑 |
