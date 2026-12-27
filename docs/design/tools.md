# 工具系统设计

本文档说明工具的接口契约、注册校验流程及新增规范。同时给出有状态工具 `todo` 的会话绑定，以及 `weather` 的真实天气查询接口设计。

源码位置：`src/types/tool.ts`、`src/tools/registry.ts`、`src/tools/validator.ts`、`src/tools/todo.ts`、`src/tools/calculator.ts`、`src/tools/weather.ts`、`src/tools/memory.ts`、`src/tools/pwsh.ts`、`src/tools/index.ts`

## 一、工具全生命周期流程

```mermaid
flowchart TD
    subgraph Init["启动期 · 注册与声明"]
        DEF["实现 Tool 对象 (name / description / parameters / execute)"]
        REG["ToolRegistry.register 校验名称与重名"]
        SCHEMA["getDefinitions 导出 JSON Schema 传给 OpenAI tools"]
        DEF --> REG --> SCHEMA
    end

    subgraph Runtime["运行期 · ToolRegistry.execute"]
        IN["收到解析后的 ToolCall 与 ctx(sessionId, userId, projectPath, step, signal)"]
        G1{"1. 存在 call.parseError ?"}
        G2{"2. 注册表存在该工具 ?"}
        G3{"3. validateToolArguments 通过 ?"}
        RUN["4. try/catch 执行 tool.execute(args, ctx)"]
        OK["序列化输出 → ToolResult(ok = true, durationMs)"]
        ERR["包装具体错因 → ToolResult(ok = false, error)"]

        IN --> G1
        G1 -- 是 --> ERR
        G1 -- 否 --> G2
        G2 -- 否 --> ERR
        G2 -- 是 --> G3
        G3 -- 失败 --> ERR
        G3 -- 通过 --> RUN
        RUN -- 成功 --> OK
        RUN -- 抛错 --> ERR
    end

    SCHEMA --> IN
    OK --> OBS["作为 Observation 写回对话历史，供模型下一轮决策"]
    ERR --> OBS
```

核心设计原则有三点：

1. **单一 Schema 真源**：同一份 `parameters` JSON Schema 同时用于向模型声明工具和在本地执行前校验参数。
2. **失败转为 Observation**：参数解析或校验失败，以及未知工具和执行抛错，都会包装为 `ok = false` 的 `ToolResult` 回传给模型自纠，不中断主循环。
3. **上下文显式透传**：每次执行由 `AgentRuntime` 与主循环固定注入 `{ sessionId, userId, projectPath, step, signal }`，保证会话级、用户级与项目级工具都能按受控身份隔离。

## 二、核心接口契约

源码位置：`src/types/tool.ts`、`src/types/message.ts`

```ts
export interface ToolExecutionContext {
  sessionId: string;
  userId: string;
  projectPath?: string;
  step: number;
  signal?: AbortSignal;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
  execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<string | Record<string, unknown>>;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  content: string;
  error?: string;
  durationMs: number;
}
```

`ToolDefinition` 保留 `name`、`description`、`parameters` 三个元数据字段，由 `src/llm/client.ts` 优先转换为 OpenAI Responses API 的 `FunctionTool`，并在自动降级时转换为 `ChatCompletionTool`。

## 三、注册、校验与执行机制

源码位置：`src/tools/registry.ts`、`src/tools/validator.ts`

```ts
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (!/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
      throw new Error('工具名称只能包含字母、数字、下划线或连字符');
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`工具 "${tool.name}" 已注册，禁止重复注册`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const startedAt = Date.now();

    if (call.parseError) return failResult(call, call.parseError, startedAt);

    const tool = this.tools.get(call.name);
    if (!tool) return failResult(call, `未知工具 "${call.name}"`, startedAt);

    const errors = validateToolArguments(call.arguments, tool.parameters);
    if (errors.length > 0) return failResult(call, `参数校验失败: ${errors.join('; ')}`, startedAt);

    try {
      const output = await tool.execute(call.arguments, context);
      return {
        toolCallId: call.id,
        toolName: tool.name,
        ok: true,
        content: typeof output === 'string' ? output : JSON.stringify(output),
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return failResult(call, `工具 "${tool.name}" 执行异常: ${msg}`, startedAt);
    }
  }
}
```

