import type { TodoSessionState, Tool } from '../types.js';

export interface TodoItem {
  id: number;
  title: string;
  done: boolean;
  createdAt: string;
}

interface TodoBucket {
  sessionId: string;
  state: TodoSessionState;
  items: TodoItem[];
  nextId: number;
  createdAt: string;
  closedAt?: string;
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateSessionId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!clean) {
    throw new Error('sessionId 不能为空');
  }
  if (!SESSION_ID_PATTERN.test(clean)) {
    throw new Error(`非法 sessionId "${sessionId}"，仅允许 1-64 位字母、数字、下划线或连字符`);
  }
  return clean;
}

export class TodoStore {
  private readonly buckets = new Map<string, TodoBucket>();

  createForSession(sessionId: string): void {
    const id = validateSessionId(sessionId);
    if (this.buckets.has(id)) {
      throw new Error(`会话 "${id}" 已绑定待办列表，禁止重复创建`);
    }
    this.buckets.set(id, {
      sessionId: id,
      state: 'active',
      items: [],
      nextId: 0,
      createdAt: new Date().toISOString(),
    });
  }

  closeForSession(sessionId: string): void {
    const bucket = this.requireExistingBucket(sessionId);
    if (bucket.state === 'closed') {
      throw new Error(`会话 "${bucket.sessionId}" 的待办列表已关闭`);
    }
    bucket.state = 'closed';
    bucket.closedAt = new Date().toISOString();
  }

  destroyForSession(sessionId: string): void {
    const id = validateSessionId(sessionId);
    if (!this.buckets.has(id)) {
      throw new Error(`会话 "${id}" 未绑定待办列表，无法销毁`);
    }
    this.buckets.delete(id);
  }

  hasSession(sessionId: string): boolean {
    return this.buckets.has(sessionId);
  }

  getSessionState(sessionId: string): TodoSessionState | undefined {
    return this.buckets.get(sessionId)?.state;
  }

  listSessionIds(): string[] {
    return Array.from(this.buckets.keys());
  }

  private requireExistingBucket(sessionId: string): TodoBucket {
    const id = validateSessionId(sessionId);
    const bucket = this.buckets.get(id);
    if (!bucket) {
      throw new Error(`会话 "${id}" 未绑定待办列表或已被销毁`);
    }
    return bucket;
  }

  private requireWritableBucket(sessionId: string): TodoBucket {
    const bucket = this.requireExistingBucket(sessionId);
    if (bucket.state === 'closed') {
      throw new Error(`会话 "${bucket.sessionId}" 已关闭，待办列表处于只读状态`);
    }
    return bucket;
  }

  add(sessionId: string, title: string): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new Error('待办内容 title 不能为空');
    }
    bucket.nextId += 1;

    const item: TodoItem = {
      id: bucket.nextId,
      title: cleanTitle,
      done: false,
      createdAt: new Date().toISOString(),
    };
    bucket.items.push(item);
    return { ...item };
  }

  list(sessionId: string, status: 'all' | 'pending' | 'done' = 'all'): TodoItem[] {
    const bucket = this.requireExistingBucket(sessionId);
    const items =
      status === 'pending'
        ? bucket.items.filter((item) => !item.done)
        : status === 'done'
          ? bucket.items.filter((item) => item.done)
          : bucket.items;
    return items.map((item) => ({ ...item }));
  }

  complete(sessionId: string, id: number): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const item = bucket.items.find((entry) => entry.id === id);
    if (!item) {
      throw new Error(`当前会话中未找到编号为 ${id} 的待办`);
    }
    item.done = true;
    return { ...item };
  }

  remove(sessionId: string, id: number): TodoItem {
    const bucket = this.requireWritableBucket(sessionId);
    const index = bucket.items.findIndex((entry) => entry.id === id);
    if (index === -1) {
      throw new Error(`当前会话中未找到编号为 ${id} 的待办`);
    }
    const [removed] = bucket.items.splice(index, 1);
    return { ...removed! };
  }
}

export function createTodoTool(store: TodoStore): Tool {
  return {
    name: 'todo',
    description: '管理当前会话内的待办列表，支持新增(add)、查看(list)、标记完成(complete)和删除(delete)。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '要执行的操作类型',
          enum: ['add', 'list', 'complete', 'delete'],
        },
        title: {
          type: 'string',
          description: '待办内容（action 为 add 时必填）',
        },
        id: {
          type: 'integer',
          description: '待办编号（action 为 complete 或 delete 时必填）',
          minimum: 1,
        },
        status: {
          type: 'string',
          description: '列表筛选状态（action 为 list 时可选）',
          enum: ['all', 'pending', 'done'],
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const action = String(args.action);
      switch (action) {
        case 'add': {
          if (typeof args.title !== 'string' || !args.title.trim()) {
            throw new Error('执行 add 时必须提供非空的 title');
          }
          const item = store.add(context.sessionId, args.title);
          return { action, sessionId: context.sessionId, item };
        }
        case 'list': {
          const status = (args.status as 'all' | 'pending' | 'done' | undefined) ?? 'all';
          const items = store.list(context.sessionId, status);
          return { action, sessionId: context.sessionId, count: items.length, items };
        }
        case 'complete': {
          if (typeof args.id !== 'number') {
            throw new Error('执行 complete 时必须提供整数 id');
          }
          const item = store.complete(context.sessionId, args.id);
          return { action, sessionId: context.sessionId, item };
        }
        case 'delete': {
          if (typeof args.id !== 'number') {
            throw new Error('执行 delete 时必须提供整数 id');
          }
          const item = store.remove(context.sessionId, args.id);
          return { action, sessionId: context.sessionId, deleted: item };
        }
        default:
          throw new Error(`不支持的 todo action: ${action}`);
      }
    },
  };
}

