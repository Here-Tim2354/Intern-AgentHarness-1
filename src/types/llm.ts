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

export type LLMProtocolApi = 'responses' | 'chat_completions';

export interface RawLLMResponse {
  content: string | null;
  reasoning?: string | null;
  /** Responses API 返回的原始 reasoning 项，供多步工具链透传 */
  reasoningItems?: unknown[];
  toolCalls: RawLLMToolCall[];
  finishReason?: string | null;
  usage?: TokenUsage;
  model?: string;
  /** 本次实际命中的上游接口协议 */
  api?: LLMProtocolApi;
}

export type LLMStreamEvent =
  { type: 'text_delta'; delta: string } | { type: 'reasoning_delta'; delta: string };

export type AgentStreamEvent =
  | { type: 'start'; sessionId: string; step: number }
  | { type: 'text_delta'; sessionId: string; step: number; delta: string }
  | { type: 'reasoning_delta'; sessionId: string; step: number; delta: string }
  | {
      type: 'reset';
      sessionId: string;
      step: number;
      reason: 'tool_call' | 'steered' | 'aborted' | 'error';
    }
  | { type: 'end'; sessionId: string; step: number; status: 'completed' | 'tool_call' };

export type AgentStreamSink = (event: AgentStreamEvent) => void;

export interface LLMChatRequest {
  messages: Message[];
  tools: ToolDefinition[];
  temperature?: number;
  signal?: AbortSignal;
}

export interface LLMClient {
  chat(request: LLMChatRequest): Promise<RawLLMResponse>;
  /** 可选流式输出接口，返回聚合后的完整 RawLLMResponse */
  stream?(
    request: LLMChatRequest,
    onEvent: (event: LLMStreamEvent) => void,
  ): Promise<RawLLMResponse>;
}

export type ParsedModelOutput =
  | {
      kind: 'tool_call';
      protocol: ToolCallProtocol;
      thought?: string;
      reasoningItems?: unknown[];
      content?: string;
      toolCalls: ToolCall[];
    }
  | {
      kind: 'final_answer';
      thought?: string;
      reasoningItems?: unknown[];
      answer: string;
    };
