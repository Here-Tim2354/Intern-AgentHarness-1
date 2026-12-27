# AI Prompt 与问题解决记录

本文档记录 `Intern-AgentHarness-1` 在 2026-12-21 至 2026-12-26 开发期间的关键协作指令、架构演进节点以及真实遇到并修复的工程问题。

## 一、开发阶段与关键 Prompt 时间线

| 阶段与日期 | 关键协作 Prompt 摘要 | 实现结果与对应提交 |
| --- | --- | --- |
| 1. 起步与核心循环（12-21） | 明确仅做最小可用 Agent Harness，采用 TypeScript 和官方 `openai` SDK，先从基本 ReAct 循环开始并同步画架构流程图。要求工具设计单独成文档 `tools.md` | `9c40ef9`：搭建工程骨架与 ReAct 循环，接入 `ToolRegistry` 和 `TodoStore` |
| 2. 会话隔离与模块拆分（12-21） | 要求一个会话严格对应一个 `todo` 并做校验与生命周期管理。为 `weather` 接入免密钥真实查询接口，把 `todo` 和 `calculator` 拆成独立文件，并把 `AgentLoop` 抽成类似 Pi 的无状态函数 | `30e2239`、`c0ed499`：拆分工具、接入 Open-Meteo 实时天气，抽离无状态循环 |
| 3. Hook、压缩与打断队列（12-21） | 确认上下文压缩属于第二个独立 `AgentLoop`。所有循环统一放入 `src/loops/`，把 `react.ts` 重命名为 `core-loop.ts` 并拆分 `src/types/`。同时引入纯代码 Hook 系统与明确时机字段，并实现 Follow-up 排队与强打断 Steering | `3df4178`、`016be9c`：拆分 10 个类型子模块，完成 Hook 系统以及独立压缩循环与双队列 |
| 4. 顶层宿主与长期记忆（12-24） | 先设计顶层 `AgentRuntime`，再按工具单位设计长期记忆。引入 `node:sqlite` 并预留 `projectPath` 字段，每 30 分钟定时加 `/dream` 手动触发独立整理循环（赋予作用域内完整增删查改权限） | `c3f2ec4`、`1719dc9`：实现 `AgentRuntime`、`SqliteMemoryStore` 与 `runMemoryDreamLoop` |
| 5. 简要记忆注入与会话落盘（12-24） | 要求像系统提示词一样通过 Hook 注入不超过 4000 字的简要记忆。补充会话记录 `.jsonl` 落盘，支持 AI 检索历史会话文件 | `172b7b8`、`45c10e6`：默认 4000 字简要记忆 Hook 与 `FileSessionTranscriptStore` |
| 6. 工程规范化（12-24） | 整理仓库结构，统一代码规范与自动化校验 | `214438d`、`55fe7d7`：接入 Biome 与严格 `tsconfig`，补充 LF 规则、MIT 协议和 GitHub Actions CI |
| 7. TUI 与压测体系（12-25 至 12-26） | 引入成熟库补齐 CLI 终端页面与结构化日志。接入 DeepSeek `high` 思考真实测试并优先支持 OpenAI Responses API。设计多小时浸泡压测，并出算子优化与并发 DAG 调度两道真实工程题验真 | `06b2392`、`8ac5099`：Ink 5 标签 TUI、`StructuredLogger`、`OpenAIAdapter` Responses API 优先，附 74 条离线测试与 14 条真模型测试 |
| 8. 文档整理与收尾（12-26） | 按 `timdocize` 和去 AI 味规范统一整理 `README.md` 与 `docs/`，补齐 5 道架构设计题定稿、AI 协作记录和全新环境校验 | `25e292a`、`6a103f0`、`660fb76` |
| 9. 迁移至 OpenTUI + Bun（12-27） | 要求将终端界面迁移到 OpenTUI 并引入 Bun 运行时 | 移除 `ink`，接入 `@opentui/core` 与 `@opentui/react`（`0.9.19`）和 Bun `1.5.0`，重写 5 视图原生组件并接入 `oven-sh/setup-bun` CI |
| 10. 新增 `pwsh` 工具（12-27） | 要求配置 `pwsh` 工具并附带防破坏性操作提示词 | 新增 `src/tools/pwsh.ts`，挂载 `PWSH_SAFETY_PROMPT` 和 `detectDestructivePwshCommand` 高风险命令拦截，并同步接入 `DEFAULT_SYSTEM_PROMPT`、`createDefaultRuntime` 与 `--no-pwsh` 参数 |
| 11. 补齐 CJK 安全流式输出（12-27） | 要求支持流式输出并妥善处理 CJK | 新增 `src/llm/stream.ts` 代理对与 UTF-8 缓冲过滤，打通 Responses / Chat Completions 双协议流式、Runtime `subscribeStream`、`SimulationLLMClient.stream`、OpenTUI 32ms 合帧渲染与 Plain CLI 实时打印 |
| 12. 默认 `app/` 配置与落盘目录（12-27） | 要求补齐 `app/` 配置目录，默认落盘会话与运行配置 | 新增 `src/runtime/app-dir.ts`（`config.json` 白名单非密钥配置与原子写），为 `TodoStore` 增加可选 JSON 持久化，CLI 默认落盘 `./app/`（含 `sessions/`、`memory.sqlite`、`todos.json`、`logs/app.jsonl`），并提供 `--app-dir` 与 `--no-persist` |
| 13. 清理 TUI 中的测试与工程术语（12-27） | 要求从产品和用户视角审视 TUI，移除测试相关概念 | 移除 `5 压测` 标签、`SimView`、`/sim` 交互指令及内部实现术语，将交互界面精简为 `1 对话`、`2 会话`、`3 记忆`、`4 日志` 四个标签并改为面向用户的自然中文文案（保留 `pnpm sim` 与 `pnpm soak` 命令行子命令） |
| 14. TUI 支持展开思考过程与工具结果（12-27） | 要求允许展开模型输出过程并查看工具调用结果 | `buildChatBlocks` 保留完整 `thought`、格式化工具参数/结果与完整对话摘要，`ChatView` 支持 `Ctrl+O`、`/details` 全局切换与鼠标点击单条展开/收起，流式思考同样支持完整展开 |
| 15. 原生 Markdown 表格渲染与系统提示词元认知（12-27） | 要求 OpenTUI 渲染 Markdown（含表格），并在提示词中赋予 AI 对本项目的元认知 | 接入 OpenTUI 原生 `<markdown>` 与 `SyntaxStyle`（含 `grid` 表格和自定义代码块渲染），同时在 `DEFAULT_SYSTEM_PROMPT` 补入多会话隔离、本地 `app/` 持久化、改向与截断压缩边界、分层记忆和展示能力说明 |
| 16. 会话页支持上下键与 Enter 切换（12-27） | 要求进入会话列表后支持用上下键和 Enter 进入某个会话 | `SessionsView` 新增选中光标、当前会话标记与点击切换，输入为空时 `↑`/`↓` 预览对应待办，按 `Enter` 直接切入该会话对话页 |

