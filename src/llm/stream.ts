import type { LLMStreamEvent } from '../types/index.js';

const HIDDEN_TAG_PAIRS: ReadonlyArray<{ open: string; close: string; routeReasoning: boolean }> = [
  { open: '<think>', close: '</think>', routeReasoning: true },
  { open: '<thought>', close: '</thought>', routeReasoning: true },
  { open: '<tool_call>', close: '</tool_call>', routeReasoning: false },
];

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 缓冲可能被拆分成两段的 UTF-16 代理对（例如 CJK 扩展 B-I 汉字或 Emoji），
 * 避免向终端或订阅者输出孤立半个码元。
 */
export class Utf16SurrogateBuffer {
  private pendingHigh = '';

  push(chunk: string): string {
    if (!chunk) return '';
    let combined = this.pendingHigh + chunk;
    this.pendingHigh = '';

    // 若开头仍是孤立低代理且前面无高代理，交由原字符串保留；仅缓冲末尾孤立高代理
    const lastIdx = combined.length - 1;
    if (lastIdx >= 0 && isHighSurrogate(combined.charCodeAt(lastIdx))) {
      this.pendingHigh = combined[lastIdx]!;
      combined = combined.slice(0, lastIdx);
    }
    return combined;
  }

  flush(): string {
    const tail = this.pendingHigh;
    this.pendingHigh = '';
    return tail;
  }
}

/**
 * 安全解码分片到达的 UTF-8 字节流（避免 CJK 三字节或四字节字符跨分片产生乱码）。
 */
export async function decodeUtf8Chunks(chunks: AsyncIterable<Uint8Array>): Promise<string[]> {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const parts: string[] = [];
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) parts.push(text);
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * 按完整 Unicode 码点切分字符串（不劈开 CJK 扩展区代理对）。
 */
export function splitIntoCodePointChunks(text: string, chunkSize = 2): string[] {
  const size = Math.max(1, Math.floor(chunkSize));
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  for (let i = 0; i < codePoints.length; i += size) {
    chunks.push(codePoints.slice(i, i + size).join(''));
  }
  return chunks;
}

function findPartialPrefixLength(buffer: string, candidates: readonly string[]): number {
  const lower = buffer.toLowerCase();
  let maxLen = 0;
  for (const tag of candidates) {
    const lowerTag = tag.toLowerCase();
    const limit = Math.min(lower.length, lowerTag.length - 1);
    for (let len = limit; len >= 1; len -= 1) {
      if (lower.endsWith(lowerTag.slice(0, len))) {
        if (len > maxLen) maxLen = len;
        break;
      }
    }
  }
  return maxLen;
}

/**
 * 流式可见文本过滤器：
 * - 缓冲跨分片拆开的 UTF-16 代理对（CJK 扩展 B-I 与 Emoji）
 * - 识别跨分片拆开的 <think>、<thought> 和 <tool_call> 标签
 * - 思考内容路由至 reasoning_delta，工具调用文本标签静音，仅将正文推送至 text_delta
 */
export function createVisibleTextStreamFilter(onEvent: (event: LLMStreamEvent) => void): {
  pushText(rawChunk: string): void;
  pushReasoning(rawChunk: string): void;
  flush(): void;
} {
  const textSurrogate = new Utf16SurrogateBuffer();
  const reasoningSurrogate = new Utf16SurrogateBuffer();
  let buffer = '';
  let activeHidden: (typeof HIDDEN_TAG_PAIRS)[number] | null = null;

  const openTags = HIDDEN_TAG_PAIRS.map((t) => t.open);

  const emitVisible = (text: string) => {
    if (text) onEvent({ type: 'text_delta', delta: text });
  };

  const emitReasoning = (text: string) => {
    if (text) onEvent({ type: 'reasoning_delta', delta: text });
  };

  const processBuffer = (flushAll: boolean) => {
    while (buffer.length > 0) {
      if (activeHidden) {
        const lowerBuf = buffer.toLowerCase();
        const closeIdx = lowerBuf.indexOf(activeHidden.close);
        if (closeIdx >= 0) {
          if (activeHidden.routeReasoning && closeIdx > 0) {
            emitReasoning(buffer.slice(0, closeIdx));
          }
          buffer = buffer.slice(closeIdx + activeHidden.close.length);
          activeHidden = null;
          continue;
        }

        if (flushAll) {
          if (activeHidden.routeReasoning) {
            emitReasoning(buffer);
          }
          buffer = '';
          activeHidden = null;
          return;
        }

        const keep = findPartialPrefixLength(buffer, [activeHidden.close]);
        const safeEnd = buffer.length - keep;
        if (safeEnd > 0) {
          if (activeHidden.routeReasoning) {
            emitReasoning(buffer.slice(0, safeEnd));
          }
          buffer = buffer.slice(safeEnd);
        }
        return;
      }

      const lowerBuf = buffer.toLowerCase();
      let earliestIdx = -1;
      let matchedPair: (typeof HIDDEN_TAG_PAIRS)[number] | null = null;
      for (const pair of HIDDEN_TAG_PAIRS) {
        const idx = lowerBuf.indexOf(pair.open);
        if (idx >= 0 && (earliestIdx === -1 || idx < earliestIdx)) {
          earliestIdx = idx;
          matchedPair = pair;
        }
      }

      if (matchedPair && earliestIdx >= 0) {
        if (earliestIdx > 0) {
          emitVisible(buffer.slice(0, earliestIdx));
        }
        buffer = buffer.slice(earliestIdx + matchedPair.open.length);
        activeHidden = matchedPair;
        continue;
      }

      if (flushAll) {
        emitVisible(buffer);
        buffer = '';
        return;
      }

      const keep = findPartialPrefixLength(buffer, openTags);
      const safeEnd = buffer.length - keep;
      if (safeEnd > 0) {
        const out = buffer.slice(0, safeEnd);
        // 双重保险：确保安全切点没有落在代理对中间
        const lastCode = out.charCodeAt(out.length - 1);
        const nextCode = safeEnd < buffer.length ? buffer.charCodeAt(safeEnd) : 0;
        if (isHighSurrogate(lastCode) && isLowSurrogate(nextCode)) {
          if (safeEnd > 1) {
            emitVisible(buffer.slice(0, safeEnd - 1));
            buffer = buffer.slice(safeEnd - 1);
          }
          return;
        }
        emitVisible(out);
        buffer = buffer.slice(safeEnd);
      }
      return;
    }
  };

  return {
    pushText(rawChunk: string) {
      const safe = textSurrogate.push(rawChunk);
      if (!safe) return;
      buffer += safe;
      processBuffer(false);
    },
    pushReasoning(rawChunk: string) {
      const safe = reasoningSurrogate.push(rawChunk);
      if (safe) emitReasoning(safe);
    },
    flush() {
      const textTail = textSurrogate.flush();
      if (textTail) buffer += textTail;
      processBuffer(true);

      const reasoningTail = reasoningSurrogate.flush();
      if (reasoningTail) emitReasoning(reasoningTail);
    },
  };
}
