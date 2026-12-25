import { parseModelOutput } from '../llm/parser.js';
import { normalizeProjectPath, validateUserId } from '../session/id.js';
import { createMemoryDreamTool } from '../tools/memory.js';
import { ToolRegistry } from '../tools/registry.js';
import { TraceLogger } from '../trace/logger.js';
import type {
  MemoryDreamLoopParams,
  MemoryDreamMutationCounts,
  MemoryDreamResult,
  MemoryEntry,
  MemoryStore,
  Message,
  ToolResult,
} from '../types/index.js';
import { MEMORY_DREAM_SYSTEM_PROMPT } from './prompts.js';

export const MEMORY_DREAM_LOOP_NAME = 'memory_dream';

function emptyMutationCounts(): MemoryDreamMutationCounts {
  return {
    saved: 0,
    updated: 0,
    deleted: 0,
    merged: 0,
    superseded: 0,
    archived: 0,
    promoted: 0,
    expiredSwept: 0,
    evicted: 0,
  };
}

function formatFallbackObservations(results: ToolResult[]): string {
  return results
    .map((r) => `[Observation][tool=${r.toolName}][ok=${r.ok}]\n${r.content}`)
    .join('\n\n');
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'AbortError' || err.message.includes('aborted') || err.message.includes('取消')
  );
}

/**
 * 确定性规则降级整理：
 * 在无 LLM 或模型调用超时/报错时，对同作用域下的完全重复 active 条目做合并，
 * 确保定时与手动整理在异常情况下依然产出干净结果。
 */
