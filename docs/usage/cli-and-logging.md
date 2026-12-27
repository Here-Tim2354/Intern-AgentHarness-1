# 日志系统、TUI 页面与 CLI 入口

本文档说明结构化日志系统、基于 OpenTUI（`@opentui/react` + `@opentui/core`，运行于 Bun）和 Commander 的终端页面以及交互命令规范。顶层宿主见 [runtime.md](../design/runtime.md)，测试分层与长时浸泡压测见 [testing.md](testing.md)。

源码位置：`src/types/logging.ts`、`src/logging/`、`src/tui/`、`src/cli.ts`、`src/simulation/sim-llm.ts`、`src/simulation/runner.ts`

## 一、结构化日志系统

终端界面启用后，不能再直接向标准输出打印零散文本。日志系统通过 `StructuredLogger` 统一收敛运行时日志和全部循环 Trace，并按槽位分发。

```mermaid
flowchart LR
    HUB["TraceHub (core / compaction / memory_dream)"] --> BRIDGE["attachLoggerToRuntime"]
    APP["Runtime / Simulation / TUI"] --> LOGGER["StructuredLogger (分级过滤 + 槽位隔离)"]
    BRIDGE --> LOGGER

    LOGGER --> S1["MemoryLogSink (环形缓冲 + 实时订阅)"]
    LOGGER --> S2["JsonlFileLogSink (追加写 JSONL 文件)"]
    LOGGER --> S3["ConsoleLogSink (仅非 TUI 模式使用)"]

    S1 --> TUI["OpenTUI 实时日志条与日志页"]
    S2 --> DISK["本地 *.jsonl 日志文件"]
```

核心设计规则：

1. **四级过滤**：支持 `debug`、`info`、`warn`、`error` 四个级别，通过 `AGENT_LOG_LEVEL` 或 `--log-level` 控制输出阈值。
2. **Trace 自动映射**：`attachLoggerToRuntime` 订阅 `AgentRuntime` 的全量 `TraceEvent` 并按事件性质定级。`hook_error` 和 `error` 记为 `error`，`steered`、`max_steps_reached` 以及失败的 `tool_result` 记为 `warn`，工具调用和压缩、记忆整理及运行起止记为 `info`，单步细节记为 `debug`。
3. **多槽隔离与落盘**：`MemoryLogSink` 保留最近 1000 条结构化日志供 TUI 实时订阅和条件查询。配置 `AGENT_LOG_FILE` 或 `--log-file` 后，`JsonlFileLogSink` 按行追加完整 JSON 到磁盘，单个槽抛错不影响主流程。

## 二、OpenTUI 页面与交互指令

交互层采用 `@opentui/react` 与 `@opentui/core`（由 Zig 原生渲染引擎驱动，运行于 Bun，启用 `alternate-screen` 交替屏幕缓冲区与鼠标支持）和 `commander`（CLI 参数与子命令解析器）。在 TTY 终端中默认启动全屏分栏 TUI 页面，非 TTY 管道或指定 `--plain` 时自动回退为纯文本行交互模式。`src/cli.ts` 仅在进入 TTY 终端界面时动态加载 `src/tui/`，纯 Node.js 环境仍可直接导入核心库或运行 `--plain`。

### 界面布局与配色

