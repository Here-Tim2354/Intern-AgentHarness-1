import type { Message, ToolCall, ToolCallProtocol } from './message.js';
import type { ToolDefinition } from './tool.js';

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
  signal?: AbortSignal;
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
