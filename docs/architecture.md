# 整体架构设计

本文档说明 `Intern-AgentHarness-1` 的分层结构与模块职责，并列出拆分后的类型体系、专题文档索引和后续扩展位置。

## 一、全局架构全景

系统按七个职责清晰的模块组织，核心代码不依赖第三方 Agent 框架，所有跨模块类型统一放在 `src/types/`。

```mermaid
flowchart TB
    subgraph Entry["入口层"]
        CLI["src/cli.ts (多会话 CLI)"]
        TEST["tests/*.test.ts (离线确定性测试)"]
    end

    subgraph Session["会话与调度层"]
        SM["src/session/manager.ts (SessionManager)"]
        Q["src/session/queue.ts (SessionInputQueue 排队与抢占信号)"]
    end

    subgraph Loops["独立 AgentLoop 层 (src/loops/)"]
        CORE["src/loops/core-loop.ts (核心循环 runCoreLoop)"]
        COMP["src/loops/compaction.ts (独立压缩循环 runCompactionLoop)"]
    end

    subgraph Hooks["纯代码 Hook 系统 (src/hooks/)"]
        HR["src/hooks/runner.ts (HookRegistry / HookRunner)"]
        HB["src/hooks/builtin.ts & compaction-hook.ts"]
    end

    subgraph Model["模型协议与解析层"]
        CLIENT["src/llm/client.ts (OpenAIAdapter + AbortSignal)"]
        PARSER["src/llm/parser.ts (parseModelOutput)"]
    end

    subgraph Tools["工具层 (src/tools/)"]
        REG["registry.ts & validator.ts"]
        IMPL["todo.ts / calculator.ts / weather.ts"]
    end

    subgraph Obs["观测层"]
        TRACE["src/trace/logger.ts (按 loopName 隔离 Trace)"]
    end

    CLI --> SM
    TEST --> SM
    SM --> Q
    SM --> CORE
    SM --> COMP
    CORE --> Q
    CORE --> HR
    HR --> HB
    HB -. "超阈值调度" .-> COMP
    CORE --> CLIENT
    CORE --> PARSER
    CORE --> REG
    CORE --> TRACE
    COMP --> CLIENT
    COMP --> TRACE
    REG --> IMPL
```

## 二、模块职责与专题文档

| 层级 | 源码路径 | 核心职责 | 专题文档 |
| --- | --- | --- | --- |
| 类型契约 | `src/types/`（`message`、`tool`、`llm`、`trace`、`hook`、`loop`、`session`） | 按领域拆分全部跨模块数据结构与接口契约 | 本文档 |
| 会话与队列层 | `src/session/manager.ts`、`src/session/queue.ts` | 管理多窗口隔离与生命周期，并调度 `steer` 强打断和 `queue` 排队 | [session.md](session.md) |
| 核心循环 | `src/loops/core-loop.ts`、`src/loops/prompts.ts` | 执行无状态 ReAct 双层循环、暴露 8 个时机与强打断抢占 | [core-loop.md](core-loop.md) |
| 上下文压缩循环 | `src/loops/compaction.ts` | 独立生命周期的滚动摘要压缩，保护 Turn 边界并支持规则降级 | [compaction.md](compaction.md) |
| 纯代码 Hook 层 | `src/hooks/`（`runner.ts`、`builtin.ts`、`compaction-hook.ts`） | 按明确时机与放置位置执行确定性拦截和截断，同时处理注入与压缩触发 | [hooks.md](hooks.md) |
| 模型协议与解析层 | `src/llm/client.ts`、`src/llm/parser.ts` | 对接 OpenAI SDK 并透传 `AbortSignal`，统一提取思考与工具调用 | [core-loop.md](core-loop.md) |
| 工具层 | `src/tools/`（`registry.ts`、`validator.ts`、`todo.ts`、`calculator.ts`、`weather.ts`） | 负责工具注册与 Schema 校验，提供 `todo` 1-to-1 绑定、算术计算与真实天气接口 | [tools.md](tools.md) |
| 观测层 | `src/trace/logger.ts` | 按 `loopName` 区分核心循环与压缩循环的耗时、事件和异常日志 | [core-loop.md](core-loop.md) |

## 三、整体设计原则

1. **AgentLoop 与状态容器解耦**：所有独立 AgentLoop 统一放在 `src/loops/` 中作为无状态函数，只接收消息副本和依赖。会话数据以纯对象保存在 `SessionManager` 中。
2. **AgentLoop 与纯代码 Hook 解耦**：自主模型循环放在 `src/loops/`，确定性纯代码拦截、截断和上下文注入放在 `src/hooks/`，通过 8 个明确时机交互。
3. **运行期强打断与排队并存**：空闲直接运行，运行中支持 CST-Pilot 风格的强打断 Steering 与顺序衔接的 Follow-up 排队，两种路径都保持消息协议闭合。
4. **有状态资源按 `sessionId` 隔离**：每次执行将 `sessionId` 透传给工具、Hook 与 Trace，多窗口会话互不串扰。
5. **文档按职责分层**：整体架构只保留全局分层与边界，具体实现写在对应专题文档中。

## 四、代码阅读顺序

1. `src/types/index.ts` 与各子文件：通读消息、工具、Hook 时机、Loop 与会话类型定义。
2. [session.md](session.md) + `src/session/`：理清多会话隔离、状态流转与 Steering/Follow-up 队列。
3. [core-loop.md](core-loop.md) + `src/loops/core-loop.ts` + `src/llm/`：理清核心循环、双抢占点与输出解析。
4. [hooks.md](hooks.md) + `src/hooks/`：理清 8 个时机、4 种上下文放置位置与内置纯代码 Hook。
5. [compaction.md](compaction.md) + `src/loops/compaction.ts`：理清独立压缩循环与 Turn 边界切分。
6. [tools.md](tools.md) + `src/tools/`：理清工具注册、Schema 校验与三个独立内置工具。

## 五、后续阶段扩展位置

| 规划能力 | 接入位置 |
| --- | --- |
| 长期 Memory 召回与写入 | 新增 `src/memory/` 存储与检索，写入走 `memory` 工具，召回通过 `createPromptInjectionHook` 挂载在 `before_llm_request`（`placement: 'before_current_user'`） |
| 扩展 `search` / `read_docs` 工具 | 在 `src/tools/` 新增独立文件并通过 `ToolRegistry.register` 挂载，长输出自动由 `createToolOutputTruncationHook` 保护 |
