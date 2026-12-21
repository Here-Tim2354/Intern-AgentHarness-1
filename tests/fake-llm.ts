import type { LLMChatRequest, LLMClient, RawLLMResponse } from '../src/types.js';

export type ScriptedTurn =
  | RawLLMResponse
  | Error
  | ((request: LLMChatRequest, callIndex: number) => RawLLMResponse | Promise<RawLLMResponse>);

export class ScriptedLLMClient implements LLMClient {
  public readonly requests: LLMChatRequest[] = [];
  private cursor = 0;

  constructor(private readonly turns: ScriptedTurn[]) {}

  async chat(request: LLMChatRequest): Promise<RawLLMResponse> {
    // 深拷贝当前消息快照，方便断言每一步实际发给模型的上下文
    this.requests.push({
      ...request,
      messages: request.messages.map((m) => ({ ...m })),
      tools: [...request.tools],
    });

    const turn = this.turns[this.cursor];
    this.cursor += 1;

    if (!turn) {
      throw new Error(`ScriptedLLMClient 已无剩余预设响应（第 ${this.cursor} 次调用）`);
    }
    if (turn instanceof Error) {
      throw turn;
    }
    if (typeof turn === 'function') {
      return turn(request, this.cursor - 1);
    }
    return turn;
  }
}
