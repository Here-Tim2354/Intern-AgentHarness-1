import type { MemoryEntry, MemorySummary } from '../types/index.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 中英文混合切词：
 * - 英文/数字按词元切分并转小写
 * - 中文连续片段按单字（长度<=2）与二元切分（bigram）展开，兼顾短词与复合词召回
 */
export function tokenizeText(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  const latinMatches = lower.match(/[a-z0-9][a-z0-9_-]*/g);
  if (latinMatches) {
    for (const word of latinMatches) {
      tokens.push(word);
    }
  }

  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run);
        continue;
      }
      if (run.length === 2) {
        tokens.push(run, run[0]!, run[1]!);
        continue;
      }
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

export function computeRecencyDecay(
  entry: Pick<MemoryEntry, 'kind' | 'lastAccessedAt'>,
  now: Date,
): number {
  const lastMs = Date.parse(entry.lastAccessedAt);
  if (Number.isNaN(lastMs)) {
    return 1;
  }
  const ageDays = Math.max(0, (now.getTime() - lastMs) / MS_PER_DAY);
  if (entry.kind === 'semantic') {
    // 语义记忆衰减平缓，半衰期 90 天，保底权重 0.55
    return 0.55 + 0.45 * Math.pow(0.5, ageDays / 90);
  }
  // 情景记忆随时间显著衰减，半衰期 14 天，保底权重 0.2
  return 0.2 + 0.8 * Math.pow(0.5, ageDays / 14);
}

/** 计算用于容量上限驱逐的综合保留分（重要度 × 访问活跃度 × 时间衰减） */
export function computeRetentionScore(entry: MemoryEntry, now: Date): number {
  const importanceWeight = Math.max(1, Math.min(5, entry.importance));
  const accessBoost = 1 + Math.log2(1 + Math.max(0, entry.accessCount));
  const recency = computeRecencyDecay(entry, now);
  return importanceWeight * accessBoost * recency;
}

interface IndexedDoc {
  entry: MemoryEntry;
  termFreq: Map<string, number>;
  length: number;
}

/**
 * 基于中英文切词的 BM25 + 重要度 + 时间衰减综合打分。
 * 标题与标签权重高于正文，未命中任何查询词元时返回 0。
 */
export function rankMemoryCandidates(
  query: string,
  candidates: readonly MemoryEntry[],
  now: Date,
): Array<{ entry: MemoryEntry; score: number }> {
  const queryTerms = Array.from(new Set(tokenizeText(query)));
  if (queryTerms.length === 0 || candidates.length === 0) {
    return [];
  }

  const docs: IndexedDoc[] = candidates.map((entry) => {
    const termFreq = new Map<string, number>();
    const addTokens = (tokens: string[], weight: number) => {
      for (const t of tokens) {
        termFreq.set(t, (termFreq.get(t) ?? 0) + weight);
      }
    };

    addTokens(tokenizeText(entry.title), 2);
    addTokens(tokenizeText(entry.tags.join(' ')), 2);
    addTokens(tokenizeText(entry.content), 1);

    let length = 0;
    for (const count of termFreq.values()) {
      length += count;
    }
    return { entry, termFreq, length: Math.max(1, length) };
  });

  const N = docs.length;
  const avgDocLen = docs.reduce((sum, d) => sum + d.length, 0) / N;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.termFreq.has(term)) {
        count += 1;
      }
    }
    df.set(term, count);
  }

  const k1 = 1.2;
  const b = 0.75;
  const scored: Array<{ entry: MemoryEntry; score: number }> = [];

  for (const doc of docs) {
    let bm25 = 0;
    let matchedTerms = 0;
    for (const term of queryTerms) {
      const tf = doc.termFreq.get(term) ?? 0;
      if (tf <= 0) {
        continue;
      }
      matchedTerms += 1;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = tf + k1 * (1 - b + b * (doc.length / avgDocLen));
      bm25 += idf * ((tf * (k1 + 1)) / denom);
    }

    if (matchedTerms === 0) {
      continue;
    }

    const coverage = matchedTerms / queryTerms.length;
    const textScore = bm25 * (0.6 + 0.4 * coverage);
    const importanceFactor = 0.8 + Math.max(1, Math.min(5, doc.entry.importance)) * 0.1;
    const recencyFactor = computeRecencyDecay(doc.entry, now);
    const accessFactor = 1 + Math.min(0.25, Math.log2(1 + doc.entry.accessCount) * 0.05);

    const score = Number((textScore * importanceFactor * recencyFactor * accessFactor).toFixed(4));
    scored.push({ entry: doc.entry, score });
  }

  scored.sort((a, bItem) => {
    if (bItem.score !== a.score) {
      return bItem.score - a.score;
    }
    return bItem.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  return scored;
}

export function toMemorySummary(entry: MemoryEntry, score?: number): MemorySummary {
  const cleanContent = entry.content.replace(/\s+/g, ' ').trim();
  const preview =
    cleanContent.length > 120 ? `${cleanContent.slice(0, 120)}...` : cleanContent;
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    preview,
    tags: [...entry.tags],
    importance: entry.importance,
    pinned: entry.pinned,
    status: entry.status,
    projectPath: entry.projectPath,
    updatedAt: entry.updatedAt,
    expiresAt: entry.expiresAt,
    accessCount: entry.accessCount,
    ...(score !== undefined ? { score } : {}),
  };
}
