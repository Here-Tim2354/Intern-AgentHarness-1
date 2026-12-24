import type { AgentHook, ContextPlacement, MemoryStore } from '../types/index.js';

/** 注入简要记忆的默认字符硬上限（不超过 4000 字） */
export const DEFAULT_MEMORY_BRIEF_MAX_CHARS = 4000;

export interface MemoryIndexHookOptions {
  /** 最多纳入的活跃记忆条数，默认 50 */
  maxEntries?: number;
  /** 注入文本的字符硬上限，默认 4000，绝不超过该值 */
  maxChars?: number;
  /** 单条记忆正文简要预览上限，默认 100 字符 */
  previewChars?: number;
  /** 上下文放置位置，默认 after_system（紧随系统提示词作为独立 system 块注入，不污染持久化历史） */
  placement?: ContextPlacement;
  priority?: number;
}

function truncateInline(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * 纯代码记忆简要注入 Hook（createDefaultRuntime 默认开启）：
 * 在 before_llm_request 时机，将当前用户与项目作用域下的活跃记忆整理为简要列表，
 * 作为独立 system 块紧随系统提示词注入，严格控制在 maxChars（默认 4000 字）以内，
 * 且仅作用于当次请求副本，不写入持久化对话历史。
 */
export function createMemoryIndexHook(
  store: MemoryStore,
  options: MemoryIndexHookOptions = {},
): AgentHook {
  const maxEntries = Math.max(1, options.maxEntries ?? 50);
  const maxChars = Math.max(120, options.maxChars ?? DEFAULT_MEMORY_BRIEF_MAX_CHARS);
  const previewChars = Math.max(20, options.previewChars ?? 100);
  const placement = options.placement ?? 'after_system';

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

        const header =
          '[简要长期记忆]（如需完整正文或更多历史记录，请调用 memory 工具 read 或 search）';
        const footerReserve = '\n（部分记忆因长度上限省略，请按需调用 memory 工具检索）';
        const lines: string[] = [header];
        let totalChars = header.length;
        let omitted = 0;

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          const scopeLabel = entry.projectPath ? 'project' : 'global';
          const pinMark = entry.pinned ? '/置顶' : '';
          const tagSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : '';
          const brief = truncateInline(entry.content, previewChars);
          const line = `- ${entry.id} (${entry.kind}/${scopeLabel}${pinMark}) ${entry.title}：${brief}${tagSuffix}`;

          const remainingAfterThis = entries.length - 1 - i;
          const budget = remainingAfterThis > 0 ? maxChars - footerReserve.length : maxChars;

          if (totalChars + 1 + line.length > budget) {
            omitted = entries.length - i;
            break;
          }

          lines.push(line);
          totalChars += 1 + line.length;
        }

        if (lines.length === 1) {
          // 极端情况下第一条就超预算，做硬截断保证至少给出一行且严格不超 maxChars
          const first = entries[0]!;
          const fallbackLine = `- ${first.id} ${first.title}`;
          const combined = `${header}\n${fallbackLine}`;
          return {
            injections: [
              {
                id: 'memory-brief',
                timing: 'before_llm_request',
                placement,
                content: combined.slice(0, maxChars),
              },
            ],
          };
        }

        let content = lines.join('\n');
        if (omitted > 0 && content.length + footerReserve.length <= maxChars) {
          content += footerReserve;
        }
        if (content.length > maxChars) {
          content = content.slice(0, maxChars);
        }

        return {
          injections: [
            {
              id: 'memory-brief',
              timing: 'before_llm_request',
              placement,
              content,
            },
          ],
        };
      },
    },
  };
}
