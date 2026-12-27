# 待办清单

## 一、待讨论与后续扩展

| 主题 | 具体事项 | 状态 |
| --- | --- | --- |
| 交互入口 | 当前提供多会话 TUI 与 Plain CLI，是否增加一层 HTTP 服务接口 | 待定 |
| 工具扩展 | 按需补充 `search`（mock）与 `read_docs`（读取本地文档），挂载至 `src/tools/` | 待定 |
| 工具执行策略 | 为 `Tool` 增加可选 `timeoutMs`，由 `ToolRegistry` 基于 `signal` 统一派生超时控制 | 待定 |
| 工具执行并发 | 为只读工具添加标记，同轮多个只读调用并发执行，写操作保持串行 | 待定 |
| 多工作区 TUI | 向 `runtime.createSession({ projectPath })` 传入当前工作区路径，启用多项目界面切换 | 待定 |

## 二、架构设计题定稿

完整方案见 [docs/records/design-questions.md](docs/records/design-questions.md)。

| 模块 | 候选 A | 候选 B | 选定方案 |
| --- | --- | --- | --- |
| 模块一 Context / Performance | 首轮长窗口/多模态首字延迟压到 2s | 200 轮长对话上下文压缩与流畅衔接 | 选 B（200 轮长对话压缩） |
| 模块二 Memory | 熟悉半个月后追问历史问题的召回策略 | Agent Memory 经典框架、趋势与头部实践 | 选 A（半个月历史召回） |
| 模块三 Task | 长程任务防忘目标方案对比 | 每天早 9 点复盘昨日聊天的任务设计 | 选 A（长程防忘目标对比） |
| 模块四 Tool / Session Runtime | 异步工具执行与完成通知设计 | Session `busy` 时新消息与异步结果并发处理 | 选 B（`busy` 并发事件处理） |
| 模块五 Runtime 架构对比 | Claude Code 工具输出 vs OpenAI-compatible Function Calling | OpenHands 状态机优缺点与改进设计 | 选 A（工具输出协议对比） |

## 三、已完成里程碑

### 阶段 1：TS 工程骨架与最小 ReAct 循环
- [x] 初始化 Git 仓库、TypeScript 工程、`.gitignore` 及 `.env.example`
- [x] 按领域拆分类型系统为 `src/types/`（`message`、`tool`、`llm`、`trace`、`hook`、`loop`、`session`、`runtime`、`memory`、`logging`）
- [x] 接入官方 `openai` SDK（优先 OpenAI Responses API，不支持时自动降级 Chat Completions，环境变量读取配置、支持 DeepSeek `high` 思考与 `reasoningItems` 回传）
- [x] 实现工具注册机制与 JSON Schema 参数校验（`ToolRegistry`、`validateToolArguments`）
- [x] 实现 LLM 输出解析逻辑（优先原生 `tool_calls` + 思考字段，回退解析 `<tool_call>` 与 ReAct 文本格式）
- [x] 统一建立 `src/loops/` 目录，实现无状态核心循环 `runCoreLoop`（`core-loop.ts`，含 8 个明确时机、CST-Pilot 风格强打断 Steering 与 Follow-up 排队）
- [x] 建立独立纯代码 Hook 系统 `src/hooks/`（8 个生命周期时机、4 种上下文放置位置、内置截断/阻断/注入/压缩触发 Hook）
- [x] 加入最大轮次限制、工具错误自纠回传与异常回滚
- [x] 编写整体架构与模块设计文档（[docs/architecture.md](docs/architecture.md)、`docs/design/`）

### 阶段 2：工具集完善、多 Session 隔离与 Runtime 宿主
- [x] 实现与 Session 严格 1-to-1 绑定的 `todo` 工具（`createTodoSessionResource` 适配）、`calculator` 以及接入 Open-Meteo 真实查询的 `weather` 工具（`WeatherProvider` 接口）
- [x] 抽离纯会话容器与状态机 `SessionManager`（不依赖 LLM、工具与 Hook）
- [x] 实现顶层宿主 `AgentRuntime`、`TraceHub` 多订阅分发与 `createDefaultRuntime`（支持 `SessionResourceLifecycle` 联动与回滚、自动注入 `userId`/`sessionId`）
- [x] 升级 CLI 交互入口接入 `createDefaultRuntime`（基于 `@opentui/react` + `@opentui/core` + `commander` 实现 4 标签实时 OpenTUI 页面，运行于 Bun，支持原生 Markdown 表格渲染、详情展开、会话列表键盘切换、`--sim` 离线模式与 `pnpm sim` 并发压测）
- [x] 增加默认 `app/` 配置与全量落盘目录（`config.json`、`sessions/`、`memory.sqlite`、`todos.json`、`logs/app.jsonl`）及 `pwsh` 安全工具
- [x] 补齐 CJK 安全双协议流式输出（Responses API / Chat Completions、`subscribeStream`、OpenTUI 与 Plain CLI 实时渲染）
- [x] 编写 Runtime 与会话模块文档（[docs/design/runtime.md](docs/design/runtime.md)、[docs/design/session.md](docs/design/session.md)）

