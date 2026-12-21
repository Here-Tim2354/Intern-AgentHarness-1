import type {
  Tool,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
} from '../types/index.js';
import { validateToolArguments } from './validator.js';

function serializeOutput(output: string | Record<string, unknown>): string {
  return typeof output === 'string' ? output : JSON.stringify(output);
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    const name = tool.name.trim();
    if (!name) {
      throw new Error('工具名称不能为空');
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      throw new Error(`工具名称 "${name}" 只能包含字母、数字、下划线或连字符`);
    }
    if (this.tools.has(name)) {
      throw new Error(`工具 "${name}" 已注册，禁止重复注册`);
    }
    this.tools.set(name, { ...tool, name });
    return this;
  }

  registerMany(tools: readonly Tool[]): this {
    for (const tool of tools) {
      this.register(tool);
    }
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return Array.from(this.tools.values());
  }

  getDefinitions(): ToolDefinition[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const startedAt = Date.now();

    if (call.parseError) {
      return {
        toolCallId: call.id,
        toolName: call.name || 'unknown',
        ok: false,
        error: call.parseError,
        content: JSON.stringify({ error: call.parseError }),
        durationMs: Date.now() - startedAt,
      };
    }

    const tool = this.tools.get(call.name);
    if (!tool) {
      const available = this.list().map((t) => t.name);
      const error = `未知工具 "${call.name}"，可用工具: ${available.join(', ') || '无'}`;
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        error,
        content: JSON.stringify({ error }),
        durationMs: Date.now() - startedAt,
      };
    }

    const validationErrors = validateToolArguments(call.arguments, tool.parameters);
    if (validationErrors.length > 0) {
      const error = `参数校验失败: ${validationErrors.join('; ')}`;
      return {
        toolCallId: call.id,
        toolName: tool.name,
        ok: false,
        error,
        content: JSON.stringify({ error }),
        durationMs: Date.now() - startedAt,
      };
    }

    try {
      const rawOutput = await tool.execute(call.arguments, context);
      return {
        toolCallId: call.id,
        toolName: tool.name,
        ok: true,
        content: serializeOutput(rawOutput),
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const error = `工具 "${tool.name}" 执行异常: ${message}`;
      return {
        toolCallId: call.id,
        toolName: tool.name,
        ok: false,
        error,
        content: JSON.stringify({ error }),
        durationMs: Date.now() - startedAt,
      };
    }
  }
}
