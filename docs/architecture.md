# 整体架构设计

本文档说明 `Intern-AgentHarness-1` 的分层结构与模块职责，并列出拆分后的类型体系、专题文档索引和后续扩展位置。

## 一、全局架构全景

系统按清晰的职责分层组织，核心代码不依赖第三方 Agent 框架，所有跨模块类型统一放在 `src/types/`。

```mermaid
flowchart TB
    subgraph Entry["入口与可视化层"]
        CLI["src/cli.ts (Commander CLI: dev / sim / soak)"]
        TUI["src/tui/ (OpenTUI 4 标签实时终端页面)"]
        SIM["src/simulation/ (离线模拟与多小时浸泡压测)"]
        TEST["tests/ (90 条离线测试 + 5 条 OpenTUI 测试 + 14 条真模型测试)"]
    end

    subgraph Runtime["顶层宿主层 (src/runtime/)"]
        RT["agent-runtime.ts (AgentRuntime + 30 分钟整理调度)"]
        DEF["defaults.ts (createDefaultRuntime)"]
        APP["app-dir.ts (默认 app/ 配置与路径解析)"]
        HUB["trace-hub.ts (TraceHub 多订阅分发)"]
    end

    subgraph Session["纯会话状态层 (src/session/)"]
        SM["manager.ts (SessionManager 纯容器与状态机)"]
        Q["queue.ts (SessionInputQueue 排队与抢占信号)"]
        TS["transcript-store.ts (JSONL 落盘与检索恢复)"]
    end

    subgraph Loops["独立 AgentLoop 层 (src/loops/)"]
        CORE["core-loop.ts (核心循环 runCoreLoop)"]
        COMP["compaction.ts (独立压缩循环 runCompactionLoop)"]
        DREAM["memory-dream.ts (独立记忆整理循环 runMemoryDreamLoop)"]
    end

    subgraph Hooks["纯代码 Hook 系统 (src/hooks/)"]
        HR["runner.ts (HookRegistry / HookRunner)"]
        HB["builtin.ts / compaction-hook.ts / memory-hook.ts"]
    end

    subgraph Model["模型协议与解析层 (src/llm/)"]
        CLIENT["client.ts (OpenAIAdapter: Responses API 优先)"]
        STREAM["stream.ts (CJK 安全流式解码与标签过滤)"]
        PARSER["parser.ts (parseModelOutput)"]
    end

    subgraph Tools["工具与记忆存储层 (src/tools/ & src/memory/)"]
        REG["registry.ts & validator.ts"]
        IMPL["todo.ts / calculator.ts / weather.ts / memory.ts / pwsh.ts"]
        MEM["src/memory/sqlite-store.ts (node:sqlite)"]
    end

    CLI --> TUI
    CLI --> SIM
    CLI --> APP
    TUI --> DEF
    SIM --> DEF
    DEF --> APP
    DEF --> RT
    TEST --> RT
    RT --> SM
    RT --> HUB
    RT --> CORE
    RT --> COMP
    RT --> DREAM
    RT --> REG
    RT --> HR
    SM --> Q
    SM --> TS
    CORE --> Q
    CORE --> HR
    HR --> HB
    HB -. "超阈值调度" .-> COMP
    CLIENT --> STREAM
    CORE --> CLIENT
    CORE --> PARSER
    CORE --> REG
    CORE --> HUB
    COMP --> CLIENT
    COMP --> HUB
    DREAM --> CLIENT
    DREAM --> MEM
    DREAM --> HUB
    REG --> IMPL
    IMPL --> MEM
```

## 二、模块职责与专题文档