### 阶段 3：Context 管理、Memory 与可观测性
- [x] 明确进入 Context 的信息边界（工具输出截断 Hook + 思考过程不回拼策略 + 4 种显式 `placement`）
- [x] 实现独立上下文压缩循环 `src/loops/compaction.ts`（Turn 边界保护、滚动摘要、规则降级）及自动触发 Hook
- [x] 实现单会话排队（Follow-up）与 CST-Pilot 风格强打断 Steering（LLM 抢占 + 工具跳过补齐协议）
- [x] 实现会话记录 JSONL 落盘与重启恢复（`FileSessionTranscriptStore` + `InMemorySessionTranscriptStore`），并接入 `memory` 与 `memory_dream` 历史会话检索与分页读取
- [x] 实现以工具为单位的 Memory 能力（基于 `node:sqlite` 持久化、预留 `projectPath`、两层遗忘机制、独立整理循环 `runMemoryDreamLoop`、30 分钟定时与 `/dream` 调度、默认随系统提示词注入的 4000 字上限简要记忆 Hook，见 [docs/design/memory.md](docs/design/memory.md)）
- [x] 实现按 `loopName` 区分的结构化 Trace 与多槽日志系统（`TraceLogger` + `StructuredLogger`，支持环形缓冲实时观测与 JSONL 落盘）
- [x] 构建离线大规模模拟压测引擎（`SimulationLLMClient` + `runSimulationSuite`），编写 [docs/usage/cli-and-logging.md](docs/usage/cli-and-logging.md) 并覆盖单测

### 阶段 4：测试用例
- [x] 搭建确定性 `ScriptedLLMClient`，零 API Key 跑通测试
- [x] 覆盖输出解析测试（原生 `tool_calls`、`reasoning_content`、`<think>`、文本格式回退与坏 JSON）
- [x] 覆盖基本循环测试（包含直答与多轮链式工具，文本格式回退与错误自纠，以及最大轮次截断、异常回滚和多轮追问）
- [x] 覆盖纯会话状态机与 `AgentRuntime` 端到端测试（双窗口隔离、切换续聊、资源回滚与一致性、`userId` 注入、多订阅 `TraceHub`）
- [x] 覆盖独立 Hook 系统、上下文压缩循环与强打断 Steering / Follow-up 排队专项测试
- [x] 覆盖会话记录 JSONL 落盘、崩溃恢复、跨重启续聊以及 AI 历史会话检索与权限拦截测试
- [x] 覆盖 Memory 跨会话召回、SQLite 持久化、双级作用域隔离、遗忘机制、Dream 整理循环（全 CRUD + 隔离 + 降级 + 定时调度）与放置位置测试
- [x] 覆盖日志系统与离线大规模并发模拟压测（`tests/logging-and-simulation.test.ts`）以及 OpenTUI 宽窄屏和命令面板渲染测试（`tests/tui-opentui.bun.test.tsx`）
- [x] 构建长时工程浸泡与压力测试体系（`src/simulation/{invariants,chaos,soak}.ts`、`pnpm soak`、`tests/stress-soak.test.ts`、`tests/live/stress-live.test.ts` 与 [docs/usage/testing.md](docs/usage/testing.md)）
- [x] 编写并实跑 14 条真实模型集成、压测与高难度工程用例（`pnpm test:live`）

### 阶段 5：文档、架构题与提交自检
- [x] 定稿 5 道架构设计题文档（[docs/records/design-questions.md](docs/records/design-questions.md)）
- [x] 编写 [README.md](README.md)（运行方式、系统设计、Memory 召回时机与放置方式说明）
- [x] 重组 `docs/` 为 `design/`、`usage/`、`records/` 三类目录，并按 `timdocize` 统一修订全部文档
- [x] 整理开发阶段 Prompt 摘要与故障修复记录（[docs/records/development-log.md](docs/records/development-log.md)）
- [x] 全仓密钥扫描 0 命中（仓库文件及完整 git 历史）
- [x] 验证全新环境一键安装与测试全通过，推送 GitHub 并核对 CI 结果
