import type {
  AgentHook,
  BeforeLLMRequestHookContext,
  ContextPlacement,
} from '../types/index.js';

export interface PromptInjectionHookOptions {
  name: string;
  placement: ContextPlacement;
  priority?: number;
  resolve: (ctx: BeforeLLMRequestHookContext) => string | null | undefined | Promise<string | null | undefined>;
}

/** 显式声明时机（before_llm_request）与放置位置的纯代码提示词/上下文注入 Hook */
export function createPromptInjectionHook(options: PromptInjectionHookOptions): AgentHook {
  return {
    name: options.name,
    priority: options.priority ?? 100,
    handlers: {
      before_llm_request: async (ctx) => {
        const content = await options.resolve(ctx);
        if (!content || !content.trim()) {
          return undefined;
        }
        return {
          injections: [
            {
              id: options.name,
              timing: 'before_llm_request',
              placement: options.placement,
              content: content.trim(),
            },
          ],
        };
      },
    },
  };
}

/** 纯代码工具输出截断 Hook：在 after_tool_call 限制单条输出长度，防止撑爆上下文 */
export function createToolOutputTruncationHook(maxChars = 4000): AgentHook {
  return {
    name: 'builtin:tool-output-truncation',
    priority: 50,
    handlers: {
      after_tool_call: ({ result }) => {
        if (result.content.length <= maxChars) {
          return undefined;
        }
        const omitted = result.content.length - maxChars;
        return {
          result: {
            ...result,
            content: `${result.content.slice(0, maxChars)}\n...[已截断，省略 ${omitted} 字符]`,
          },
        };
      },
    },
  };
}

/** 纯代码工具拦截 Hook：在 before_tool_call 按名称阻断指定工具 */
export function createToolBlockHook(options: {
  name?: string;
  blockedTools: readonly string[];
  reason?: string;
}): AgentHook {
  const blocked = new Set(options.blockedTools);
  return {
    name: options.name ?? 'builtin:tool-block',
    priority: 10,
    handlers: {
      before_tool_call: ({ call }) => {
        if (!blocked.has(call.name)) {
          return undefined;
        }
        return {
          block: true,
          blockReason: options.reason ?? `工具 "${call.name}" 已被策略 Hook 禁用`,
        };
      },
    },
  };
}
