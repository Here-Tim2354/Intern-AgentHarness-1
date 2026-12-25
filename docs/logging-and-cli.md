# 日志系统、TUI 页面与离线压测设计

本文档说明结构化日志系统、基于 Ink 和 Commander 的终端页面，以及离线大规模模拟压测引擎的设计与用法。顶层宿主见 [runtime.md](runtime.md)。

源码位置：`src/types/logging.ts`、`src/logging/`、`src/simulation/`、`src/tui/`、`src/cli.ts`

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

    S1 --> TUI["Ink TUI 实时日志条与日志页"]
    S2 --> DISK["本地 *.jsonl 日志文件"]
```

核心设计规则：

1. **四级过滤**：支持 `debug`、`info`、`warn`、`error` 四个级别，通过 `AGENT_LOG_LEVEL` 或 `--log-level` 控制输出阈值。
2. **Trace 自动映射**：`attachLoggerToRuntime` 订阅 `AgentRuntime` 的全量 `TraceEvent`，按事件性质自动定级（`hook_error` 和 `error` 记为 `error`，`steered`、`max_steps_reached` 和失败的 `tool_result` 记为 `warn`，工具调用、压缩、记忆整理和运行起止记为 `info`，单步细节记为 `debug`）。
3. **多槽隔离与落盘**：`MemoryLogSink` 保留最近 1000 条结构化日志供 TUI 实时订阅和条件查询。配置 `AGENT_LOG_FILE` 或 `--log-file` 后，`JsonlFileLogSink` 按行追加完整 JSON 到磁盘，单个槽抛错不影响主流程。

## 二、Ink TUI 终端页面与 Commander 入口

交互层引入成熟的 `ink`（React 终端渲染器）和 `commander`（CLI 参数与子命令解析器）。在 TTY 终端中默认启动全屏 TUI 页面，非 TTY 管道或指定 `--plain` 时自动回退为纯文本行交互模式。

### 页面结构与 5 个视图标签

按 `Tab`（或 `Shift+Tab`）切换视图，底部输入框始终可用：

| 标签 | 内容 | 常用操作 |
| --- | --- | --- |
| `1 对话` | 当前会话消息流与底部 4 行实时运行日志条 | 直接发送消息、运行中普通回车入队排队、`!指令` 或 `/steer` 强打断、`/abort` 取消 |
| `2 日志` | 结构化日志全量视图与分级计数（D/I/W/E） | `/logs all\|debug\|info\|warn\|error` 按级别筛选 |
| `3 会话` | 多窗口会话列表、排队与摘要状态，以及当前会话待办 | `/new`、`/switch <id>`、`/compact`、`/close`、`/delete <id>` |
| `4 记忆` | SQLite 长期记忆条目、`dirty` 状态与可检索历史会话列表 | `/memories active\|archived\|superseded\|all`、`/dream` |
| `5 压测` | 离线并发压测实时进度条与完整指标面板 | `/sim [会话数] [每会话轮数] [并发数]` |

### 常用启动命令

```bash
# 1. 启动 TUI 页面（连接真实 LLM，需在 .env 配置 OPENAI_API_KEY）
pnpm dev

# 2. 离线模拟模式启动 TUI（零 API Key，使用内置 SimulationLLMClient 体验完整链路）
pnpm dev:sim

# 3. 带持久化落盘（SQLite 记忆 + JSONL 会话 + JSONL 日志）启动离线 TUI
pnpm dev -- --sim --db ./data/memory.sqlite --sessions-dir ./data/sessions --log-file ./data/app.jsonl

# 4. 运行大规模批量离线压测
pnpm sim -- -s 12 -t 4 -c 4 -u 3 --log-file ./data/sim.jsonl

# 5. 运行长时工程浸泡压测（支持 sim 离线高速与 live 真实模型多小时长跑，详规见 stress-testing.md）
pnpm soak -- --mode sim --duration 30s --restarts 1 --work-dir ./data/soak-sim

# 6. 运行真实模型全链路集成测试与真实模型压测（读取环境变量 OPENAI_API_KEY 或 DEEPSEEK_API_KEY）
pnpm test:live
```

## 三、大规模离线模拟引擎

`src/simulation/` 提供零 API Key 的端到端压测工具，直接驱动真实的 `AgentRuntime`、工具注册表、SQLite 记忆库、JSONL 会话存储和日志系统：

1. **`SimulationLLMClient`**：按用户输入语义返回标准 OpenAI 格式的 `toolCalls` 和思考字段，支持天气串联待办、算术求值、长期记忆保存、历史记忆与会话文件检索、上下文压缩和记忆整理循环，并响应 `AbortSignal` 模拟真实强打断。
2. **`runSimulationSuite`**：按可配并发度同时运行多用户多会话对话，自动覆盖链式工具调用、CST-Pilot 强打断 Steering、上下文压缩和记忆整理循环，结束后校验 1-to-1 资源一致性并输出耗时、平均与 P95 延迟、吞吐速率和日志分级统计。