本地参数校验器（`validateToolArguments`）检查以下规则，并将全部失败字段合并反馈给模型：

1. 必填项缺失（`required`）。
2. 未声明多余字段（`additionalProperties: false`）。
3. 基础类型与嵌套结构（`string`、`number`、`integer`、`boolean`、`array`、`object`）。
4. 枚举取值范围（`enum`）与数值上下界（`minimum`、`maximum`）。

## 四、有状态工具设计：`todo` 的会话 1-to-1 绑定与生命周期

源码位置：`src/tools/todo.ts`、`src/runtime/agent-runtime.ts`

默认一个会话严格对应一个 `TodoStore` 分桶（`TodoBucket`）。`TodoStore` 支持可选 `filePath` 参数做 JSON 原子落盘（CLI 默认写入 `app/todos.json`），并通过 `createTodoSessionResource(store)` 适配为标准的 `SessionResourceLifecycle`，在会话建档与冻结、销毁和一致性核查等环节统一由 `AgentRuntime` 驱动（详见 [runtime.md](runtime.md)）。

```mermaid
stateDiagram-v2
    [*] --> active: todoStore.createForSession(sessionId)
    active --> closed: todoStore.closeForSession(sessionId)
    active --> [*]: todoStore.destroyForSession(sessionId)
    closed --> [*]: todoStore.destroyForSession(sessionId)
```

### `TodoStore` 状态与权限约束

| `TodoBucket` 状态 | 读取 (`list`) | 写入 (`add` / `complete` / `remove`) | 触发方式 |
| --- | --- | --- | --- |
| 未绑定 | 拒绝报错 | 拒绝报错 | 禁止隐式懒建桶 |
| `active` | 允许 | 允许 | `AgentRuntime.createSession()` 触发 `onSessionCreate` |
| `closed` | 允许（只读归档） | 拒绝报错 | `AgentRuntime.closeSession()` 触发 `onSessionClose` |
| 已销毁 | 拒绝报错 | 拒绝报错 | `AgentRuntime.deleteSession()` 触发 `onSessionDelete` |

### 校验与防越权规则

1. **禁止隐式建桶与重复建桶**：未调用 `createForSession(sessionId)` 的会话访问待办直接抛错。重复对同一 `sessionId` 建桶同样拦截。
2. **阻止模型参数跨会话越权**：`todo` 工具 Schema 不暴露 `sessionId` 且开启 `additionalProperties: false`，执行时仅读取受控的 `ToolExecutionContext.sessionId`。
3. **运行前检查与一致性校验**：`AgentRuntime` 每次运行前通过 `assertSessionReady` 核验对应分桶处于 `active`。`AgentRuntime.verifyConsistency()` 校验会话集合与 `TodoStore` 分桶集合是否严格 1-to-1 且状态一致（无缺桶、无孤儿数据）。

### `todo` 工具实现示例

```ts
export function createTodoTool(store: TodoStore): Tool {
  return {
    name: 'todo',
    description: '管理当前会话内的待办列表，支持 add / list / complete / delete。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'complete', 'delete'] },
        title: { type: 'string', description: '待办内容（add 必填）' },
        id: { type: 'integer', minimum: 1, description: '待办编号（complete/delete 必填）' },
        status: { type: 'string', enum: ['all', 'pending', 'done'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      if (args.action === 'add') {
        return { action: 'add', sessionId: context.sessionId, item: store.add(context.sessionId, String(args.title)) };
      }
      if (args.action === 'list') {
        return { action: 'list', sessionId: context.sessionId, items: store.list(context.sessionId) };
      }
      // complete 与 delete 同样通过 context.sessionId 访问受控分桶
    },
  };
}
```

## 五、外部接口型工具设计：`weather` 真实天气查询

源码位置：`src/tools/weather.ts`

天气工具通过独立的 `WeatherProvider` 接口与外部数据源解耦。生产默认接入免 Key 的公开气象接口 `OpenMeteoWeatherProvider`，离线单元测试可注入 `MockWeatherProvider`。