1. **中性灰阶加单一主色**：采用纯净深色灰阶基底（`#0f1115` / `#161920` / `#1e222c`）配单一主色 `#4f9cf9`，状态色仅用于状态圆点与简短状态标签。
2. **自适应分栏**：终端宽度 `>= 96` 列时右侧显示可折叠状态栏（会话、待办、记忆与实时运行日志）。窄屏自动收起侧栏，在对话视图底部保留 3 行实时日志条。
3. **原生滚动与单行工具摘要**：对话、日志、会话和记忆视图统一使用 OpenTUI 原生 `<scrollbox>`（对话流启用 `stickyScroll` 自动贴底，带原生细滑块）。工具调用与结果合并为单行摘要并启用 `truncate`，模型回复支持多行自动换行与鼠标选中。
4. **原生输入框、流式 Markdown 与命令面板**：底部输入框使用 OpenTUI 原生 `<input>`（支持光标移动、粘贴与行内编辑）。助手回复与流式内容使用 OpenTUI 原生 `<markdown>` 渲染标题、列表、任务项、链接、代码块与 CJK 网格表格（代码块走自定义左边框渲染，避免触发 Tree-sitter 初始化告警）。按 `Ctrl+O` 或点击条目展开思考过程与工具完整参数/结果，按 `Ctrl+P` 打开悬浮命令面板，输入 `/` 弹出联想菜单。空会话显示 `<ascii-font>` 欢迎标题与 4 条快捷示例。

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+P` | 打开或关闭悬浮命令面板 |
| `Ctrl+O` | 展开或收起思考过程、工具参数、完整工具结果与长摘要（也支持点击条目标题单独切换） |
| `Ctrl+B` | 展开或收起右侧状态栏 |
| `Tab` / `Shift+Tab` | 联想菜单展开时补全指令，其余场景切换视图标签 |
| `↑` / `↓` | 浏览命令面板或联想菜单，普通输入态翻阅历史输入 |
| `PgUp` / `PgDn`（或 `Ctrl+U` / `Ctrl+D`） | 向上或向下滚动对话与日志内容 |
| `Esc` | 关闭命令面板或清空当前输入 |
| `Ctrl+C` | 退出终端界面并恢复原终端画面 |

### 4 个视图标签（按 `Tab` 或 `Shift+Tab` 切换）

| 标签 | 展示内容 | 常用操作 |
| --- | --- | --- |
| `1 对话` | 欢迎页快捷示例、多行消息流与单行工具摘要，窄屏附 3 行最近动态条 | 普通回车发送或排队，运行中用 `!内容` 或 `/steer` 中途改向，用 `/abort` 停止 |
| `2 会话` | 多窗口对话对齐表格、待发与摘要状态，以及选中对话待办 | `↑`/`↓` 选择预览，`Enter` 或点击进入对话，`/new`、`/switch <id>`、`/compact`、`/close`、`/delete <id>` |
| `3 记忆` | 长期记忆表格、整理状态与历史对话列表 | `/memories active\|archived\|superseded\|all`、`/dream` |
| `4 日志` | 分级运行记录表格与计数（D/I/W/E） | `/logs all\|debug\|info\|warn\|error` 按级别筛选，`PgUp`/`PgDn` 滚动 |

### 统一斜杠指令表（TUI 与 Plain 模式通用）

| 指令 | 作用 |
| --- | --- |
| `/new [标题]` | 开启一段新对话并切换到该窗口 |
| `/sessions` | 列出所有对话的状态和消息数，以及待办统计与摘要状态 |
| `/switch <id>` | 切换到指定对话继续聊天 |
| `/steer <内容>` 或 `!<内容>` | 暂停当前回复并按新要求继续 |
| `/abort` | 停止当前回复并保留已有记录 |
| `/todos` | 查看当前对话的待办列表 |
| `/memories [状态]` | 查看当前用户的长期记忆列表（支持 `active`、`archived`、`superseded`、`all`） |
| `/dream` | 整理并更新当前用户的长期记忆 |
| `/compact` | 总结较早内容以节省对话长度 |
| `/logs [级别]` | 查看或筛选最近的运行记录 |
| `/details [on\|off]` | 展开或收起思考过程、工具参数、完整结果与长摘要（别名 `/expand`） |
| `/sidebar` | 展开或收起右侧状态栏 |
| `/close [id]` | 归档当前或指定对话（只读保留） |
| `/delete <id>` | 删除指定对话及对应待办和本地记录 |
| `/help` / `/exit` | 查看帮助或退出程序 |

### 默认 `app/` 配置与持久化目录

CLI 启动时默认读写当前工作目录下的 `app/` 目录（已加入 `.gitignore`），无需每次手动传入路径参数。`--app-dir <dir>` 与 `AGENT_APP_DIR` 可指定其他目录，`--no-persist` 切换为纯内存模式。

| 文件或子目录 | 用途 |
| --- | --- |
| `app/config.json` | 非密钥运行默认值（`userId`、`projectPath`、`apiMode`、`model`、`baseURL`、`reasoningEffort`、`maxSteps`、`dreamIntervalMin`、`logLevel`、`pwsh` 以及各数据文件相对路径），首次启动自动创建 |
| `app/sessions/<sessionId>.jsonl` | 会话消息与元数据追加写盘，重启自动恢复 |
| `app/memory.sqlite` | SQLite 长期记忆库（WAL 模式） |
| `app/todos.json` | 按会话 1-to-1 绑定的待办列表，变更时原子写盘并在重启后恢复 |
| `app/logs/app.jsonl` | 结构化 JSONL 运行日志 |

配置优先级从高到低为：CLI 参数 > 环境变量 > `app/config.json` > 内置默认值。API 密钥继续通过 `.env` 或系统环境变量提供，`saveAppConfig` 仅持久化白名单内的非密钥字段。

### 常用启动命令

```bash
# 1. 启动 TUI（读取 OPENAI_API_KEY 或 DEEPSEEK_API_KEY，默认优先 Responses API 并落盘至 ./app/）
pnpm dev

# 2. 指定协议模式与思考强度（如 DeepSeek high），或用 --no-pwsh 禁用 pwsh 命令行工具
pnpm dev -- --api-mode responses --reasoning high

# 3. 离线模拟模式启动 TUI（零 API Key，使用内置 SimulationLLMClient，默认落盘至 ./app/）
pnpm dev:sim

# 4. 指定自定义配置目录，或使用 --no-persist 运行纯内存临时会话
pnpm dev:sim -- --app-dir ./data/my-app
pnpm dev:sim -- --no-persist

# 5. 运行批量离线并发压测
pnpm sim -- -s 12 -t 4 -c 4 -u 3 --log-file ./data/sim.jsonl

# 6. 运行长时工程浸泡压测（支持 sim 离线与 live 真实模型，详规见 testing.md）
pnpm soak -- --mode sim --duration 30s --restarts 1 --work-dir ./data/soak-sim

# 7. 运行真实模型全链路集成、压测与工程开发测试（14 题）
pnpm test:live
```

## 三、离线模拟入口

`src/simulation/` 中的 `SimulationLLMClient` 与 `runSimulationSuite` 为 CLI 和 TUI 提供零 API Key 的确定性模拟后端，直接驱动真实的 `AgentRuntime`、工具注册表以及 SQLite 和 JSONL 持久化层：

1. **`SimulationLLMClient`**：按用户输入语义返回标准 OpenAI 格式的 `toolCalls` 和思考字段，支持天气与待办联动、算术求值以及长期记忆读写和历史会话检索，同时支持压缩与整理循环并响应 `AbortSignal` 强打断。
2. **`runSimulationSuite`**：按并发度运行多用户多会话对话，覆盖链式工具与强打断 Steering，以及上下文压缩和记忆整理循环。结束后校验 1-to-1 资源一致性，输出耗时与吞吐速率，同时汇总平均和 P95 延迟以及日志分级计数。
