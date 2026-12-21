export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';

export interface JSONSchemaProperty {
  type: JSONSchemaType;
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: JSONSchemaProperty;
  properties?: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  minimum?: number;
  maximum?: number;
}

export interface JSONSchemaObject {
  type: 'object';
  properties: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
}

export interface ToolCall {
  id: string;
  name: string;
  rawArguments: string;
  arguments: Record<string, unknown>;
  parseError?: string;
}

export interface ToolExecutionContext {
  sessionId: string;
  step: number;
}

export type ToolExecutionOutput = string | Record<string, unknown>;

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
  execute(args: Record<string, unknown>, context: ToolExecutionContext): Promise<ToolExecutionOutput>;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  content: string;
  error?: string;
  durationMs: number;
}

export type ToolCallProtocol = 'native' | 'text_fallback';

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  thought?: string;
  toolCalls?: ToolCall[];
  protocol?: ToolCallProtocol;
}

export interface ToolMessage {
  role: 'tool';
  toolCallId: string;
  toolName: string;
  content: string;
  isError?: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface RawLLMToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface RawLLMResponse {
  content: string | null;
  reasoning?: string | null;
  toolCalls: RawLLMToolCall[];
  finishReason?: string | null;
  usage?: TokenUsage;
  model?: string;
}

export interface LLMChatRequest {
  messages: Message[];
  tools: ToolDefinition[];
  temperature?: number;
}

export interface LLMClient {
  chat(request: LLMChatRequest): Promise<RawLLMResponse>;
}

export type ParsedModelOutput =
  | {
      kind: 'tool_call';
      protocol: ToolCallProtocol;
      thought?: string;
      content?: string;
      toolCalls: ToolCall[];
    }
  | {
      kind: 'final_answer';
      thought?: string;
      answer: string;
    };

export type TraceEventType =
  | 'run_start'
  | 'llm_request'
  | 'llm_response'
  | 'tool_call'
  | 'tool_result'
  | 'max_steps_reached'
  | 'error'
  | 'run_complete';

export interface TraceEvent {
  timestamp: string;
  sessionId: string;
  step: number;
  type: TraceEventType;
  durationMs?: number;
  payload: Record<string, unknown>;
}

export type AgentRunStatus = 'completed' | 'max_steps_exceeded' | 'error';

export interface AgentRunResult {
  status: AgentRunStatus;
  answer: string;
  steps: number;
  sessionId: string;
  messages: Message[];
  newMessages: Message[];
  traces: TraceEvent[];
  error?: string;
}

export type SessionStatus = 'idle' | 'running' | 'closed';

export type TodoSessionState = 'active' | 'closed';

export interface SessionMetadata {
  id: string;
  userId: string;
  title: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface SessionSnapshot {
  metadata: SessionMetadata;
  messageCount: number;
  todoCount: number;
  pendingTodoCount: number;
}
