export type ToolCallProtocol = 'native' | 'text_fallback';

export interface ToolCall {
  id: string;
  name: string;
  rawArguments: string;
  arguments: Record<string, unknown>;
  parseError?: string;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  content: string;
  error?: string;
  durationMs: number;
}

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
  /** Responses API 返回的原始 reasoning 项（含 encrypted_content），供多步工具调用原样回传 */
  reasoningItems?: unknown[];
  toolCalls?: ToolCall[];
  protocol?: ToolCallProtocol;
  steered?: boolean;
  aborted?: boolean;
}

export interface ToolMessage {
  role: 'tool';
  toolCallId: string;
  toolName: string;
  content: string;
  isError?: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;
