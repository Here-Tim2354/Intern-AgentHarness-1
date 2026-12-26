# 待办清单

## 待讨论议题

### 1. 工具与交互范围（阶段 2 收尾）
- **交互入口**：当前已提供多 Session 切换 CLI，是否需要额外补一层 HTTP 接口？
- **工具扩展**：当前内置 `todo`、`calculator`、`weather`（Open-Meteo 真实查询）与 `memory`，是否再补 `search`（mock）和 `read_docs`（读取本地文档）？

### 2. 架构设计题选题（5 选 5，每模块选 1 题，已定稿见 [docs/architecture-qa.md](docs/architecture-qa.md)）

| 模块 | 候选 A | 候选 B | 定稿选择 |
| --- | --- | --- | --- |
| 模块一 Context / Performance | 首轮长窗口/多模态首字延迟压到 2s | 200 轮长对话上下文压缩与流畅衔接 | 选 B（200 轮长对话压缩） |
| 模块二 Memory | 熟悉半个月后追问历史问题的召回策略 | Agent Memory 经典框架、趋势与头部实践 | 选 A（半个月历史召回） |
| 模块三 Task | 长程任务防忘目标方案对比 | 每天早 9 点复盘昨日聊天的任务设计 | 选 A（长程防忘目标对比） |
| 模块四 Tool / Session Runtime | 异步工具执行与完成通知设计 | Session `busy` 时新消息与异步结果并发处理 | 选 B（`busy` 并发事件处理） |
| 模块五 Runtime 架构对比 | Claude Code 工具输出 vs OpenAI-compatible Function Calling | OpenHands 状态机优缺点与改进设计 | 选 A（工具输出协议对比） |

---

## 实施待办

### 阶段 1：TS 工程骨架与最小 ReAct 循环
- [x] 初始化 Git 仓库、TypeScript 工程、`.gitignore`（屏蔽 `.env` 与密钥文件）及 `.env.example`
- [x] 按领域拆分类型系统为 `src/types/`（`message`、`tool`、`llm`、`trace`、`hook`、`loop`、`session`、`runtime`、`memory`、`logging`）
- [x] 接入官方 `openai` SDK（优先 OpenAI Responses API，不支持时自动降级 Chat Completions，环境变量读取配置、支持 DeepSeek `high` 思考与 `reasoningItems` 回传）
- [x] 实现工具注册机制与 JSON Schema 参数校验（`ToolRegistry`、`validateToolArguments`）
- [x] 实现 LLM 输出解析逻辑（优先原生 `tool_calls` + 思考字段，兜底 `<tool_call>` 与 ReAct 文本格式）
- [x] 统一建立 `src/loops/` 目录，实现无状态核心循环 `runCoreLoop`（`core-loop.ts`，含 8 个明确时机、CST-Pilot 风格强打断 Steering 与 Follow-up 排队）
- [x] 建立独立纯代码 Hook 系统 `src/hooks/`（8 个生命周期时机、4 种上下文放置位置、内置截断/阻断/注入/压缩触发 Hook）
- [x] 加入最大轮次限制、工具错误自纠回传与异常回滚
- [x] 编写整体架构与专题文档（`architecture.md`、`runtime.md`、`core-loop.md`、`compaction.md`、`memory.md`、`hooks.md`、`session.md`、`tools.md`）

### 阶段 2：工具集完善、多 Session 隔离与 Runtime 宿主
- [x] 实现与 Session 严格 1-to-1 绑定的 `todo` 工具（`createTodoSessionResource` 适配）、`calculator` 以及接入 Open-Meteo 真实查询的 `weather` 工具（`WeatherProvider` 接口）
- [x] 抽离纯会话容器与状态机 `SessionManager`（不依赖 LLM、工具与 Hook）
- [x] 实现顶层宿主 `AgentRuntime`、`TraceHub` 多订阅分发与 `createDefaultRuntime`（支持 `SessionResourceLifecycle` 联动与回滚、自动注入 `userId`/`sessionId`）
- [x] 升级 CLI 交互入口接入 `createDefaultRuntime`（基于 `ink` + `commander` 实现 5 标签实时 TUI 页面，支持 `--sim` 离线模式与 `pnpm sim` 并发压测）
- [x] 编写 Runtime 与会话专题文档（`docs/runtime.md`、`docs/session.md`）
- [ ] （可选后续扩展）按需补充 `search`（mock）与 `read_docs` 工具