| 层级 | 源码路径 | 核心职责 | 专题文档 |
| --- | --- | --- | --- |
| 类型契约 | `src/types/`（10 个领域子模块） | 按领域拆分消息与工具、Hook 与 Loop，外加会话和 Runtime、记忆和日志接口契约 | 本文档 |
| 顶层宿主层 | `src/runtime/`（`agent-runtime.ts`、`trace-hub.ts`、`defaults.ts`、`app-dir.ts`） | 装配全局依赖、管理默认 `app/` 配置与落盘路径、联动会话资源，同时负责多订阅 Trace 分发以及三类 AgentLoop 调度 | [design/runtime.md](design/runtime.md) |
| 纯会话状态层 | `src/session/`（`manager.ts`、`queue.ts`、`id.ts`、`transcript-store.ts`） | 管理多窗口纯数据与 `projectPath` 作用域，驱动状态机流转、JSONL 落盘检索与 Steering / Follow-up 队列 | [design/session.md](design/session.md) |
| 核心循环 | `src/loops/core-loop.ts`、`src/loops/prompts.ts` | 执行无状态 ReAct 双层循环、暴露 8 个时机与强打断抢占 | [design/core-loop.md](design/core-loop.md) |
| 上下文压缩循环 | `src/loops/compaction.ts` | 独立生命周期的滚动摘要压缩，保护 Turn 边界并支持规则降级 | [design/compaction.md](design/compaction.md) |
| 记忆系统与整理循环 | `src/memory/`、`src/tools/memory.ts`、`src/loops/memory-dream.ts` | 基于 `node:sqlite` 的跨会话记忆与两层遗忘机制，提供工具渐进召回，以及定时和 `/dream` 独立整理循环 | [design/memory.md](design/memory.md) |
| 纯代码 Hook 层 | `src/hooks/`（`runner.ts`、`builtin.ts`、`compaction-hook.ts`、`memory-hook.ts`） | 按明确时机与放置位置执行确定性拦截和截断，同时处理压缩触发与默认简要记忆注入 | [design/hooks.md](design/hooks.md) |
| 模型协议与解析层 | `src/llm/client.ts`、`src/llm/stream.ts`、`src/llm/parser.ts` | 优先使用 OpenAI Responses API 并在不支持时自动降级 Chat Completions，处理 CJK 安全双协议流式输出，透传 `AbortSignal` 并统一提取思考与工具调用 | [design/core-loop.md](design/core-loop.md) |
| 工具层 | `src/tools/`（`registry.ts`、`validator.ts`、`todo.ts`、`calculator.ts`、`weather.ts`、`memory.ts`、`pwsh.ts`） | 负责工具注册与 Schema 校验，提供 `todo` 资源适配（支持 JSON 落盘）与算术计算，同时接入真实天气接口、记忆工具与带安全拦截的 `pwsh` | [design/tools.md](design/tools.md) |
| 观测与日志层 | `src/trace/`、`src/runtime/trace-hub.ts`、`src/logging/` | 按 `loopName` 区分各循环 Trace，并通过 `StructuredLogger` 分级写入内存缓冲与 JSONL 文件 | [usage/cli-and-logging.md](usage/cli-and-logging.md) |
| 终端界面与压测层 | `src/tui/`、`src/simulation/`、`src/cli.ts` | 提供基于 OpenTUI（Bun）与 Commander 的 4 标签实时 TUI 页面（原生 Markdown 表格、详情展开与键盘切换）、零 API Key 并发压测，以及面向多小时运行的混沌浸泡压测引擎 | [usage/cli-and-logging.md](usage/cli-and-logging.md)、[usage/testing.md](usage/testing.md) |

## 三、整体设计原则

1. **顶层宿主与会话容器解耦**：`AgentRuntime` 负责装配依赖、调度循环和联动资源。`SessionManager` 只管会话纯数据与状态机，不感知 `LLMClient`、工具和 Hook。
2. **AgentLoop 与状态容器解耦**：三类独立 AgentLoop（核心对话、上下文压缩和记忆整理）统一放在 `src/loops/` 中作为无状态函数，只接收副本与显式依赖。
3. **AgentLoop 与纯代码 Hook 解耦**：自主模型循环放在 `src/loops/`，确定性纯代码拦截、截断和上下文注入放在 `src/hooks/`，通过 8 个明确时机交互。
4. **运行期强打断与排队并存**：空闲直接运行，运行中支持 CST-Pilot 风格的强打断 Steering 与顺序衔接的 Follow-up 排队，两种路径都保持消息协议闭合。
5. **受控身份按三级作用域隔离**：Runtime 每次调度统一注入 `sessionId`、`userId` 与预留的 `projectPath`。会话资源按 `sessionId` 严格 1-to-1 隔离，跨会话记忆按 `(userId, projectPath)` 隔离并支持全局共享。
6. **文档按职责分层**：本文件描述全局分层与边界，`design/` 对应各源码模块，`usage/` 记录运行和验证方式，`records/` 保存设计题解答和开发过程记录。后续待办集中在根目录 [TODO.md](../TODO.md)。

## 四、代码阅读顺序

1. `src/types/index.ts` 与各子文件：通读消息与工具、Hook 时机与 Loop，以及会话、Runtime 和记忆接口定义。
2. [design/runtime.md](design/runtime.md) + `src/runtime/`：理清顶层宿主装配和资源生命周期联动，以及身份注入与多订阅 Trace 分发。
3. [design/session.md](design/session.md) + `src/session/`：理清纯会话容器、状态机流转与 Steering/Follow-up 队列。
4. [design/core-loop.md](design/core-loop.md) + `src/loops/core-loop.ts` + `src/llm/`：理清核心循环、双抢占点与输出解析。
5. [design/hooks.md](design/hooks.md) + `src/hooks/`：理清 8 个时机、4 种上下文放置位置与内置纯代码 Hook。
6. [design/compaction.md](design/compaction.md) + `src/loops/compaction.ts`：理清独立压缩循环与 Turn 边界切分。
7. [design/memory.md](design/memory.md) + `src/memory/` + `src/loops/memory-dream.ts`：理清 SQLite 存储、遗忘规则与记忆整理循环。
8. [design/tools.md](design/tools.md) + `src/tools/`：理清工具注册、Schema 校验与内置工具。
9. [usage/cli-and-logging.md](usage/cli-and-logging.md) + `src/logging/` + `src/tui/` + `src/simulation/`：理清结构化日志、OpenTUI 页面与离线并发模拟压测引擎。
10. [usage/testing.md](usage/testing.md) + `src/simulation/{invariants,chaos,soak}.ts`：理清离线测试、真实模型测试与多小时浸泡压测体系。
