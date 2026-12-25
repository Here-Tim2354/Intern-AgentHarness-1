import type { TraceLogger } from '../trace/logger.js';
import type {
  AfterLLMResponseHookContext,
  AfterToolCallHookContext,
  AgentEndHookContext,
  AgentHook,
  AgentStartHookContext,
  BeforeLLMRequestHookContext,
  BeforeToolCallHookContext,
  BeforeToolCallHookResult,
  ContextInjection,
  Message,
  ParsedModelOutput,
  ToolResult,
  TurnEndHookContext,
  TurnEndHookResult,
  TurnStartHookContext,
} from '../types/index.js';

export function applyContextInjections(
  baseMessages: readonly Message[],
  injections: readonly ContextInjection[],
): Message[] {
  if (injections.length === 0) {
    return baseMessages.map((m) => ({ ...m }));
  }

  const messages: Message[] = baseMessages.map((m) => ({ ...m }));
  const systemStatic: string[] = [];
  const afterSystem: string[] = [];
  const beforeCurrentUser: string[] = [];
  const tailEphemeral: string[] = [];

  for (const inj of injections) {
    const text = inj.content.trim();
    if (!text) continue;
    switch (inj.placement) {
      case 'system_static':
        systemStatic.push(text);
        break;
      case 'after_system':
        afterSystem.push(text);
        break;
      case 'before_current_user':
        beforeCurrentUser.push(text);
        break;
      case 'tail_ephemeral':
        tailEphemeral.push(text);
        break;
    }
  }

  // 1. system_static：附加在固定 system 消息末尾
  if (systemStatic.length > 0) {
    const joined = systemStatic.join('\n\n');
    if (messages[0]?.role === 'system') {
      messages[0] = {
        role: 'system',
        content: `${messages[0].content}\n\n${joined}`,
      };
    } else {
      messages.unshift({ role: 'system', content: joined });
    }
  }

  // 2. after_system：紧跟在 system 消息之后的独立系统块（如压缩摘要）
  if (afterSystem.length > 0) {
    const insertIdx = messages[0]?.role === 'system' ? 1 : 0;
    messages.splice(
      insertIdx,
      0,
      ...afterSystem.map((content): Message => ({ role: 'system', content })),
    );
  }

  // 3. before_current_user：仅贴近当前最新一条 user 消息，不改动前文前缀缓存
  if (beforeCurrentUser.length > 0) {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const block = beforeCurrentUser.join('\n\n');
    if (lastUserIdx >= 0) {
      const target = messages[lastUserIdx]!;
      messages[lastUserIdx] = {
        role: 'user',
        content: `${block}\n\n${target.content}`,
      };
    } else {
      messages.push({ role: 'system', content: block });
    }
  }

  // 4. tail_ephemeral：临时附在请求尾部（如本步提醒）
  if (tailEphemeral.length > 0) {
    for (const content of tailEphemeral) {
      messages.push({ role: 'system', content });
    }
  }

  return messages;
}

export class HookRegistry {
  private readonly hooks: AgentHook[] = [];

  register(hook: AgentHook): this {
    const name = hook.name.trim();
    if (!name) {
      throw new Error('Hook 名称不能为空');
    }
    if (this.hooks.some((h) => h.name === name)) {
      throw new Error(`Hook "${name}" 已注册，禁止重复注册`);
    }
    this.hooks.push({ ...hook, name, priority: hook.priority ?? 100 });
    this.hooks.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    return this;
  }

  registerMany(hooks: readonly AgentHook[]): this {
    for (const hook of hooks) {
      this.register(hook);
    }
    return this;
  }

  unregister(name: string): boolean {
    const idx = this.hooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.hooks.splice(idx, 1);
    return true;
  }

  list(): AgentHook[] {
    return [...this.hooks];
  }
}

export class HookRunner {
  constructor(
    private readonly registry?: HookRegistry,
    private readonly logger?: TraceLogger,
    private readonly failFast = false,
  ) {}

  private getHooks(): AgentHook[] {
    return this.registry ? this.registry.list() : [];
  }

  private handleHookError(
    hookName: string,
    timing: string,
    sessionId: string,
    loopName: string,
    step: number,
    err: unknown,
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    this.logger?.record(
      sessionId,
      step,
      'hook_error',
      {
        hookName,
        timing,
        message,
      },
      undefined,
      loopName,
    );
    if (this.failFast) {
      throw err;
    }
  }

