import { createVisibleTextStreamFilter, splitIntoCodePointChunks } from '../llm/stream.js';
import type {
  LLMChatRequest,
  LLMClient,
  LLMStreamEvent,
  Message,
  RawLLMResponse,
} from '../types/index.js';

export interface SimulationLLMOptions {
  /** 模拟单次模型响应延迟（毫秒），默认 25ms；支持 AbortSignal 即时中断 */
  latencyMs?: number;
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function findLatestUserAndTurnTools(messages: readonly Message[]): {
  userText: string;
  turnToolResults: Array<{ toolName: string; content: string; isError?: boolean }>;
} {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'user' && !msg.content.startsWith('[Observation]')) {
      lastUserIdx = i;
      break;
    }
  }
  const userText = lastUserIdx >= 0 ? (messages[lastUserIdx]?.content ?? '') : '';
  const turnToolResults: Array<{ toolName: string; content: string; isError?: boolean }> = [];
  if (lastUserIdx >= 0) {
    for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
      const msg = messages[i];
      if (msg?.role === 'tool') {
        turnToolResults.push({
          toolName: msg.toolName,
          content: msg.content,
          isError: msg.isError,
        });
      }
    }
  }
  return { userText, turnToolResults };
}

function extractCity(text: string): string {
  const known = ['广州', '北京', '上海', '深圳', '杭州', '成都', '厦门', '武汉', '南京', '苏州'];
  for (const city of known) {
    if (text.includes(city)) {
      return city;
    }
  }
  return '广州';
}

function extractExpression(text: string): string | undefined {
  const match = text.match(
    /[-+]?\s*\(?\s*\d+(?:\.\d+)?(?:\s*[+\-*/%]\s*\(?\s*[-+]?\d+(?:\.\d+)?\s*\)?)+\s*\)?/,
  );
  return match ? match[0].replace(/\s+/g, '') : undefined;
}

