import type { Tool } from '../types/index.js';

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