  async runAgentStart(ctx: AgentStartHookContext): Promise<void> {
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.agent_start;
      if (!fn) continue;
      try {
        await fn(ctx);
      } catch (err) {
        this.handleHookError(hook.name, 'agent_start', ctx.sessionId, ctx.loopName, ctx.step, err);
      }
    }
  }

  async runTurnStart(ctx: TurnStartHookContext): Promise<Message[]> {
    const appended: Message[] = [];
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.turn_start;
      if (!fn) continue;
      try {
        const res = await fn(ctx);
        if (res?.appendMessages?.length) {
          appended.push(...res.appendMessages);
        }
      } catch (err) {
        this.handleHookError(hook.name, 'turn_start', ctx.sessionId, ctx.loopName, ctx.step, err);
      }
    }
    return appended;
  }

  async runBeforeLLMRequestDetailed(ctx: BeforeLLMRequestHookContext): Promise<{
    requestMessages: Message[];
    committedWorkingMessages?: Message[];
  }> {
    let currentMessages: Message[] = ctx.messages.map((m) => ({ ...m }));
    let committedWorkingMessages: Message[] | undefined;
    const injections: ContextInjection[] = [];

    for (const hook of this.getHooks()) {
      const fn = hook.handlers.before_llm_request;
      if (!fn) continue;
      try {
        const res = await fn({
          ...ctx,
          messages: currentMessages,
        });
        if (res?.commitWorkingMessages) {
          committedWorkingMessages = res.commitWorkingMessages.map((m) => ({ ...m }));
          currentMessages = res.commitWorkingMessages.map((m) => ({ ...m }));
        } else if (res?.messages) {
          currentMessages = res.messages.map((m) => ({ ...m }));
        }
        if (res?.injections?.length) {
          injections.push(...res.injections);
        }
      } catch (err) {
        this.handleHookError(
          hook.name,
          'before_llm_request',
          ctx.sessionId,
          ctx.loopName,
          ctx.step,
          err,
        );
      }
    }

    return {
      requestMessages: applyContextInjections(currentMessages, injections),
      committedWorkingMessages,
    };
  }

  async runBeforeLLMRequest(ctx: BeforeLLMRequestHookContext): Promise<Message[]> {
    const detailed = await this.runBeforeLLMRequestDetailed(ctx);
    return detailed.requestMessages;
  }

  async runAfterLLMResponse(ctx: AfterLLMResponseHookContext): Promise<ParsedModelOutput> {
    let currentParsed = ctx.parsed;
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.after_llm_response;
      if (!fn) continue;
      try {
        const res = await fn({
          ...ctx,
          parsed: currentParsed,
        });
        if (res?.parsed) {
          currentParsed = res.parsed;
        }
      } catch (err) {
        this.handleHookError(
          hook.name,
          'after_llm_response',
          ctx.sessionId,
          ctx.loopName,
          ctx.step,
          err,
        );
      }
    }
    return currentParsed;
  }

  async runBeforeToolCall(ctx: BeforeToolCallHookContext): Promise<BeforeToolCallHookResult> {
    let currentCall = ctx.call;
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.before_tool_call;
      if (!fn) continue;
      try {
        const res = await fn({ ...ctx, call: currentCall });
        if (res?.block) {
          return {
            block: true,
            blockReason:
              res.blockReason ?? `工具 "${currentCall.name}" 被 Hook "${hook.name}" 拦截`,
          };
        }
        if (res?.arguments) {
          currentCall = {
            ...currentCall,
            arguments: res.arguments,
            rawArguments: JSON.stringify(res.arguments),
          };
        }
      } catch (err) {
        this.handleHookError(
          hook.name,
          'before_tool_call',
          ctx.sessionId,
          ctx.loopName,
          ctx.step,
          err,
        );
      }
    }
    return { arguments: currentCall.arguments };
  }

  async runAfterToolCall(ctx: AfterToolCallHookContext): Promise<ToolResult> {
    let currentResult = ctx.result;
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.after_tool_call;
      if (!fn) continue;
      try {
        const res = await fn({ ...ctx, result: currentResult });
        if (res?.result) {
          currentResult = res.result;
        }
      } catch (err) {
        this.handleHookError(
          hook.name,
          'after_tool_call',
          ctx.sessionId,
          ctx.loopName,
          ctx.step,
          err,
        );
      }
    }
    return currentResult;
  }

  async runTurnEnd(ctx: TurnEndHookContext): Promise<TurnEndHookResult> {
    let finalAction: TurnEndHookResult['action'];
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.turn_end;
      if (!fn) continue;
      try {
        const res = await fn(ctx);
        if (res?.action === 'end') {
          return { action: 'end' };
        }
        if (res?.action === 'continue') {
          finalAction = 'continue';
        }
      } catch (err) {
        this.handleHookError(hook.name, 'turn_end', ctx.sessionId, ctx.loopName, ctx.step, err);
      }
    }
    return { action: finalAction };
  }

  async runAgentEnd(ctx: AgentEndHookContext): Promise<void> {
    for (const hook of this.getHooks()) {
      const fn = hook.handlers.agent_end;
      if (!fn) continue;
      try {
        await fn(ctx);
      } catch (err) {
        this.handleHookError(hook.name, 'agent_end', ctx.sessionId, ctx.loopName, ctx.step, err);
      }
    }
  }
}