function estimateUsage(messages: readonly Message[], outputText: string) {
  const promptChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  const promptTokens = Math.max(12, Math.ceil(promptChars / 3));
  const completionTokens = Math.max(8, Math.ceil(outputText.length / 3));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

/**
 * 确定性离线模拟 LLM 客户端：
 * - 零 API Key 运行完整 AgentRuntime / 工具 / 压缩 / 记忆整理 / Steering 抢占流程
 * - 根据输入语义发出真实 OpenAI 协议格式的 toolCalls、reasoning 与回复
 * - 支持 AbortSignal，确保强打断 Steering 能即时中断在途模拟请求
 */
export class SimulationLLMClient implements LLMClient {
  private readonly latencyMs: number;
  private callCounter = 0;

  constructor(options: SimulationLLMOptions = {}) {
    this.latencyMs = Math.max(0, options.latencyMs ?? 25);
  }

  private nextCallId(prefix: string): string {
    this.callCounter += 1;
    return `sim_${prefix}_${this.callCounter}`;
  }

  async chat(request: LLMChatRequest): Promise<RawLLMResponse> {
    await waitWithSignal(this.latencyMs, request.signal);

    const sysText = request.messages[0]?.role === 'system' ? request.messages[0].content : '';
    const toolNames = new Set((request.tools ?? []).map((t) => t.name));

    // 1. 压缩循环请求
    if (sysText.includes('上下文压缩模块')) {
      const userPrompt = request.messages.at(-1)?.content ?? '';
      const snippet = userPrompt.replace(/\s+/g, ' ').slice(0, 140);
      const summary = [
        '1. 用户目标：完成多轮模拟对话、工具查询与状态管理。',
        `2. 已确认事实：已折叠早期轮次（摘要片段：${snippet}）。`,
        '3. 关键工具结果：已保留待办、计算与记忆状态。',
        '4. 未完成事项：等待用户后续追问。',
      ].join('\n');
      return {
        content: summary,
        toolCalls: [],
        usage: estimateUsage(request.messages, summary),
      };
    }

    // 2. 记忆整理循环请求（memory_dream）
    if (toolNames.has('memory_dream')) {
      return this.handleMemoryDream(request);
    }

    // 3. 主对话循环请求
    return this.handleCoreChat(request, toolNames);
  }

  async stream(
    request: LLMChatRequest,
    onEvent: (event: LLMStreamEvent) => void,
  ): Promise<RawLLMResponse> {
    const response = await this.chat(request);
    const filter = createVisibleTextStreamFilter(onEvent);
    const chunkDelayMs =
      this.latencyMs > 0 ? Math.max(4, Math.min(20, Math.round(this.latencyMs / 8))) : 0;

    if (response.reasoning) {
      for (const piece of splitIntoCodePointChunks(response.reasoning, 4)) {
        await waitWithSignal(0, request.signal);
        filter.pushReasoning(piece);
      }
    }

    if (response.content && response.toolCalls.length === 0) {
      for (const piece of splitIntoCodePointChunks(response.content, 3)) {
        await waitWithSignal(chunkDelayMs, request.signal);
        filter.pushText(piece);
      }
    }

    filter.flush();
    return response;
  }

  private handleMemoryDream(request: LLMChatRequest): RawLLMResponse {
    const toolMsgs = request.messages.filter((m) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      const callId = this.nextCallId('dream_list');
      return {
        content: null,
        reasoning: '先列出当前作用域的记忆索引，再判断是否需要合并或升级。',
        toolCalls: [{ id: callId, name: 'memory_dream', arguments: '{"action":"list"}' }],
        usage: estimateUsage(request.messages, 'memory_dream list'),
      };
    }

    if (toolMsgs.length === 1) {
      try {
        const parsed = JSON.parse(toolMsgs[0]!.content) as {
          items?: Array<{
            id: string;
            title: string;
            kind: string;
            preview: string;
            tags?: string[];
          }>;
        };
        const items = parsed.items ?? [];
        // 查找标题相同或高度重复的条目执行一次真实 merge
        const byTitle = new Map<string, typeof items>();
        for (const item of items) {
          const key = item.title.trim().toLowerCase();
          const list = byTitle.get(key) ?? [];
          list.push(item);
          byTitle.set(key, list);
        }
        for (const [title, group] of byTitle.entries()) {
          if (group.length >= 2) {
            const callId = this.nextCallId('dream_merge');
            const sourceIds = group.map((g) => g.id);
            const mergedContent = group.map((g) => g.preview).join('；');
            const tags = Array.from(new Set(group.flatMap((g) => g.tags ?? [])));
            return {
              content: null,
              reasoning: `发现重复标题 "${title}"（${sourceIds.length} 条），执行合并。`,
              toolCalls: [
                {
                  id: callId,
                  name: 'memory_dream',
                  arguments: JSON.stringify({
                    action: 'merge',
                    sourceIds,
                    kind: 'semantic',
                    title: group[0]!.title,
                    content: mergedContent,
                    tags,
                    importance: 4,
                  }),
                },
              ],
              usage: estimateUsage(request.messages, mergedContent),
            };
          }
        }
      } catch {
        // 解析失败时直接汇总结束
      }
    }

    const answer = '已完成本轮模拟记忆整理，已核查索引并收敛重复记录。';
    return {
      content: answer,
      toolCalls: [],
      usage: estimateUsage(request.messages, answer),
    };
  }

  private handleCoreChat(request: LLMChatRequest, toolNames: Set<string>): RawLLMResponse {
    const { userText, turnToolResults } = findLatestUserAndTurnTools(request.messages);
    const calledTools = new Set(turnToolResults.map((t) => t.toolName));

    // A. 天气查询（可选串联待办）
    if (userText.includes('天气') && toolNames.has('weather')) {
      const city = extractCity(userText);
      if (!calledTools.has('weather')) {
        return {
          content: null,
          reasoning: `需要查询 ${city} 的实时或模拟天气。`,
          toolCalls: [
            {
              id: this.nextCallId('weather'),
              name: 'weather',
              arguments: JSON.stringify({ city }),
            },
          ],
          usage: estimateUsage(request.messages, city),
        };
      }
      const needsTodo =
        (userText.includes('待办') || userText.includes('提醒') || userText.includes('带伞')) &&
        toolNames.has('todo');
      if (needsTodo && !calledTools.has('todo')) {
        return {
          content: null,
          reasoning: '已查到天气，按用户要求顺手记入待办。',
          toolCalls: [
            {
              id: this.nextCallId('todo'),
              name: 'todo',
              arguments: JSON.stringify({ action: 'add', title: `${city}出行准备（天气提醒）` }),
            },
          ],
          usage: estimateUsage(request.messages, city),
        };
      }
      const weatherRaw = turnToolResults.find((t) => t.toolName === 'weather')?.content ?? '';
      let weatherText = weatherRaw.slice(0, 100);
      try {
        const w = JSON.parse(weatherRaw) as {
          condition?: string;
          temperatureC?: number;
          advice?: string;
        };
        if (w.condition !== undefined && w.temperatureC !== undefined) {
          weatherText = `${w.condition}，${w.temperatureC}°C${w.advice ? `，${w.advice}` : ''}`;
        }
      } catch {
        // keep raw fallback
      }
      const todoAdded = calledTools.has('todo') ? '，并已写入当前会话待办' : '';
      const answer = `${city}当前天气：${weatherText}${todoAdded}。`;
      return { content: answer, toolCalls: [], usage: estimateUsage(request.messages, answer) };
    }

    // B. 数学表达式计算
    const expr = extractExpression(userText);
    if (expr && toolNames.has('calculator')) {
      if (!calledTools.has('calculator')) {
        return {
          content: null,
          reasoning: `调用计算器求值：${expr}`,
          toolCalls: [
            {
              id: this.nextCallId('calc'),
              name: 'calculator',
              arguments: JSON.stringify({ expression: expr }),
            },
          ],
          usage: estimateUsage(request.messages, expr),
        };
      }
      const calcRaw = turnToolResults.find((t) => t.toolName === 'calculator')?.content ?? '';
      const answer = `表达式 ${expr} 计算结果：${calcRaw}`;
      return { content: answer, toolCalls: [], usage: estimateUsage(request.messages, answer) };
    }

    // C. 显式写入长期记忆（排除“以前记住的是什么”这类回忆检索问句）
    if (
      (userText.includes('记住') || userText.includes('存记忆')) &&
      !userText.includes('以前') &&
      !userText.includes('是什么') &&
      !userText.includes('多少') &&
      toolNames.has('memory')
    ) {
      if (!calledTools.has('memory')) {
        const clean =
          userText.replace(/^(请)?(帮我)?(记住|存记忆)[：:，,\s]*/, '').trim() || userText;
        const title = clean.slice(0, 18);
        return {
          content: null,
          reasoning: '用户要求持久保存偏好或事实，写入长期记忆库。',
          toolCalls: [
            {
              id: this.nextCallId('mem_save'),
              name: 'memory',
              arguments: JSON.stringify({
                action: 'save',
                kind: 'semantic',
                title,
                content: clean,
                tags: ['偏好', '模拟'],
                importance: 4,
              }),
            },
          ],
          usage: estimateUsage(request.messages, clean),
        };
      }
      const memRaw = turnToolResults.find((t) => t.toolName === 'memory')?.content ?? '';
      let summaryText = memRaw.slice(0, 100);
      try {
        const m = JSON.parse(memRaw) as { entry?: { id?: string; title?: string } };
        if (m.entry?.id && m.entry?.title) {
          summaryText = `${m.entry.id}（${m.entry.title}）`;
        }
      } catch {
        // keep raw fallback
      }
      const answer = `已将长期记忆存入 SQLite：${summaryText}。`;
      return { content: answer, toolCalls: [], usage: estimateUsage(request.messages, answer) };
    }

    // D. 历史记忆与会话文件检索
    if (
      (userText.includes('以前') ||
        userText.includes('查记忆') ||
        userText.includes('历史') ||
        userText.includes('半个月前') ||
        userText.includes('偏好是什么')) &&
      toolNames.has('memory')
    ) {
      if (!calledTools.has('memory')) {
        const query = userText.replace(/[？?！!。]/g, ' ').trim();
        return {
          content: null,
          reasoning: '需要同时检索长期记忆库和历史会话记录。',
          toolCalls: [
            {
              id: this.nextCallId('mem_search'),
              name: 'memory',
              arguments: JSON.stringify({ action: 'search', query, limit: 3 }),
            },
            {
              id: this.nextCallId('sess_search'),
              name: 'memory',
              arguments: JSON.stringify({ action: 'search_sessions', query, limit: 3 }),
            },
          ],
          usage: estimateUsage(request.messages, query),
        };
      }
      const previews = turnToolResults.map((t) => t.content.slice(0, 220)).join(' | ');
      const answer = `已从长期记忆和历史会话文件检索到相关线索：${previews}`;
      return { content: answer, toolCalls: [], usage: estimateUsage(request.messages, answer) };
    }

    // E. 待办增删查改
    if (
      (userText.includes('待办') || userText.includes('提醒我') || userText.includes('周报')) &&
      toolNames.has('todo')
    ) {
      if (!calledTools.has('todo')) {
        if (userText.includes('查看') || userText.includes('列出') || userText.includes('还有')) {
          return {
            content: null,
            reasoning: '查询当前会话专属待办列表。',
            toolCalls: [
              {
                id: this.nextCallId('todo_list'),
                name: 'todo',
                arguments: JSON.stringify({ action: 'list' }),
              },
            ],
            usage: estimateUsage(request.messages, 'todo list'),
          };
        }
        if (userText.includes('完成') || userText.includes('勾掉')) {
          const idMatch = userText.match(/\d+/);
          const id = idMatch ? Number(idMatch[0]) : 1;
          return {
            content: null,
            reasoning: `将待办 #${id} 标记完成。`,
            toolCalls: [
              {
                id: this.nextCallId('todo_done'),
                name: 'todo',
                arguments: JSON.stringify({ action: 'complete', id }),
              },
            ],
            usage: estimateUsage(request.messages, `complete ${id}`),
          };
        }
        const title =
          userText
            .replace(/^(请)?(帮我)?(记个|记一条|添加|新增|提醒我)[：:，,\s]*/, '')
            .replace(/待办$/, '')
            .trim() || '新待办事项';
        return {
          content: null,
          reasoning: `添加待办：${title}`,
          toolCalls: [
            {
              id: this.nextCallId('todo_add'),
              name: 'todo',
              arguments: JSON.stringify({ action: 'add', title }),
            },
          ],
          usage: estimateUsage(request.messages, title),
        };
      }
      const todoRaw = turnToolResults.find((t) => t.toolName === 'todo')?.content ?? '';
      const answer = `待办操作完成：${todoRaw.slice(0, 140)}`;
      return { content: answer, toolCalls: [], usage: estimateUsage(request.messages, answer) };
    }

    // F. 默认对话回复（体现对简要记忆和追问上下文的感知）
    const briefBlock = request.messages.find(
      (m) => m.role === 'system' && m.content.includes('[简要长期记忆]'),
    );
    const memHint = briefBlock ? '（已加载简要长期记忆）' : '';
    const answer = `[SIM] 已收到「${userText.slice(0, 40)}」${memHint}。可测试天气、计算、待办、记住偏好或历史检索。`;
    return {
      content: answer,
      toolCalls: [],
      usage: estimateUsage(request.messages, answer),
    };
  }
}
