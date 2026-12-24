import type { AgentHook, ContextPlacement, MemoryStore } from '../types/index.js';

export interface MemoryIndexHookOptions {
  /** 注入的最大活跃记忆标题条数，默认 8 */
  maxEntries?: number;
  /** 索引片段最大字符数，默认 600 */
  maxChars?: number;
  /** 上下文放置位置，默认 before_current_user（不破坏静态 system 与历史前缀缓存） */
  placement?: ContextPlacement;
  priority?: number;
}

/**
 * 可选纯代码 Hook（默认不启用）：
 * 在 before_llm_request 时机向 before_current_user 注入极短的记忆标题索引（L0），
 * 不展开正文且不写入持久化历史，提醒模型按需调用 memory 工具读取详情。
 */
export function createMemoryIndexHook(
  store: MemoryStore,
  options: MemoryIndexHookOptions = {},
): AgentHook {
  const maxEntries = Math.max(1, options.maxEntries ?? 8);
  const maxChars = Math.max(100, options.maxChars ?? 600);
  const placement = options.placement ?? 'before_current_user';

  return {
    name: 'builtin:memory-index',
    priority: options.priority ?? 60,
    handlers: {
      before_llm_request: ({ userId, projectPath }) => {
        const entries = store.list({
          userId,
          projectPath,
          scope: 'all',
          status: 'active',
          limit: maxEntries,
        });
        if (entries.length === 0) {
          return undefined;
        }

        const lines: string[] = [
          '[可用记忆标题索引]（如需详情请调用 memory 工具 read 或 search）',
        ];
        let charCount = lines[0]!.length;

        for (const entry of entries) {
          const scopeLabel = entry.projectPath ? 'project' : 'global';
          const tagSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : '';
          const line = `- ${entry.id} (${entry.kind}/${scopeLabel}): ${entry.title}${tagSuffix}`;
          if (charCount + line.length + 1 > maxChars) {
            break;
          }
          lines.push(line);
          charCount += line.length + 1;
        }

        if (lines.length === 1) {
          return undefined;
        }

        return {
          injections: [
            {
              id: 'memory-index',
              timing: 'before_llm_request',
              placement,
              content: lines.join('\n'),
            },
          ],
        };
      },
    },
  };
}
