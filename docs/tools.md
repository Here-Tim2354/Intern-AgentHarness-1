# 工具系统设计

本文档说明工具的接口契约、注册校验执行流程、内置工具实现以及新增工具的接入规范。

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
        IN["收到解析后的 ToolCall 与 ctx(sessionId, step)"]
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
2. **失败转为 Observation**：参数解析错误、未知工具、校验失败和运行异常都包装为 `ok = false` 的 `ToolResult` 回传给模型自纠，不中断主循环。
3. **上下文显式透传**：每次执行固定注入 `{ sessionId, step }`，保证有状态工具按会话隔离。

## 二、核心接口契约

源码位置：`src/types.ts`

```ts
export interface ToolExecutionContext {
  sessionId: string;
  step: number;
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

`ToolDefinition` 保留 `name`、`description`、`parameters` 三个元数据字段，由 `src/llm/client.ts` 转换为 OpenAI SDK 的 `ChatCompletionTool`。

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

## 四、内置工具清单

源码位置：`src/tools/builtin.ts`

| 工具名 | 状态作用域 | 参数概要 | 实现要点 |
| --- | --- | --- | --- |
| `todo` | 与 Session 严格 1-to-1 绑定 | `action` (`add`/`list`/`complete`/`delete`)、`title`、`id`、`status` | 状态由 `TodoStore` 按 `sessionId` 显式建桶、关闭冻结、销毁回收，禁止未注册会话隐式访问（详见 [session.md](session.md)） |
| `calculator` | 无状态 | `expression` | 手写递归下降算术解析器，支持四则、取余、括号与负数，拦截除零和非法字符 |
| `weather` | 无状态 | `city` | 内置常见城市模拟数据与默认兜底，支持离线联调 |

### 有状态工具实现示例（`todo`）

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
      // complete 与 delete 同样通过 context.sessionId 访问独立分桶
    },
  };
}
```

## 五、新增工具步骤

1. 在 `src/tools/` 下编写工厂函数，返回符合 `Tool` 接口的对象并声明完整 `parameters` Schema。
2. 若工具需要保存状态，通过外部 Store 注入并在 `execute` 内按 `context.sessionId` 隔离读写。
3. 在初始化阶段通过 `registry.register(tool)` 注册，主循环与 OpenAI 工具声明会自动生效。

## 六、后续增强项

1. **输出长度截断**：在 `ToolRegistry.execute` 统一限制单条输出最大字符数，防止 `read_docs` / `search` 返回大段正文撑爆上下文。
2. **单工具执行超时**：为 `Tool` 增加可选 `timeoutMs` 与 `AbortSignal`，避免单个慢工具长期阻塞循环。
3. **读写并发策略**：为只读工具增加标记，同轮出现多个只读调用时并发执行，写操作保持串行。
