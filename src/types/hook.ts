import type { ParsedModelOutput, RawLLMResponse } from './llm.js';
import type { AssistantMessage, Message, ToolCall, ToolResult } from './message.js';
import type { ToolDefinition } from './tool.js';

/** AgentLoop 对外暴露的明确生命周期时机 */
export type HookTiming =
  | 'agent_start'
  | 'turn_start'
  | 'before_llm_request'
  | 'after_llm_response'
  | 'before_tool_call'
  | 'after_tool_call'
  | 'turn_end'
  | 'agent_end';

/** 上下文或提示词片段的显式放置位置 */
export type ContextPlacement =
  | 'system_static'
  | 'after_system'
  | 'before_current_user'
  | 'tail_ephemeral';

export interface ContextInjection {
  id: string;
  timing: 'before_llm_request';
  placement: ContextPlacement;
  content: string;
}

export interface BaseHookContext {
  sessionId: string;
  userId: string;
  projectPath?: string;
  loopName: string;
  step: number;
  signal?: AbortSignal;
}

export interface AgentStartHookContext extends BaseHookContext {
  userInput: string;
  messages: readonly Message[];
}

export interface TurnStartHookContext extends BaseHookContext {
  messages: readonly Message[];
  pendingMessages: readonly Message[];
}

export interface TurnStartHookResult {
  appendMessages?: Message[];
}

export interface BeforeLLMRequestHookContext extends BaseHookContext {
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
}

export interface BeforeLLMRequestHookResult {
  messages?: Message[];
  injections?: ContextInjection[];
}

export interface AfterLLMResponseHookContext extends BaseHookContext {
  raw: RawLLMResponse;
  parsed: ParsedModelOutput;
}

export interface AfterLLMResponseHookResult {
  parsed?: ParsedModelOutput;
}

export interface BeforeToolCallHookContext extends BaseHookContext {
  call: ToolCall;
}

export interface BeforeToolCallHookResult {
  block?: boolean;
  blockReason?: string;
  arguments?: Record<string, unknown>;
}

export interface AfterToolCallHookContext extends BaseHookContext {
  call: ToolCall;
  result: ToolResult;
}

export interface AfterToolCallHookResult {
  result?: ToolResult;
}

export interface TurnEndHookContext extends BaseHookContext {
  assistantMessage: AssistantMessage;
  toolResults: readonly ToolResult[];
  messages: readonly Message[];
}

export interface TurnEndHookResult {
  action?: 'continue' | 'end';
}

export interface AgentEndHookContext extends BaseHookContext {
  status: 'completed' | 'max_steps_exceeded' | 'aborted' | 'error';
  messages: readonly Message[];
  newMessages: readonly Message[];
  error?: string;
}

export interface HookHandlers {
  agent_start?: (ctx: AgentStartHookContext) => void | Promise<void>;
  turn_start?: (ctx: TurnStartHookContext) => TurnStartHookResult | void | Promise<TurnStartHookResult | void>;
  before_llm_request?: (
    ctx: BeforeLLMRequestHookContext,
  ) => BeforeLLMRequestHookResult | void | Promise<BeforeLLMRequestHookResult | void>;
  after_llm_response?: (
    ctx: AfterLLMResponseHookContext,
  ) => AfterLLMResponseHookResult | void | Promise<AfterLLMResponseHookResult | void>;
  before_tool_call?: (
    ctx: BeforeToolCallHookContext,
  ) => BeforeToolCallHookResult | void | Promise<BeforeToolCallHookResult | void>;
  after_tool_call?: (
    ctx: AfterToolCallHookContext,
  ) => AfterToolCallHookResult | void | Promise<AfterToolCallHookResult | void>;
  turn_end?: (ctx: TurnEndHookContext) => TurnEndHookResult | void | Promise<TurnEndHookResult | void>;
  agent_end?: (ctx: AgentEndHookContext) => void | Promise<void>;
}

/** 独立纯代码 Hook 模块声明 */
export interface AgentHook {
  name: string;
  priority?: number;
  handlers: HookHandlers;
}