export function runRuleBasedMemoryDeduplication(
  store: MemoryStore,
  userId: string,
  projectPath: string | undefined,
  now: Date,
): { mergedGroups: number; mergedSources: number } {
  const exactScope = projectPath ? 'project' : 'global';
  const active = store.list({
    userId,
    projectPath,
    scope: exactScope,
    status: 'active',
    limit: 200,
    now,
  });

  const groups = new Map<string, MemoryEntry[]>();
  for (const entry of active) {
    const key = `${entry.kind}::${entry.content.replace(/\s+/g, ' ').trim().toLowerCase()}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  let mergedGroups = 0;
  let mergedSources = 0;

  for (const bucket of groups.values()) {
    if (bucket.length < 2) {
      continue;
    }
    const sorted = [...bucket].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (b.importance !== a.importance) return b.importance - a.importance;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const primary = sorted[0]!;
    const mergedTags = Array.from(new Set(sorted.flatMap((e) => e.tags)));
    const pinned = sorted.some((e) => e.pinned);
    const maxImportance = Math.max(...sorted.map((e) => e.importance));

    store.merge(
      userId,
      sorted.map((e) => e.id),
      {
        kind: primary.kind,
        title: primary.title,
        content: primary.content,
        tags: mergedTags,
        importance: maxImportance,
        pinned,
        now,
      },
    );
    mergedGroups += 1;
    mergedSources += sorted.length;
  }

  return { mergedGroups, mergedSources };
}

function buildFallbackSummary(mutations: MemoryDreamMutationCounts, reason?: string): string {
  const parts: string[] = [];
  if (mutations.expiredSwept > 0) parts.push(`过期归档 ${mutations.expiredSwept} 条`);
  if (mutations.evicted > 0) parts.push(`容量淘汰 ${mutations.evicted} 条`);
  if (mutations.merged > 0) parts.push(`规则合并 ${mutations.merged} 组重复记忆`);
  const detail = parts.length > 0 ? parts.join('，') : '无过期或重复条目需要清理';
  return reason ? `已按规则降级完成整理（${reason}）：${detail}。` : `已完成规则整理：${detail}。`;
}

/**
 * 独立记忆整理 AgentLoop（`memory_dream`）：
 * - 独立于主对话循环运行，拥有专属 `loopName = 'memory_dream'`、独立超时与步数上限
 * - 持有专属隔离的 ToolRegistry（仅暴露 memory_dream 工具，完全屏蔽外部与业务工具）
 * - 在锁定的 (userId, projectPath) 作用域内拥有完整增删查改与合并/替代/归档/升级权限
 * - 模型未配置或异常时自动降级为确定性规则整理，保障定时任务不崩溃
 */
export async function runMemoryDreamLoop(
  params: MemoryDreamLoopParams,
): Promise<MemoryDreamResult> {
  const userId = validateUserId(params.userId);
  const projectPath = normalizeProjectPath(params.projectPath);
  const now = params.now ?? new Date();
  const maxSteps = Math.max(1, params.maxSteps ?? 8);
  const maxMutations = Math.max(1, params.maxMutations ?? 30);
  const timeoutMs = params.timeoutMs ?? 60_000;
  const sessionId = projectPath ? `dream:${userId}:${projectPath}` : `dream:${userId}:global`;
  const logger = new TraceLogger(params.onTrace, MEMORY_DREAM_LOOP_NAME);
  const mutations = emptyMutationCounts();

  logger.record(sessionId, 0, 'memory_dream_start', {
    userId,
    projectPath: projectPath ?? '(global)',
    maxSteps,
    maxMutations,
    hasLlm: Boolean(params.llm),
  });

  // 1. 先执行纯代码确定性预清理（到期归档 + 容量驱逐）
  const sweep = params.store.sweepAndEnforce(userId, projectPath, now);
  mutations.expiredSwept = sweep.expiredIds.length;
  mutations.evicted = sweep.evictedIds.length;

  const exactScope = projectPath ? 'project' : 'global';
  const scopedEntries = params.store.list({
    userId,
    projectPath,
    scope: exactScope,
    status: 'all',
    limit: 100,
    now,
  });
  const scopedSessions = params.sessionStore
    ? params.sessionStore.listTranscripts({
        userId,
        projectPath,
        scope: exactScope,
        limit: 20,
      })
    : [];

  if (
    scopedEntries.length === 0 &&
    scopedSessions.length === 0 &&
    mutations.expiredSwept === 0 &&
    mutations.evicted === 0
  ) {
    const summary = '当前作用域暂无可整理记忆。';
    params.store.markDreamCompleted(userId, projectPath, summary, now);
    logger.record(sessionId, 0, 'memory_dream_skipped', {
      userId,
      projectPath: projectPath ?? '(global)',
      reason: 'empty',
    });
    return {
      status: 'skipped',
      userId,
      projectPath,
      loopName: MEMORY_DREAM_LOOP_NAME,
      steps: 0,
      summary,
      usedFallback: false,
      mutations,
      traces: logger.getEvents(),
    };
  }

  // 2. 未配置 LLM 时直接走规则整理降级
  if (!params.llm) {
    const dedup = runRuleBasedMemoryDeduplication(params.store, userId, projectPath, now);
    mutations.merged += dedup.mergedGroups;
    const summary = buildFallbackSummary(mutations);
    params.store.markDreamCompleted(userId, projectPath, summary, now);
    logger.record(sessionId, 0, 'memory_dream_end', {
      userId,
      projectPath: projectPath ?? '(global)',
      usedFallback: true,
      mutations,
    });
    return {
      status: 'completed',
      userId,
      projectPath,
      loopName: MEMORY_DREAM_LOOP_NAME,
      steps: 0,
      summary,
      usedFallback: true,
      mutations,
      traces: logger.getEvents(),
    };
  }

  // 3. 构造独立受限 ToolRegistry（仅包含 memory_dream，不注入任何外部/业务工具）
  const dreamTool = createMemoryDreamTool(params.store, {
    maxMutations,
    now: () => now,
    sessionStore: params.sessionStore,
    onMutation: (type) => {
      mutations[type] += 1;
    },
  });
  const dreamRegistry = new ToolRegistry().register(dreamTool);
  const toolDefinitions = dreamRegistry.getDefinitions();

  const messages: Message[] = [
    { role: 'system', content: MEMORY_DREAM_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `当前时间：${now.toISOString()}`,
        `目标作用域：userId=${userId}，projectPath=${projectPath ?? '(global)'}`,
        `规则预清理已完成：过期归档 ${mutations.expiredSwept} 条，容量驱逐 ${mutations.evicted} 条。当前该作用域共有 ${scopedEntries.length} 条记忆记录，可用步数上限 ${maxSteps} 步。`,
        '请先调用 memory_dream(action="list") 浏览标题索引，尽量在同一步并行批量读取或整理，并留出最后 1 步输出简短中文总结。',
      ].join('\n'),
    },
  ];

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();

  let executedSteps = 0;

  try {
    while (executedSteps < maxSteps) {
      if (params.signal?.aborted) {
        return {
          status: 'aborted',
          userId,
          projectPath,
          loopName: MEMORY_DREAM_LOOP_NAME,
          steps: executedSteps,
          summary: '记忆整理已被取消。',
          usedFallback: false,
          mutations,
          traces: logger.getEvents(),
        };
      }

      executedSteps += 1;
      const step = executedSteps;

      logger.record(sessionId, step, 'llm_request', {
        messageCount: messages.length,
        toolCount: toolDefinitions.length,
      });

      const llmStart = Date.now();
      const rawResponse = await params.llm.chat({
        messages,
        tools: toolDefinitions,
        temperature: params.temperature ?? 0.2,
        signal: controller.signal,
      });
      const llmDurationMs = Date.now() - llmStart;
      const parsed = parseModelOutput(rawResponse);

      logger.record(
        sessionId,
        step,
        'llm_response',
        {
          api: rawResponse.api,
          kind: parsed.kind,
          protocol: parsed.kind === 'tool_call' ? parsed.protocol : 'text',
          toolCallCount: parsed.kind === 'tool_call' ? parsed.toolCalls.length : 0,
          usage: rawResponse.usage,
        },
        llmDurationMs,
      );

      if (parsed.kind === 'final_answer') {
        const summary = parsed.answer.trim() || '记忆整理完成。';
        params.store.markDreamCompleted(userId, projectPath, summary, now);
        logger.record(sessionId, step, 'memory_dream_end', {
          userId,
          projectPath: projectPath ?? '(global)',
          usedFallback: false,
          mutations,
        });
        return {
          status: 'completed',
          userId,
          projectPath,
          loopName: MEMORY_DREAM_LOOP_NAME,
          steps: executedSteps,
          summary,
          usedFallback: false,
          mutations,
          traces: logger.getEvents(),
        };
      }

      messages.push({
        role: 'assistant',
        content: parsed.content ?? null,
        thought: parsed.thought,
        reasoningItems: parsed.reasoningItems,
        toolCalls: parsed.toolCalls,
        protocol: parsed.protocol,
      });

      const toolResults: ToolResult[] = [];
      for (const call of parsed.toolCalls) {
        logger.record(sessionId, step, 'tool_call', {
          toolCallId: call.id,
          toolName: call.name,
          arguments: call.arguments,
          parseError: call.parseError,
        });

        const result = await dreamRegistry.execute(call, {
          sessionId,
          userId,
          projectPath,
          step,
          signal: controller.signal,
        });
        toolResults.push(result);

        logger.record(
          sessionId,
          step,
          'tool_result',
          {
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            ok: result.ok,
            error: result.error,
            outputPreview: result.content.slice(0, 200),
          },
          result.durationMs,
        );
      }

      if (parsed.protocol === 'native') {
        for (const result of toolResults) {
          messages.push({
            role: 'tool',
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            content: result.content,
            isError: !result.ok,
          });
        }
      } else {
        messages.push({
          role: 'user',
          content: formatFallbackObservations(toolResults),
        });
      }
    }

    const summary = `记忆整理达到最大步数上限（${maxSteps} 步）并安全中止。`;
    params.store.markDreamCompleted(userId, projectPath, summary, now);
    logger.record(sessionId, executedSteps, 'max_steps_reached', { maxSteps });
    logger.record(sessionId, executedSteps, 'memory_dream_end', {
      userId,
      projectPath: projectPath ?? '(global)',
      usedFallback: false,
      truncatedByMaxSteps: true,
      mutations,
    });
    return {
      status: 'max_steps_exceeded',
      userId,
      projectPath,
      loopName: MEMORY_DREAM_LOOP_NAME,
      steps: executedSteps,
      summary,
      usedFallback: false,
      mutations,
      traces: logger.getEvents(),
    };
  } catch (err) {
    if (params.signal?.aborted && !timedOut) {
      return {
        status: 'aborted',
        userId,
        projectPath,
        loopName: MEMORY_DREAM_LOOP_NAME,
        steps: executedSteps,
        summary: '记忆整理已被取消。',
        usedFallback: false,
        mutations,
        traces: logger.getEvents(),
      };
    }

    const reason = timedOut
      ? `整理模型超时（${timeoutMs}ms）`
      : err instanceof Error
        ? err.message
        : String(err);

    // 模型异常或超时时自动降级到规则去重，不让定时任务崩溃
    const dedup = runRuleBasedMemoryDeduplication(params.store, userId, projectPath, now);
    mutations.merged += dedup.mergedGroups;
    const summary = buildFallbackSummary(mutations, reason);
    params.store.markDreamCompleted(userId, projectPath, summary, now);

    logger.record(sessionId, executedSteps, 'memory_dream_end', {
      userId,
      projectPath: projectPath ?? '(global)',
      usedFallback: true,
      error: reason,
      mutations,
    });

    return {
      status: 'completed',
      userId,
      projectPath,
      loopName: MEMORY_DREAM_LOOP_NAME,
      steps: executedSteps,
      summary,
      usedFallback: true,
      mutations,
      traces: logger.getEvents(),
      error: isAbortError(err) ? reason : reason,
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }
}
