import type { ParsedModelOutput, RawLLMResponse, ToolCall } from '../types/index.js';

interface ParsedArgsResult {
  arguments: Record<string, unknown>;
  parseError?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseToolArguments(raw: string): ParsedArgsResult {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { arguments: {} };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      return {
        arguments: {},
        parseError: '工具参数必须是 JSON 对象',
      };
    }
    return { arguments: parsed };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      arguments: {},
      parseError: `工具参数 JSON 解析失败: ${message}`,
    };
  }
}

function extractTagThoughts(content: string): { thoughts: string[]; cleaned: string } {
  const thoughts: string[] = [];
  const cleaned = content.replace(
    /<(think|thought)>([\s\S]*?)<\/\1>/gi,
    (_match, _tag, inner: string) => {
      const text = inner.trim();
      if (text) {
        thoughts.push(text);
      }
      return '';
    },
  );
  return { thoughts, cleaned: cleaned.trim() };
}

function extractXmlToolCalls(content: string): { toolCalls: ToolCall[]; remaining: string } {
  const toolCalls: ToolCall[] = [];
  let index = 0;

  const remaining = content.replace(
    /<tool_call>([\s\S]*?)<\/tool_call>/gi,
    (_match, inner: string) => {
      index += 1;
      const rawBlock = inner.trim();
      const id = `text_call_${index}`;

      try {
        const parsed: unknown = JSON.parse(rawBlock);
        if (!isPlainObject(parsed)) {
          toolCalls.push({
            id,
            name: '',
            rawArguments: rawBlock,
            arguments: {},
            parseError: '<tool_call> 内容必须是 JSON 对象',
          });
          return '';
        }

        const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
        const rawArgsValue = parsed.arguments ?? parsed.input ?? {};
        let rawArguments = '{}';
        let argsResult: ParsedArgsResult;

        if (typeof rawArgsValue === 'string') {
          rawArguments = rawArgsValue;
          argsResult = parseToolArguments(rawArgsValue);
        } else if (isPlainObject(rawArgsValue)) {
          rawArguments = JSON.stringify(rawArgsValue);
          argsResult = { arguments: rawArgsValue };
        } else {
          rawArguments = JSON.stringify(rawArgsValue);
          argsResult = { arguments: {}, parseError: 'arguments 必须是 JSON 对象' };
        }

        toolCalls.push({
          id,
          name,
          rawArguments,
          arguments: argsResult.arguments,
          parseError: name ? argsResult.parseError : '缺少工具名称 name',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toolCalls.push({
          id,
          name: '',
          rawArguments: rawBlock,
          arguments: {},
          parseError: `<tool_call> JSON 解析失败: ${message}`,
        });
      }

      return '';
    },
  );

  return { toolCalls, remaining: remaining.trim() };
}

function unwrapCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1]?.trim() ?? trimmed;
}

function extractReActAction(content: string): { thought?: string; toolCall?: ToolCall } {
  const actionMatch = content.match(/(?:^|\n)Action\s*:\s*([^\n\r]+)/i);
  if (!actionMatch) {
    return {};
  }

  const toolName = actionMatch[1]?.trim() ?? '';
  const actionIndex = actionMatch.index ?? 0;
  const beforeAction = content.slice(0, actionIndex);
  const afterAction = content.slice(actionIndex + actionMatch[0].length);

  let thought: string | undefined;
  const thoughtMatch = beforeAction.match(/(?:^|\n)Thought\s*:\s*([\s\S]*)$/i);
  if (thoughtMatch?.[1]?.trim()) {
    thought = thoughtMatch[1].trim();
  }

  const inputMatch = afterAction.match(/(?:^|\n)Action\s*Input\s*:\s*([\s\S]*)$/i);
  const rawInput = inputMatch?.[1] ? unwrapCodeFence(inputMatch[1]) : '{}';
  const parsedArgs = parseToolArguments(rawInput);

  return {
    thought,
    toolCall: {
      id: 'text_call_1',
      name: toolName,
      rawArguments: rawInput,
      arguments: parsedArgs.arguments,
      parseError: toolName ? parsedArgs.parseError : 'Action 缺少工具名称',
    },
  };
}

function extractReActFinalAnswer(content: string): { thought?: string; answer: string } {
  const finalMatch = content.match(/(?:^|\n)Final\s*Answer\s*:\s*([\s\S]*)$/i);
  if (!finalMatch) {
    return { answer: content.trim() };
  }

  const finalIndex = finalMatch.index ?? 0;
  const beforeFinal = content.slice(0, finalIndex);
  const answer = (finalMatch[1] ?? '').trim();

  const thoughtMatch = beforeFinal.match(/(?:^|\n)Thought\s*:\s*([\s\S]*)$/i);
  const thought = thoughtMatch?.[1]?.trim() || undefined;

  return { thought, answer };
}

export function parseModelOutput(raw: RawLLMResponse): ParsedModelOutput {
  const thoughtParts: string[] = [];

  if (raw.reasoning?.trim()) {
    thoughtParts.push(raw.reasoning.trim());
  }

  const rawContent = raw.content ?? '';
  const { thoughts: tagThoughts, cleaned } = extractTagThoughts(rawContent);
  thoughtParts.push(...tagThoughts);

  // 1. 优先解析 OpenAI 原生结构化 tool_calls
  if (raw.toolCalls.length > 0) {
    const toolCalls: ToolCall[] = raw.toolCalls.map((call, idx) => {
      const parsed = parseToolArguments(call.arguments);
      return {
        id: call.id || `native_call_${idx + 1}`,
        name: call.name.trim(),
        rawArguments: call.arguments,
        arguments: parsed.arguments,
        parseError: parsed.parseError,
      };
    });

    const thought = thoughtParts.length > 0 ? thoughtParts.join('\n') : undefined;
    return {
      kind: 'tool_call',
      protocol: 'native',
      thought,
      reasoningItems: raw.reasoningItems,
      content: cleaned || undefined,
      toolCalls,
    };
  }

  // 2. 兜底解析文本中的 <tool_call> 标签
  const xmlParsed = extractXmlToolCalls(cleaned);
  if (xmlParsed.toolCalls.length > 0) {
    const thought = thoughtParts.length > 0 ? thoughtParts.join('\n') : undefined;
    return {
      kind: 'tool_call',
      protocol: 'text_fallback',
      thought,
      content: cleaned,
      toolCalls: xmlParsed.toolCalls,
    };
  }

  // 3. 兜底解析经典 ReAct 文本格式（Thought / Action / Action Input）
  const reactAction = extractReActAction(cleaned);
  if (reactAction.toolCall) {
    if (reactAction.thought) {
      thoughtParts.push(reactAction.thought);
    }
    const thought = thoughtParts.length > 0 ? thoughtParts.join('\n') : undefined;
    return {
      kind: 'tool_call',
      protocol: 'text_fallback',
      thought,
      content: cleaned,
      toolCalls: [reactAction.toolCall],
    };
  }

  // 4. 最终答案（兼容 Final Answer: 前缀）
  const reactFinal = extractReActFinalAnswer(cleaned);
  if (reactFinal.thought) {
    thoughtParts.push(reactFinal.thought);
  }
  const thought = thoughtParts.length > 0 ? thoughtParts.join('\n') : undefined;

  return {
    kind: 'final_answer',
    thought,
    reasoningItems: raw.reasoningItems,
    answer: reactFinal.answer,
  };
}
