# 待办清单

## 待讨论议题

### 1. 工具与交互范围（阶段 2 收尾）
- **交互入口**：当前已提供多 Session 切换 CLI，是否需要额外补一层 HTTP 接口？
- **工具扩展**：当前内置 `todo`、`calculator`、`weather`（Open-Meteo 真实查询），是否再补 `search`（mock）和 `read_docs`（读取本地文档）？

### 2. 架构设计题选题（5 选 5，每模块选 1 题）

| 模块 | 候选 A | 候选 B | 待定选择 |
| --- | --- | --- | --- |
| 模块一 Context / Performance | 首轮长窗口/多模态首字延迟压到 2s | 200 轮长对话上下文压缩与流畅衔接 | 待定 |
| 模块二 Memory | 熟悉半个月后追问历史问题的召回策略 | Agent Memory 经典框架、趋势与头部实践 | 待定 |
| 模块三 Task | 长程任务防忘目标方案对比 | 每天早 9 点复盘昨日聊天的任务设计 | 待定 |
| 模块四 Tool / Session Runtime | 异步工具执行与完成通知设计 | Session `busy` 时新消息与异步结果并发处理 | 待定 |
| 模块五 Runtime 架构对比 | Claude Code 工具输出 vs OpenAI-compatible Function Calling | OpenHands 状态机优缺点与改进设计 | 待定 |

---

## 实施待办

### 阶段 1：TS 工程骨架与最小 ReAct 循环
- [x] 初始化 Git 仓库、TypeScript 工程、`.gitignore`（屏蔽 `.env` 与密钥文件）及 `.env.example`
- [x] 定义核心数据模型（`Message`、`ToolCall`、`ToolResult`、`ParsedModelOutput`、`TraceEvent`）
- [x] 接入官方 `openai` SDK（环境变量读取配置、超时与错误包装、可注入测试替身）
- [x] 实现工具注册机制与 JSON Schema 参数校验（`ToolRegistry`、`validateToolArguments`）
- [x] 实现 LLM 输出解析逻辑（优先原生 `tool_calls` + 思考字段，兜底 `<tool_call>` 与 ReAct 文本格式）
- [x] 实现无状态 ReAct 基本循环函数 `runAgentLoop`（输入 → 决策 → 工具调用 → 回注观察 → 继续或结束，预留 `transformContext` 钩子）
- [x] 加入最大轮次限制、工具错误自纠回传与异常回滚
- [x] 编写整体架构、ReAct 循环与工具设计文档（`docs/architecture.md`、`docs/react-loop.md`、`docs/tools.md`）

### 阶段 2：工具集完善与多 Session 隔离
- [x] 实现与 Session 严格 1-to-1 绑定的 `todo` 工具、`calculator` 以及接入 Open-Meteo 真实查询的 `weather` 工具（`WeatherProvider` 接口）
- [x] 实现 `SessionManager`（隔离多窗口对话历史与待办状态，支持并发互斥、关闭冻结和销毁回收，并提供一致性校验）
- [x] 升级 CLI 交互入口（支持 `/new`、`/sessions`、`/switch`、`/todos`、`/close`、`/delete`）
- [x] 编写会话与生命周期专题文档（`docs/session.md`）
- [ ] 按需补充 `search`（mock）与 `read_docs` 工具

### 阶段 3：Context 管理、Memory 与可观测性
- [ ] 明确进入 Context 的信息边界（用户输入、助手回答、工具结果截断与思考过程隔离策略）
- [ ] 实现 Context 过长时的基础压缩（超阈值触发摘要 + 保留近期原始轮次）
- [ ] 实现基础 Memory 召回与注入机制（明确召回时机与放置位置）
- [x] 实现基础工具调用 Trace 与执行日志（`TraceLogger`）
- [ ] 补充 Trace 落盘导出或格式化查看能力

### 阶段 4：测试用例
- [x] 搭建确定性 `ScriptedLLMClient`，零 API Key 跑通测试
- [x] 覆盖输出解析测试（原生 `tool_calls`、`reasoning_content`、`<think>`、文本兜底与坏 JSON）
- [x] 覆盖基本循环测试（包含直答与多轮链式工具，纯文本兜底与错误自纠，以及最大轮次截断、异常回滚和多轮追问）
- [x] 覆盖多 Session 隔离与生命周期端到端测试（同用户双窗口查天气记待办 / 写周报记待办，覆盖切换续聊与并发互斥，以及关闭冻结、删除回收和防越权校验）
- [ ] 覆盖纯对话追问与带工具追问的专项边界测试
- [ ] 覆盖 Context 超长压缩与 Memory 召回测试

### 阶段 5：文档、架构题与提交自检
- [ ] 讨论并定稿 5 道架构设计题文档
- [ ] 编写 `README.md`（运行方式、系统设计、Memory 召回时机与放置方式说明）
- [ ] 整理 AI Prompt 与问题解决记录文档
- [ ] 全仓扫描确认零 API Key 与密钥泄漏
- [ ] 验证全新环境一键安装与测试全通过，推送 GitHub 并核对提交内容