```mermaid
flowchart LR
    TOOL["weather Tool"] --> PROV["WeatherProvider.getCurrentWeather(city)"]
    PROV --> GEO["1. Open-Meteo Geocoding API (中英文城市转经纬度)"]
    GEO -- "未命中且含 市/区/县 后缀" --> GEO_FB["去掉后缀重试地理编码"]
    GEO -- "命中坐标" --> FC["2. Open-Meteo Forecast API (拉取实时温度/体感/湿度/风速/WMO码)"]
    GEO_FB -- "命中坐标" --> FC
    FC --> MAP["3. describeWmoCode 映射中文天气与出行建议"]
    MAP --> OUT["返回结构化 WeatherData"]
```

### `WeatherProvider` 接口定义

```ts
export interface WeatherData {
  city: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  condition: string;
  weatherCode?: number;
  temperatureC: number;
  apparentTemperatureC?: number;
  humidityPercent?: number;
  windSpeedKmh?: number;
  advice: string;
  observedAt?: string;
  source: string;
}

export interface WeatherProvider {
  getCurrentWeather(city: string): Promise<WeatherData>;
}
```

关键工程处理：

1. **免密钥真实查询**：默认采用 Open-Meteo 公开地理编码与实时预报接口，无需配置额外 API Key。
2. **中文后缀回退**：Open-Meteo 地理编码对无后缀城市名（如“广州”）命中率更高，首次查询为空且末尾含 `市/区/县` 时自动去后缀重试一次。
3. **超时与错误隔离**：通过 `AbortController` 限制单次请求超时（默认 10s），查无此城、超时或非 200 状态均转为清晰错误并由 `ToolRegistry` 封装为 Observation。
4. **可替换测试替身**：支持注入自定义 `fetchFn` 测试协议解析，或在端到端测试中注入 `MockWeatherProvider` 保持确定性。

## 六、内置工具总表

| 工具名 | 源码位置 | 状态作用域 | 参数概要 | 实现要点 |
| --- | --- | --- | --- | --- |
| `todo` | `src/tools/todo.ts` | 与 Session 严格 1-to-1 绑定 | `action`、`title`、`id`、`status` | 按会话显式建桶，关闭时冻结、删除时回收，单工具收敛四种操作 |
| `calculator` | `src/tools/calculator.ts` | 无状态 | `expression` | 手写递归下降算术解析器，支持四则与取余运算，兼容括号和负数，拦截除零与非法字符 |
| `weather` | `src/tools/weather.ts` | 无状态（外部 HTTP 接口） | `city` | 通过 `WeatherProvider` 接入 Open-Meteo 真实天气查询，支持超时与后缀回退 |
| `memory` | `src/tools/memory.ts` | 按 `(userId, projectPath)` 隔离，支持全局共享 | `action`、`id`、`targetSessionId`、`query`、`scope`、`kind`、`title`、`content` | 长期记忆渐进读写 + 历史会话 `.jsonl` 检索与分页阅读（详见 [memory.md](memory.md)） |
| `memory_dream` | `src/tools/memory.ts` | 锁定单一 `(userId, projectPath)` 作用域 | `action`、`id`、`targetSessionId`、`sourceIds`、`query`、`title`、`content` | 仅供 `runMemoryDreamLoop` 独立注册表使用，提供当前作用域完整记忆增删查改整理与历史会话只读查阅 |
| `pwsh` | `src/tools/pwsh.ts` | 优先使用会话 `projectPath` 或 `defaultCwd`（支持 `allowedRoot` 限制） | `command`、`cwd`、`timeoutMs` | 调用 PowerShell 7 执行命令并返回 UTF-8 `stdout` / `stderr` 与 `exitCode`。内置 `PWSH_SAFETY_PROMPT` 安全提示词和 `detectDestructivePwshCommand` 高风险命令拦截，支持超时与 `AbortSignal` 强杀进程树 |

## 七、新增工具步骤

1. 在 `src/tools/` 下编写工厂函数，返回符合 `Tool` 接口的对象并声明完整 `parameters` Schema。
2. 若工具需要保存会话级状态，通过外部 Store 注入并实现 `SessionResourceLifecycle` 注册到 `AgentRuntime`，在 `execute` 内按 `context.sessionId` 强校验读写。若工具保存跨会话用户级状态（如记忆），按 `context.userId` 隔离。
3. 若工具访问外部网络或服务，先抽离独立 Provider 接口（支持自定义超时与测试替身），再由工具工厂组装。
4. 在初始化阶段通过 `runtime.registerTool(tool)` 注册，主循环与 OpenAI 工具声明会自动生效。