// 安全算术表达式解析器（支持 +, -, *, /, %, 括号与小数，无 eval）
export function evaluateArithmetic(expression: string): number {
  const input = expression.replace(/\s+/g, '');
  if (!input) {
    throw new Error('算术表达式不能为空');
  }

  let pos = 0;

  function peek(): string | undefined {
    return input[pos];
  }

  function parseExpression(): number {
    let left = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = input[pos++];
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseFactor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = input[pos++];
      const right = parseFactor();
      if ((op === '/' || op === '%') && right === 0) {
        throw new Error('除数不能为 0');
      }
      if (op === '*') left *= right;
      else if (op === '/') left /= right;
      else left %= right;
    }
    return left;
  }

  function parseFactor(): number {
    const ch = peek();
    if (ch === '+') {
      pos += 1;
      return parseFactor();
    }
    if (ch === '-') {
      pos += 1;
      return -parseFactor();
    }
    if (ch === '(') {
      pos += 1;
      const value = parseExpression();
      if (peek() !== ')') {
        throw new Error('缺少右括号 ")"');
      }
      pos += 1;
      return value;
    }
    return parseNumber();
  }

  function parseNumber(): number {
    const start = pos;
    let hasDot = false;
    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch >= '0' && ch <= '9') {
        pos += 1;
      } else if (ch === '.' && !hasDot) {
        hasDot = true;
        pos += 1;
      } else {
        break;
      }
    }
    if (start === pos) {
      throw new Error(`位置 ${pos} 存在非法字符 "${input[pos] ?? ''}"`);
    }
    const value = Number(input.slice(start, pos));
    if (!Number.isFinite(value)) {
      throw new Error('数字超出有效范围');
    }
    return value;
  }

  const result = parseExpression();
  if (pos < input.length) {
    throw new Error(`位置 ${pos} 存在多余字符 "${input.slice(pos)}"`);
  }
  if (!Number.isFinite(result)) {
    throw new Error('计算结果溢出');
  }
  return result;
}

export function createCalculatorTool(): Tool {
  return {
    name: 'calculator',
    description: '安全计算四则运算与取余表达式，支持小数与括号。',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: '数学表达式，例如 "(12.5 + 7.5) * 3 / 2"',
        },
      },
      required: ['expression'],
      additionalProperties: false,
    },
    async execute(args) {
      const expression = String(args.expression);
      const result = evaluateArithmetic(expression);
      return { expression, result };
    },
  };
}

const MOCK_WEATHER: Record<string, { condition: string; temperatureC: number; advice: string }> = {
  广州: { condition: '多云转小雨', temperatureC: 21, advice: '出门建议带伞' },
  北京: { condition: '晴间多云', temperatureC: 4, advice: '早晚偏冷，注意保暖' },
  上海: { condition: '阴', temperatureC: 12, advice: '微风，适合穿薄外套' },
  深圳: { condition: '晴', temperatureC: 23, advice: '体感舒适' },
  杭州: { condition: '小雨', temperatureC: 10, advice: '路面湿滑，建议带伞' },
};

export function createWeatherTool(): Tool {
  return {
    name: 'weather',
    description: '查询指定城市的天气情况（内置 mock 数据，便于离线调试）。',
    parameters: {
      type: 'object',
      properties: {
        city: {
          type: 'string',
          description: '城市名称，例如 "广州"、"上海"',
        },
      },
      required: ['city'],
      additionalProperties: false,
    },
    async execute(args) {
      const city = String(args.city).trim();
      const matched = MOCK_WEATHER[city];
      if (matched) {
        return { city, ...matched, source: 'mock' };
      }
      return {
        city,
        condition: '晴',
        temperatureC: 18,
        advice: '暂无实时气象源，返回默认模拟天气',
        source: 'mock_default',
      };
    },
  };
}

export function createDefaultTools(todoStore = new TodoStore()): {
  tools: Tool[];
  todoStore: TodoStore;
} {
  return {
    todoStore,
    tools: [createTodoTool(todoStore), createCalculatorTool(), createWeatherTool()],
  };
}
