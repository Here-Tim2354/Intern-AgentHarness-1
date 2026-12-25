import { existsSync, readdirSync } from 'node:fs';
import type { AgentRuntime } from '../runtime/agent-runtime.js';
import type { Message } from '../types/index.js';

export interface RuntimeHealthReport {
  ok: boolean;
  checkedSessions: number;
  issues: string[];
}

/**
 * 严格核查单个会话消息数组是否满足协议不变量：
 * 1. 首条为静态 system 消息
 * 2. 原生 assistant(toolCalls) 后紧跟严格 1-to-1 配对的 role='tool' 消息（零缺漏、零重复）
 * 3. 不存在孤立 role='tool' 消息
 * 4. 持久化历史中未泄漏临时注入块（如 [简要长期记忆]）
 */
export function verifyMessageProtocol(sessionId: string, messages: readonly Message[]): string[] {
  const issues: string[] = [];
  if (messages.length === 0) {
    issues.push(`会话 "${sessionId}" 消息数组为空，缺少基础 system 消息`);
    return issues;
  }

  if (messages[0]?.role !== 'system') {
    issues.push(`会话 "${sessionId}" 首条消息角色为 "${messages[0]?.role}"，预期为 "system"`);
  }

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;

    if (msg.content?.includes('[简要长期记忆]')) {
      issues.push(`会话 "${sessionId}" 第 ${i} 条持久化消息泄漏了临时记忆注入块`);
    }

    if (msg.role === 'tool') {
      issues.push(
        `会话 "${sessionId}" 第 ${i} 条存在孤立 tool 消息（toolCallId=${msg.toolCallId}）`,
      );
      i += 1;
      continue;
    }

    if (msg.role === 'assistant' && msg.protocol !== 'text_fallback' && msg.toolCalls?.length) {
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const seenIds = new Set<string>();
      let j = i + 1;

      while (j < messages.length && seenIds.size < expectedIds.size) {
        const next = messages[j]!;
        if (next.role !== 'tool') {
          break;
        }
        if (!expectedIds.has(next.toolCallId)) {
          issues.push(
            `会话 "${sessionId}" 第 ${j} 条 tool 消息 ID "${next.toolCallId}" 不在对应 assistant toolCalls 中`,
          );
        } else if (seenIds.has(next.toolCallId)) {
          issues.push(`会话 "${sessionId}" 第 ${j} 条存在重复 toolCallId "${next.toolCallId}"`);
        } else {
          seenIds.add(next.toolCallId);
        }
        j += 1;
      }

      if (seenIds.size !== expectedIds.size) {
        const missing = [...expectedIds].filter((id) => !seenIds.has(id));
        issues.push(
          `会话 "${sessionId}" 第 ${i} 条 assistant toolCalls 未闭合，缺少 tool 结果：${missing.join(', ')}`,
        );
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return issues;
}

/**
 * 全量核查 Runtime 健壮性与生命周期一致性：
 * - TodoStore 1-to-1 绑定一致性
 * - 每个会话的消息协议完整性
 * - 可选检查所有会话已归位（无卡死 running）
 * - 可选核查落盘 JSONL 文件与活跃会话 1-to-1 对应（无孤儿文件）
 */
export function verifyRuntimeHealth(
  runtime: AgentRuntime,
  options?: { sessionsDir?: string; expectNoRunning?: boolean },
): RuntimeHealthReport {
  const issues: string[] = [];

  const consistency = runtime.verifyConsistency();
  if (!consistency.ok) {
    issues.push(...consistency.issues);
  }

  const sessions = runtime.listSessions();
  const liveIds = new Set<string>();

  for (const snap of sessions) {
    liveIds.add(snap.metadata.id);
    if (options?.expectNoRunning && snap.metadata.status === 'running') {
      issues.push(`会话 "${snap.metadata.id}" 在排空后仍滞留于 running 状态`);
    }
    const messages = runtime.getMessages(snap.metadata.id);
    issues.push(...verifyMessageProtocol(snap.metadata.id, messages));
  }

  if (options?.sessionsDir && existsSync(options.sessionsDir)) {
    const diskIds = new Set(
      readdirSync(options.sessionsDir)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => name.slice(0, -'.jsonl'.length)),
    );
    for (const diskId of diskIds) {
      if (!liveIds.has(diskId)) {
        issues.push(`磁盘残留孤儿会话文件 "${diskId}.jsonl"，对应会话已不在 Runtime 中`);
      }
    }
    for (const liveId of liveIds) {
      if (!diskIds.has(liveId)) {
        issues.push(`活跃会话 "${liveId}" 缺少对应的持久化 JSONL 文件`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    checkedSessions: sessions.length,
    issues,
  };
}