### 阶段 3：Context 管理、Memory 与可观测性
- [x] 明确进入 Context 的信息边界（工具输出截断 Hook + 思考过程不回拼策略 + 4 种显式 `placement`）
- [x] 实现独立上下文压缩循环 `src/loops/compaction.ts`（Turn 边界保护、滚动摘要、规则降级）及自动触发 Hook
- [x] 实现单会话排队（Follow-up）与 CST-Pilot 风格强打断 Steering（LLM 抢占 + 工具跳过补齐协议）
- [x] 实现会话记录 JSONL 落盘与重启恢复（`FileSessionTranscriptStore` + `InMemorySessionTranscriptStore`），并接入 `memory` 与 `memory_dream` 历史会话检索与分页读取
- [x] 实现以工具为单位的 Memory 能力（基于 `node:sqlite` 持久化、预留 `projectPath`、两层遗忘机制、独立整理循环 `runMemoryDreamLoop`、30 分钟定时与 `/dream` 调度、默认随系统提示词注入的 4000 字上限简要记忆 Hook，并完成 `docs/memory.md`）
- [x] 实现按 `loopName` 区分的结构化 Trace 与多槽日志系统（`TraceLogger` + `StructuredLogger`，支持环形缓冲实时观测与 JSONL 落盘）
- [x] 构建离线大规模模拟压测引擎（`SimulationLLMClient` + `runSimulationSuite`），编写 `docs/logging-and-cli.md` 并覆盖单测

### 阶段 4：测试用例
- [x] 搭建确定性 `ScriptedLLMClient`，零 API Key 跑通测试
- [x] 覆盖输出解析测试（原生 `tool_calls`、`reasoning_content`、`<think>`、文本兜底与坏 JSON）
- [x] 覆盖基本循环测试（包含直答与多轮链式工具，纯文本兜底与错误自纠，以及最大轮次截断、异常回滚和多轮追问）
- [x] 覆盖纯会话状态机与 `AgentRuntime` 端到端测试（双窗口隔离、切换续聊、资源回滚与一致性、`userId` 注入、多订阅 `TraceHub`）
- [x] 覆盖独立 Hook 系统、上下文压缩循环与强打断 Steering / Follow-up 排队专项测试
- [x] 覆盖会话记录 JSONL 落盘、崩溃恢复、跨重启续聊以及 AI 历史会话检索与权限拦截测试
- [x] 覆盖 Memory 跨会话召回、SQLite 持久化、双级作用域隔离、遗忘机制、Dream 整理循环（全 CRUD + 隔离 + 降级 + 定时调度）与放置位置测试
- [x] 覆盖日志系统、Ink TUI 渲染与离线大规模并发模拟压测测试（`tests/logging-simulation-tui.test.tsx`）
- [x] 构建长时工程浸泡与压力测试体系（`src/simulation/{invariants,chaos,soak}.ts`、`pnpm soak`、`tests/stress-soak.test.ts`、`tests/live/stress-live.test.ts` 与 `docs/stress-testing.md`），覆盖健壮性、生命周期安全、磁盘重启恢复、混沌故障与多小时运行
- [x] 编写并实跑 14 条真实模型集成、压测与高难度工程用例（`pnpm test:live`，基于 `deepseek-flash` high 与 Responses API 覆盖链式工具、双窗口隔离、计算、SQLite 记忆与 supersede、JSONL 重启检索、真实压缩、Dream 整理、在途 Steering、多纪元浸泡、12KB 截断自纠、多轮项目重启验收、256×256 GEMM+Softmax 算子优化与并发 DAG 调度器工程开发）

### 阶段 5：文档、架构题与提交自检
- [x] 讨论并定稿 5 道架构设计题文档（[docs/architecture-qa.md](docs/architecture-qa.md)）
- [x] 编写 `README.md`（运行方式、系统设计、Memory 召回时机与放置方式说明）
- [x] 按 `timdocize` 与去 AI 味规范统一整理 `docs/` 专题文档
- [x] 整理 AI Prompt 与问题解决记录文档（[docs/ai-prompt-log.md](docs/ai-prompt-log.md)）
- [x] 全仓扫描确认零 API Key 与密钥泄漏（105 个仓库文件及完整 git 历史均 0 命中）
- [x] 验证全新环境一键安装与测试全通过，推送 GitHub 并核对提交内容
