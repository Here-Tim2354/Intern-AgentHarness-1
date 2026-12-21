# 整体架构设计

本文档描述 `Intern-AgentHarness-1` 的全局分层、模块职责、公共数据契约、文档体系与后续演进挂钩点。

## 一、全局架构全景

系统按六层组织，核心内核不依赖第三方 Agent 框架，通过 `src/types.ts` 统一层间接口。

```mermaid
flowchart TB
    subgraph Entry["入口层"]
        CLI["src/cli.ts (CLI 交互入口)"]
        TEST["tests/*.test.ts (确定性测试入口)"]
    end

    subgraph Session["会话层"]
        SM["src/session/manager.ts (SessionManager 多窗口隔离与生命周期)"]
    end

    subgraph Runtime["核心运行层"]
        LOOP["src/core/react-loop.ts (ReActAgent)"]
        PROMPT["src/core/prompt.ts (系统提示词)"]
        CTX["ContextManager (阶段 3 上下文裁剪与压缩)"]
        MEM["MemoryStore (阶段 3 记忆召回与注入)"]
    end

    subgraph Model["模型协议与解析层"]
        CLIENT["src/llm/client.ts (OpenAIAdapter)"]
        PARSER["src/llm/parser.ts (parseModelOutput)"]
    end

    subgraph Tools["工具层"]
        REG["src/tools/registry.ts (ToolRegistry)"]
        VAL["src/tools/validator.ts (Schema 校验)"]
        BUILTIN["src/tools/builtin.ts (todo / calculator / weather)"]
    end

    subgraph Obs["观测层"]
        TRACE["src/trace/logger.ts (TraceLogger)"]
    end

    CLI --> SM
    CLI --> LOOP
    TEST --> LOOP
    SM --> LOOP
    PROMPT --> LOOP
    LOOP --> CTX
    LOOP --> MEM
    LOOP --> CLIENT
    LOOP --> PARSER
    LOOP --> REG
    LOOP --> TRACE
    REG --> VAL
    REG --> BUILTIN
```

## 二、模块职责与专题文档

| 层级 | 源码路径 | 核心职责 | 专题文档 |
| --- | --- | --- | --- |
| 公共契约 | `src/types.ts` | 定义消息、会话、工具、模型响应、解析结果、Trace 与运行结果接口 | 本文档 |
| 会话层 | `src/session/manager.ts` | 管理多窗口会话隔离、单会话并发互斥与 1-to-1 Todo 生命周期同步 | [session.md](session.md) |
| 核心循环层 | `src/core/react-loop.ts`、`src/core/prompt.ts` | 驱动「推理 → 行动 → 观察」循环、最大步数保护与异常回滚 | [react-loop.md](react-loop.md) |
| 模型协议与解析层 | `src/llm/client.ts`、`src/llm/parser.ts` | 对接 OpenAI SDK，统一提取思考过程、工具调用与最终答案 | [react-loop.md](react-loop.md) |
| 工具层 | `src/tools/registry.ts`、`src/tools/validator.ts`、`src/tools/builtin.ts` | 管理工具注册、JSON Schema 校验、异常封装与内置工具实现 | [tools.md](tools.md) |
| 观测层 | `src/trace/logger.ts` | 记录单次请求中 LLM 调用、工具执行耗时、错误与结束状态 | [react-loop.md](react-loop.md) |
| 入口与测试 | `src/cli.ts`、`tests/` | 提供本地命令行交互与零 API Key 确定性回放测试 | — |

## 三、核心数据契约

`src/types.ts` 固定了各层之间流转的数据结构，保证协议适配器、工具与测试替身均可独立替换。

| 类型 | 职责 |
| --- | --- |
| `Message` | 统一描述 `system`、`user`、`assistant`、`tool` 四类历史消息 |
| `LLMClient` | 抽象模型对话接口，生产环境由 `OpenAIAdapter` 实现，测试由 `ScriptedLLMClient` 替换 |
| `ParsedModelOutput` | 模型输出解析结果，明确分流为 `tool_call` 或 `final_answer` |
| `Tool` / `ToolDefinition` | 定义工具元信息、JSON Schema 与执行函数，元数据直接同步给模型 |
| `ToolCall` / `ToolResult` | 描述一次工具调用的解析态与执行态（含耗时与结构化错误） |
| `TraceEvent` / `AgentRunResult` | 描述单轮执行的完整事件轨迹与最终返回状态（`completed` / `max_steps_exceeded` / `error`） |

## 四、整体设计原则

1. **核心循环与模型 SDK 解耦**：主循环仅依赖 `LLMClient` 接口，切换模型服务商或注入离线测试替身无需改动主流程。
2. **有状态资源按 `sessionId` 隔离**：`ReActAgent` 与工具执行上下文均携带 `sessionId`，多窗口会话互不串扰。
3. **局部故障不破坏全局状态**：工具校验与执行异常降级为观察结果回传模型；模型调用失败触发本轮历史回滚，保持对话记录合法。
4. **文档按职责分层**：整体架构只保留全局分层与边界，具体实现细节下沉至对应专题文档。

## 五、代码阅读顺序

1. `src/types.ts`：通读全部核心类型定义。
2. [session.md](session.md) + `src/session/manager.ts`：理清多会话隔离、并发守卫与 Todo 1-to-1 生命周期绑定。
3. [react-loop.md](react-loop.md) + `src/core/react-loop.ts` + `src/llm/`：理清主循环、OpenAI 协议映射与输出解析。
4. [tools.md](tools.md) + `src/tools/`：理清工具注册、Schema 校验与内置工具。
5. `tests/session.test.ts` 与 `tests/react-loop.test.ts`：结合确定性测试用例验证正常与异常路径。

## 六、后续阶段演进位置

| 规划能力 | 阶段 | 接入位置 |
| --- | --- | --- |
| 扩展 `search` / `read_docs` 工具 | 阶段 2 | 在 `src/tools/` 新增实现并通过 `ToolRegistry.register` 挂载 |
| Context 裁剪与超长压缩 | 阶段 3 | 在 `ReActAgent.run` 每次调用 `llm.chat` 前接入 `ContextManager.prepare` |
| Memory 召回与注入 | 阶段 3 | 在 `ReActAgent.run` 接收 `userInput` 后决定召回时机与上下文放置位置 |