---

## 二、真实遇到并解决的工程问题

| # | 问题现象 | 根因分析 | 解决方式与对应位置 |
| --- | --- | --- | --- |
| 1 | `TodoStore` 存在跨会话串写或孤儿数据风险 | 早期懒建桶会在未显式创建会话时自动生成待办桶，且工具参数若暴露 `sessionId` 会允许模型越权指定目标会话 | 移除隐式懒建桶，未绑定会话直接抛错。`todo` 工具 Schema 移除 `sessionId` 并开启 `additionalProperties: false`。`SessionManager.createSession` 失败时自动回滚已建资源（`src/tools/todo.ts`、`src/session/manager.ts`） |
| 2 | 中文带行政区后缀城市名（如「广州市」）查天气失败 | Open-Meteo 地理编码接口对带「市 / 区 / 县」后缀的中文地名匹配不稳定 | 在 `OpenMeteoWeatherProvider` 中加入后缀回退逻辑，首次无结果时自动去除末尾行政区后缀重查，并接入 `AbortController` 超时控制（`src/tools/weather.ts`） |
| 3 | DeepSeek 思考模式在多步工具链第二轮报错 | 启用思考协议后，上游接口要求回传 `assistant` 工具调用消息时保留独立的 `reasoning_content` 字段，只回传 `content` 和 `tool_calls` 会触发参数校验失败 | 在协议适配层同时保留并透传 `reasoning_content`（Chat Completions）和结构化 `reasoningItems`（Responses API），同时把思考文本从后续正文 `content` 隔离（`src/llm/client.ts`） |
| 4 | 超长会话超过压缩阈值后每轮重复触发压缩 | 早期压缩结果仅替换当次请求副本，运行期会话历史和磁盘 `.jsonl` 未同步缩减，导致下一轮总字符数依然超阈 | 为 `BeforeLLMRequestHookResult` 增加 `commitWorkingMessages`，`runCoreLoop` 收到后替换工作数组并置位 `historyReplaced`，`SessionManager.finishRun` 据此写入 `messages_replaced` 事件（`src/hooks/compaction-hook.ts`、`src/loops/core-loop.ts`、`src/session/manager.ts`） |
| 5 | 多小时压测下的内存、WAL 与并发边界隐患 | 长期轮转会话会让摘要缓存无限增长，SQLite WAL 文件缺少定期收缩，首步 LLM 请求前存在微任务窗口漏接 Steering | 给 `cachedSummaries` 增加 `maxCachedSessions` 上限（默认 500）。新增 `SqliteMemoryStore.checkpoint()` 在 `close()` 与 Dream 整理后执行 `PRAGMA wal_checkpoint(TRUNCATE)`。把 `turnSteerBaseline` 初始化前移至 `runAgentStart` 之前（`src/hooks/compaction-hook.ts`、`src/memory/sqlite-store.ts`、`src/loops/core-loop.ts`） |
| 6 | 真实模型跑 `memory_dream` 在 `maxSteps = 6` 时触顶中断 | 高思考模型在含历史会话文件的项目里习惯逐条串行深查，耗尽步数预算前未能收尾总结 | 在 `runMemoryDreamLoop` 首轮提示中显式注入 `maxSteps` 上限，引导模型在同一步并行批量调用工具并留出总结步（`src/loops/memory-dream.ts`） |
| 7 | Windows 下多文件并行跑真实模型测试出现 IPC 抖动与限流 | Vitest 默认并行启动多个 worker 进程，Windows 上并发调用外部大模型同时放大了 `tinypool` IPC 报错和接口限流概率 | 在 `vitest.live.config.ts` 中设置 `fileParallelism: false`，保持真实模型套件串行稳定执行，默认离线 `pnpm test` 和 CI 不受影响 |

---

## 三、协作方法总结

1. **先拆职责再加功能**：每当模块开始膨胀（例如 `types.ts`、工具模块或多个 `AgentLoop`），先停下来重构目录与类型边界，再接入下一个能力。
2. **先跑零密钥离线确定性测试，再接真实模型**：用 `ScriptedLLMClient` 和 `SimulationLLMClient` 固化协议与不变量检查，再通过隔离的 `pnpm test:live` 覆盖真实接口方言和长程工程题目。
3. **每完成一轮代码同步校对文档与安全**：把实现与文档、密钥扫描和去 AI 味复测放在同一次收尾流程里，防止 README、专题文档和代码现状脱节。
