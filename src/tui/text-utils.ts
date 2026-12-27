import type { Message } from '../types/index.js';

export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x323af)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch);
  }
  return width;
}

export function clip(text: string, maxCols: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (maxCols <= 1) return '';
  if (displayWidth(clean) <= maxCols) return clean;
  let width = 0;
  let result = '';
  for (const ch of clean) {
    const w = charDisplayWidth(ch);
    if (width + w > Math.max(1, maxCols - 1)) {
      return `${result}…`;
    }
    result += ch;
    width += w;
  }
  return result;
}

export function padEndCols(text: string, cols: number): string {
  const clipped = clip(text, cols);
  const gap = Math.max(0, cols - displayWidth(clipped));
  return `${clipped}${' '.repeat(gap)}`;
}

export function wrapText(text: string, maxCols: number): string[] {
  const limit = Math.max(8, maxCols);
  const lines: string[] = [];
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine) {
      lines.push('');
      continue;
    }
    let current = '';
    let width = 0;
    for (const ch of rawLine) {
      const w = charDisplayWidth(ch);
      if (width + w > limit && current.length > 0) {
        lines.push(current);
        current = ch;
        width = w;
      } else {
        current += ch;
        width += w;
      }
    }
    if (current.length > 0) {
      lines.push(current);
    }
  }
  return lines.length > 0 ? lines : [''];
}

export function prettyFormatPayload(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export type ChatBlock =
  | {
      kind: 'user';
      key: string;
      lines: string[];
    }
  | {
      kind: 'thought';
      key: string;
      preview: string;
      lines: string[];
    }
  | {
      kind: 'assistant';
      key: string;
      steered: boolean;
      rawContent: string;
      lines: string[];
    }
  | {
      kind: 'tool_group';
      key: string;
      toolName: string;
      rawArgs: string;
      argsPreview: string;
      status: 'ok' | 'error' | 'pending';
      fullResult: string;
      resultPreview: string;
    }
  | {
      kind: 'summary';
      key: string;
      rawContent: string;
      preview: string;
      lines: string[];
    };

export function buildChatBlocks(
  messages: readonly Message[],
  sessionId: string,
  contentWidth: number,
): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  const callArgsById = new Map<string, { name: string; rawArgs: string }>();
  const pairedCallIds = new Set<string>();
  const toolResultById = new Map<string, { content: string; isError: boolean }>();

  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      for (const call of msg.toolCalls) {
        callArgsById.set(call.id, { name: call.name, rawArgs: call.rawArguments });
      }
    } else if (msg.role === 'tool') {
      toolResultById.set(msg.toolCallId, { content: msg.content, isError: Boolean(msg.isError) });
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'system' && i === 0) {
      continue;
    }
    const key = `${sessionId}-b${i}`;

    if (msg.role === 'system') {
      const cleaned = msg.content.replace(/^\[历史对话摘要\]\s*/i, '').trim();
      blocks.push({
        kind: 'summary',
        key,
        rawContent: cleaned,
        preview: clip(cleaned, Math.max(20, contentWidth - 16)),
        lines: wrapText(cleaned, Math.max(20, contentWidth - 4)),
      });
      continue;
    }

    if (msg.role === 'user') {
      blocks.push({
        kind: 'user',
        key,
        lines: wrapText(msg.content, Math.max(20, contentWidth - 4)),
      });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.thought?.trim()) {
        const thoughtText = msg.thought.trim();
        blocks.push({
          kind: 'thought',
          key: `${key}-thought`,
          preview: clip(thoughtText, Math.max(16, contentWidth - 16)),
          lines: wrapText(thoughtText, Math.max(20, contentWidth - 6)),
        });
      }

      if (msg.toolCalls?.length) {
        for (const call of msg.toolCalls) {
          pairedCallIds.add(call.id);
          const result = toolResultById.get(call.id);
          const rawArgs = prettyFormatPayload(call.rawArguments || '{}');
          const fullResult = result ? prettyFormatPayload(result.content) : '执行中…';
          blocks.push({
            kind: 'tool_group',
            key: `${key}-${call.id}`,
            toolName: call.name,
            rawArgs,
            argsPreview: clip(
              call.rawArguments || '{}',
              Math.max(16, Math.floor(contentWidth * 0.35)),
            ),
            status: result ? (result.isError ? 'error' : 'ok') : 'pending',
            fullResult,
            resultPreview: result
              ? clip(result.content, Math.max(18, Math.floor(contentWidth * 0.45)))
              : '执行中…',
          });
        }
        if (msg.content?.trim()) {
          const text = msg.content.trim();
          blocks.push({
            kind: 'assistant',
            key: `${key}-text`,
            steered: Boolean(msg.steered),
            rawContent: text,
            lines: wrapText(text, Math.max(20, contentWidth - 4)),
          });
        }
        continue;
      }

      const text = msg.content ?? '';
      blocks.push({
        kind: 'assistant',
        key,
        steered: Boolean(msg.steered),
        rawContent: text,
        lines: wrapText(text, Math.max(20, contentWidth - 4)),
      });
      continue;
    }

    if (msg.role === 'tool' && !pairedCallIds.has(msg.toolCallId)) {
      const meta = callArgsById.get(msg.toolCallId);
      const rawArgs = prettyFormatPayload(meta?.rawArgs ?? '{}');
      const fullResult = prettyFormatPayload(msg.content);
      blocks.push({
        kind: 'tool_group',
        key,
        toolName: msg.toolName,
        rawArgs,
        argsPreview: clip(meta?.rawArgs ?? '{}', 24),
        status: msg.isError ? 'error' : 'ok',
        fullResult,
        resultPreview: clip(msg.content, Math.max(20, contentWidth - 28)),
      });
    }
  }

  return blocks;
}
