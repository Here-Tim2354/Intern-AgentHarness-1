import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ChaosLLMClient,
  createDefaultRuntime,
  MockWeatherProvider,
  OpenAIAdapter,
  type Tool,
  verifyMessageProtocol,
  verifyRuntimeHealth,
} from '../../src/index.js';

const hasLiveKey = Boolean(process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY);
const describeLive = hasLiveKey ? describe : describe.skip;

function resolveWorkspacePath(workspaceDir: string, relPath: string): string {
  const full = resolve(workspaceDir, relPath);
  const rel = relative(workspaceDir, full);
  if (rel.startsWith('..') || normalize(full) === normalize(resolve(workspaceDir, '..'))) {
    throw new Error(`越权路径访问被拒绝: ${relPath}`);
  }
  return full;
}

function createWorkspaceTools(options: {
  workspaceDir: string;
  writableFiles: readonly string[];
  commandName: string;
  commandDescription: string;
  commandArgs: readonly string[];
}): Tool[] {
  const writableSet = new Set(options.writableFiles.map((f) => f.replace(/\\/g, '/')));

  const readTool: Tool = {
    name: 'workspace_read',
    description: '读取工作区内的文件内容。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区根目录的文件路径，如 ops.mjs 或 SPEC.md' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args) {
      const relPath = String(args.path).replace(/\\/g, '/');
      const full = resolveWorkspacePath(options.workspaceDir, relPath);
      if (!existsSync(full)) {
        throw new Error(`文件不存在: ${relPath}`);
      }
      return readFileSync(full, 'utf8');
    },
  };

  const writeTool: Tool = {
    name: 'workspace_write',
    description: `写入目标实现文件（仅允许修改: ${options.writableFiles.join(', ')}）。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区根目录的文件路径' },
        content: { type: 'string', description: '完整的新文件内容' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(args) {
      const relPath = String(args.path).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!writableSet.has(relPath)) {
        throw new Error(
          `禁止修改只读评测/基准文件 "${relPath}"，仅允许写入: ${[...writableSet].join(', ')}`,
        );
      }
      const full = resolveWorkspacePath(options.workspaceDir, relPath);
      const content = String(args.content);
      writeFileSync(full, content, 'utf8');
      return { ok: true, path: relPath, bytes: Buffer.byteLength(content, 'utf8') };
    },
  };

  const execTool: Tool = {
    name: options.commandName,
    description: options.commandDescription,
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      try {
        const stdout = execFileSync(process.execPath, [...options.commandArgs], {
          cwd: options.workspaceDir,
          encoding: 'utf8',
          timeout: 45_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { exitCode: 0, stdout };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
        return {
          exitCode: e.status ?? 1,
          stdout: e.stdout ?? '',
          stderr: e.stderr ?? e.message ?? String(err),
        };
      }
    },
  };

  return [readTool, writeTool, execTool];
}

const BASELINE_OPS_CODE = `// 不可修改的基准算子实现（朴素 i-j-k 跨步访问 + 非数值稳定逐行分配 Softmax）
export function matmul(A, B, M, K, N) {
  const C = new Float64Array(M * N);
  for (let i = 0; i < M; i += 1) {
    for (let j = 0; j < N; j += 1) {
      let sum = 0;
      for (let k = 0; k < K; k += 1) {
        sum += A[i * K + k] * B[k * N + j];
      }
      C[i * N + j] = sum;
    }
  }
  return C;
}

export function rowSoftmax(X, rows, cols) {
  const out = new Float64Array(rows * cols);
  for (let r = 0; r < rows; r += 1) {
    const tmp = [];
    let denom = 0;
    for (let c = 0; c < cols; c += 1) {
      const e = Math.exp(X[r * cols + c]);
      tmp.push(e);
      denom += e;
    }
    for (let c = 0; c < cols; c += 1) {
      out[r * cols + c] = tmp[c] / denom;
    }
  }
  return out;
}
`;

const BENCH_OPS_CODE = `import { performance } from 'node:perf_hooks';
import * as baseline from './baseline.mjs';
import * as candidate from './ops.mjs';

function makeMatrix(rows, cols, seed) {
  const out = new Float64Array(rows * cols);
  let s = seed >>> 0;
  for (let i = 0; i < out.length; i += 1) {
    s = (1664525 * s + 1013904223) >>> 0;
    out[i] = ((s / 0x100000000) - 0.5) * 2.0;
  }
  return out;
}

function refRowSoftmax(X, rows, cols) {
  const out = new Float64Array(rows * cols);
  for (let r = 0; r < rows; r += 1) {
    const base = r * cols;
    let maxVal = -Infinity;
    for (let c = 0; c < cols; c += 1) {
      const v = X[base + c];
      if (v > maxVal) maxVal = v;
    }
    let sum = 0;
    for (let c = 0; c < cols; c += 1) {
      const e = Math.exp(X[base + c] - maxVal);
      out[base + c] = e;
      sum += e;
    }
    const inv = 1 / sum;
    for (let c = 0; c < cols; c += 1) {
      out[base + c] *= inv;
    }
  }
  return out;
}

// 1. 正确性校验（含非方阵边界）
const shapes = [
  [37, 53, 41],
  [64, 48, 32],
  [1, 17, 9],
];
let maxMatmulErr = 0;
for (const [M, K, N] of shapes) {
  const A = makeMatrix(M, K, M * 31 + K);
  const B = makeMatrix(K, N, K * 17 + N);
  const ref = baseline.matmul(A, B, M, K, N);
  const got = candidate.matmul(A, B, M, K, N);
  if (!(got instanceof Float64Array) || got.length !== M * N) {
    console.error(JSON.stringify({ ok: false, reason: 'matmul 必须返回长度 M*N 的 Float64Array' }));
    process.exit(1);
  }
  for (let i = 0; i < ref.length; i += 1) {
    const err = Math.abs(ref[i] - got[i]);
    if (!Number.isFinite(err) || err > maxMatmulErr) maxMatmulErr = err;
  }
}

// 2. Softmax 常规精度 + 极端大数值溢出稳定性校验（logits ~ 1000.0）
const Xnorm = makeMatrix(32, 47, 777);
const refSoft = refRowSoftmax(Xnorm, 32, 47);
const gotSoft = candidate.rowSoftmax(Xnorm, 32, 47);
let maxSoftErr = 0;
for (let i = 0; i < refSoft.length; i += 1) {
  const err = Math.abs(refSoft[i] - gotSoft[i]);
  if (!Number.isFinite(err) || err > maxSoftErr) maxSoftErr = err;
}

const Xextreme = new Float64Array([1000.0, 1001.0, 999.0, -1000.0, -999.0, -1001.0]);
const refExt = refRowSoftmax(Xextreme, 2, 3);
const gotExt = candidate.rowSoftmax(Xextreme, 2, 3);
let stabilityOk = gotExt instanceof Float64Array && gotExt.length === 6;
for (let i = 0; i < 6; i += 1) {
  if (!Number.isFinite(gotExt[i]) || Math.abs(gotExt[i] - refExt[i]) > 1e-11) {
    stabilityOk = false;
  }
}

const correctnessOk = maxMatmulErr < 1e-9 && maxSoftErr < 1e-11 && stabilityOk;
if (!correctnessOk) {
  console.log(
    JSON.stringify({
      ok: false,
      correctnessOk,
      stabilityOk,
      maxMatmulErr,
      maxSoftErr,
    }),
  );
  process.exit(1);
}

// 3. 真实吞吐基准评测：256x256 矩阵乘 + 256x256 Softmax（先热身再测 3 轮取中位数）
const M = 256;
const K = 256;
const N = 256;
const A = makeMatrix(M, K, 12345);
const B = makeMatrix(K, N, 67890);

function measure(mod) {
  // 热身
  const w = mod.matmul(A, B, M, K, N);
  mod.rowSoftmax(w, M, N);

  const times = [];
  for (let r = 0; r < 3; r += 1) {
    const t0 = performance.now();
    const C = mod.matmul(A, B, M, K, N);
    mod.rowSoftmax(C, M, N);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[1];
}

const baselineMs = measure(baseline);
const optimizedMs = measure(candidate);
const speedup = Number((baselineMs / optimizedMs).toFixed(2));

const report = {
  ok: speedup >= 2.0,
  correctnessOk,
  stabilityOk,
  maxMatmulErr,
  maxSoftErr,
  baselineMs: Number(baselineMs.toFixed(2)),
  optimizedMs: Number(optimizedMs.toFixed(2)),
  speedup,
  targetSpeedup: 2.0,
};
console.log(JSON.stringify(report));
if (!report.ok) {
  process.exit(1);
}
`;

const DAG_SPEC_MD = `# DAG 并发任务调度器规格说明 (scheduler.mjs)

请导出 \`CycleError\`（继承 \`Error\`）和异步函数 \`runDag(tasks, options)\`：

1. 输入校验：
   - 存在重复任务 ID 或依赖不存在的任务 ID 时抛出 \`Error\`。
   - 存在环依赖（含自环、多节点环）时，在启动任何任务前抛出 \`CycleError\`。
2. 拓扑与并发控制：
   - 仅在某任务的所有前置依赖 \`deps\` 全部成功后才可启动。
   - 严格遵守 \`options?.maxConcurrency\`（默认 \`Infinity\`），任意时刻并行运行中的任务数不得超过上限。
   - 调用 \`task.run({ signal, depResults })\`，其中 \`depResults\` 仅包含该任务直接依赖的结果键值映射。
3. 重试与失败隔离：
   - 任务抛错时最多重试 \`task.retries ?? 0\` 次；每次重试前调用 \`options?.onTaskRetry?.(task.id, attempt, err)\`（attempt 从 1 开始）。
   - 耗尽重试后仍失败：记录到 \`failed[task.id]\`，不影响无关分支继续执行，并将所有直接与间接下游依赖任务记入 \`skipped\`（绝不运行它们）。
4. 取消支持：
   - 若 \`options?.signal\` 已中止或在运行中中止，不再启动新任务，并让 \`runDag\` 抛出 \`name === 'AbortError'\` 的错误。
5. 返回结构：
   - \`{ results: Record<string, unknown>, failed: Record<string, Error>, skipped: string[], order: string[] }\`
   - \`order\` 记录每个实际启动任务的 ID 顺序。
`;

const DAG_STUB_CODE = `// 尚未实现的占位骨架，请按 SPEC.md 与 scheduler.test.mjs 完整实现
export class CycleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CycleError';
  }
}

export async function runDag(_tasks, _options) {
  throw new Error('Not implemented');
}
`;

const DAG_TESTS_CODE = `import test from 'node:test';
import assert from 'node:assert/strict';
import { CycleError, runDag } from './scheduler.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('1. 菱形 DAG 拓扑执行与 depResults 透传', async () => {
  const out = await runDag([
    { id: 'a', run: async () => 10 },
    { id: 'b', deps: ['a'], run: async ({ depResults }) => depResults.a + 5 },
    { id: 'c', deps: ['a'], run: async ({ depResults }) => depResults.a * 2 },
    { id: 'd', deps: ['b', 'c'], run: async ({ depResults }) => depResults.b + depResults.c },
  ]);
  assert.equal(out.results.d, 35);
  assert.deepEqual(Object.keys(out.failed), []);
  assert.deepEqual(out.skipped, []);
  assert.equal(out.order[0], 'a');
  assert.equal(out.order[3], 'd');
});

test('2. 严格并发上限 maxConcurrency 信号量约束', async () => {
  let running = 0;
  let peak = 0;
  const tasks = Array.from({ length: 8 }, (_, i) => ({
    id: \`t\${i}\`,
    run: async () => {
      running += 1;
      if (running > peak) peak = running;
      await delay(20);
      running -= 1;
      return i;
    },
  }));
  const out = await runDag(tasks, { maxConcurrency: 2 });
  assert.equal(peak, 2);
  assert.equal(Object.keys(out.results).length, 8);
});

test('3. 环检测（自环与三节点环）在执行前抛出 CycleError', async () => {
  let ran = false;
  await assert.rejects(
    () =>
      runDag([
        { id: 'x', deps: ['z'], run: async () => { ran = true; } },
        { id: 'y', deps: ['x'], run: async () => { ran = true; } },
        { id: 'z', deps: ['y'], run: async () => { ran = true; } },
      ]),
    (err) => err instanceof CycleError,
  );
  assert.equal(ran, false);
});

test('4. 非法输入（重复 ID 与缺失依赖）抛错', async () => {
  await assert.rejects(() => runDag([{ id: 'a', deps: ['missing'], run: async () => 1 }]));
  await assert.rejects(() =>
    runDag([
      { id: 'dup', run: async () => 1 },
      { id: 'dup', run: async () => 2 },
    ]),
  );
});

test('5. 失败重试与 onTaskRetry 回调', async () => {
  let attempts = 0;
  const retriesLogged = [];
  const out = await runDag(
    [
      {
        id: 'flaky',
        retries: 2,
        run: async () => {
          attempts += 1;
          if (attempts < 3) throw new Error(\`fail-\${attempts}\`);
          return 'ok-on-3';
        },
      },
    ],
    {
      onTaskRetry: (id, attempt) => retriesLogged.push(\`\${id}:\${attempt}\`),
    },
  );
  assert.equal(out.results.flaky, 'ok-on-3');
  assert.deepEqual(retriesLogged, ['flaky:1', 'flaky:2']);
});

test('6. 局部失败隔离：跳过下游依赖，无关分支正常完成', async () => {
  let downstreamRan = false;
  const out = await runDag([
    { id: 'root_bad', run: async () => { throw new Error('boom'); } },
    { id: 'child_1', deps: ['root_bad'], run: async () => { downstreamRan = true; } },
    { id: 'child_2', deps: ['child_1'], run: async () => { downstreamRan = true; } },
    { id: 'independent', run: async () => 'alive' },
  ]);
  assert.equal(downstreamRan, false);
  assert.ok(out.failed.root_bad instanceof Error);
  assert.deepEqual([...out.skipped].sort(), ['child_1', 'child_2']);
  assert.equal(out.results.independent, 'alive');
});

test('7. AbortSignal 中途取消抛出 AbortError', async () => {
  const controller = new AbortController();
  let neverStarted = false;
  await assert.rejects(
    () =>
      runDag(
        [
          {
            id: 'slow',
            run: async ({ signal }) => {
              setTimeout(() => controller.abort(), 15);
              await delay(80);
              if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
              return 1;
            },
          },
          {
            id: 'after_slow',
            deps: ['slow'],
            run: async () => {
              neverStarted = true;
              return 2;
            },
          },
        ],
        { signal: controller.signal },
      ),
    (err) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(neverStarted, false);
});
`;

const DAG_PRIORITY_TEST_APPEND = `
test('8. 需求变更：就绪队列按 priority 降序优先调度（同优先级按声明顺序）', async () => {
  const out = await runDag(
    [
      { id: 'gate', priority: 1, run: async () => { await delay(15); return 'open'; } },
      { id: 'low', deps: ['gate'], priority: 1, run: async () => 'low' },
      { id: 'high', deps: ['gate'], priority: 10, run: async () => 'high' },
      { id: 'mid_a', deps: ['gate'], priority: 5, run: async () => 'mid_a' },
      { id: 'mid_b', deps: ['gate'], priority: 5, run: async () => 'mid_b' },
    ],
    { maxConcurrency: 1 },
  );
  assert.deepEqual(out.order, ['gate', 'high', 'mid_a', 'mid_b', 'low']);
});
`;

describeLive('高难度真实模型工程测试：数值算子优化与全流程并发工程开发（Responses API）', () => {
  it('1. 算子优化实测：256x256 GEMM 缓存重排/分块展开 + 数值稳定 Softmax（硬校验 >= 2.0x 真实加速与 <1e-9 精度）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-op-opt-'));
    const ws = mkdtempSync(join(tmpdir(), 'harness-op-ws-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    try {
      writeFileSync(join(ws, 'baseline.mjs'), BASELINE_OPS_CODE, 'utf8');
      writeFileSync(join(ws, 'ops.mjs'), BASELINE_OPS_CODE, 'utf8');
      writeFileSync(join(ws, 'bench.mjs'), BENCH_OPS_CODE, 'utf8');

      const adapter = new OpenAIAdapter({ timeoutMs: 120_000, maxRetries: 2 });
      const trackedLLM = new ChaosLLMClient({
        inner: adapter,
        maxTotalTokens: 160_000,
      });

      const tools = createWorkspaceTools({
        workspaceDir: ws,
        writableFiles: ['ops.mjs'],
        commandName: 'run_bench',
        commandDescription:
          '运行不可修改的 bench.mjs 校验精度、大数值稳定性和 256x256 真实加速比。',
        commandArgs: ['bench.mjs'],
      });

      const { runtime, memoryStore, logger } = createDefaultRuntime({
        llm: trackedLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        extraTools: tools,
        maxSteps: 12,
      });

      try {
        runtime.createSession({
          id: 'op-opt-1',
          userId: 'kernel-eng',
          projectPath: '/perf/kernels',
          title: 'GEMM与Softmax算子优化',
        });

        const res = await runtime.chat(
          'op-opt-1',
          [
            '你正在做一道真实算子优化任务。工作区有 baseline.mjs（只读基准）、ops.mjs（可写优化目标）和 bench.mjs（只读评测脚本）。',
            '请完成以下步骤：',
            '1. 用 workspace_read 读取 ops.mjs 和 bench.mjs，定位 matmul 缓存失效瓶颈和 rowSoftmax 数值溢出与内存分配瓶颈。',
            '2. 用 workspace_write 优化 ops.mjs：解决 256x256 矩阵乘的缓存局部性（如 B 矩阵转置 / i-k-j 循环重排 / 分块分片 / 循环展开），并实现零中间数组分配的数值稳定 rowSoftmax（减去行最大值）。',
            '3. 调用 run_bench 实测正确性、极端 logits 稳定性和加速比；若未通过或加速比低于 2.0x，继续迭代优化直到 run_bench 返回 exitCode=0 且 ok=true。',
            '4. 优化达标后，调用 memory 工具（action="save", scope="project", kind="semantic"）记录本次算子优化手法和最终加速比，并简短汇报结果。',
          ].join('\n'),
        );

        expect(res.status).toBe('completed');

        // 独立宿主侧复跑 bench.mjs 验真，防止模型口头谎报性能
        const verifyStdout = execFileSync(process.execPath, ['bench.mjs'], {
          cwd: ws,
          encoding: 'utf8',
          timeout: 45_000,
        }).trim();
        const benchResult = JSON.parse(verifyStdout) as {
          ok: boolean;
          correctnessOk: boolean;
          stabilityOk: boolean;
          maxMatmulErr: number;
          maxSoftErr: number;
          baselineMs: number;
          optimizedMs: number;
          speedup: number;
        };

        console.log(
          `[算子优化真实成绩] baseline=${benchResult.baselineMs}ms -> optimized=${benchResult.optimizedMs}ms | speedup=${benchResult.speedup}x | matmulErr=${benchResult.maxMatmulErr.toExponential(2)} | tokens=${trackedLLM.getStats().totalTokens}`,
        );

        expect(benchResult.ok).toBe(true);
        expect(benchResult.correctnessOk).toBe(true);
        expect(benchResult.stabilityOk).toBe(true);
        expect(benchResult.speedup).toBeGreaterThanOrEqual(2.0);

        const savedMems = memoryStore.list({
          userId: 'kernel-eng',
          projectPath: '/perf/kernels',
          scope: 'project',
          status: 'active',
        });
        expect(savedMems.length).toBeGreaterThanOrEqual(1);

        const stats = trackedLLM.getStats();
        expect(stats.responsesApiCalls).toBeGreaterThanOrEqual(3);
        expect(stats.chatCompletionsCalls).toBe(0);
        expect(verifyMessageProtocol('op-opt-1', runtime.getMessages('op-opt-1'))).toEqual([]);
        expect(verifyRuntimeHealth(runtime, { sessionsDir, expectNoRunning: true })).toEqual({
          ok: true,
          checkedSessions: 1,
          issues: [],
        });
      } finally {
        runtime.dispose();
        logger.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. 工程开发 + 中途强打断需求变更：从零实现并发 DAG 调度器，通过 7 项测试后 Steering 强插优先级调度需求并全部验收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-live-dag-eng-'));
    const ws = mkdtempSync(join(tmpdir(), 'harness-dag-ws-'));
    const sessionsDir = join(dir, 'sessions');
    const dbPath = join(dir, 'memory.sqlite');

    try {
      writeFileSync(join(ws, 'SPEC.md'), DAG_SPEC_MD, 'utf8');
      writeFileSync(join(ws, 'scheduler.mjs'), DAG_STUB_CODE, 'utf8');
      writeFileSync(join(ws, 'scheduler.test.mjs'), DAG_TESTS_CODE, 'utf8');

      const adapter = new OpenAIAdapter({ timeoutMs: 120_000, maxRetries: 2 });
      const trackedLLM = new ChaosLLMClient({
        inner: adapter,
        maxTotalTokens: 180_000,
      });

      const tools = createWorkspaceTools({
        workspaceDir: ws,
        writableFiles: ['scheduler.mjs'],
        commandName: 'run_tests',
        commandDescription: '运行 node --test scheduler.test.mjs 执行完整自动化测试集。',
        commandArgs: ['--test', 'scheduler.test.mjs'],
      });

      let steeredCount = 0;
      const { runtime, logger } = createDefaultRuntime({
        llm: trackedLLM,
        weatherProvider: new MockWeatherProvider(),
        sessionsDir,
        memoryStoreOptions: { dbPath },
        extraTools: tools,
        maxSteps: 12,
        autoCompaction: {
          maxContextChars: 6000,
          keepRecentTurns: 2,
          llm: trackedLLM,
          timeoutMs: 90_000,
        },
      });
      const unsub = runtime.subscribeTrace((e) => {
        if (e.type === 'steered') steeredCount += 1;
      });

      try {
        runtime.createSession({
          id: 'dag-dev-1',
          userId: 'sys-eng',
          projectPath: '/eng/dag-scheduler',
          title: 'DAG并发调度器工程开发',
        });

        // 阶段 1：读规格和测试 -> 从零实现 scheduler.mjs -> 跑通全部 7 项测试
        const r1 = await runtime.chat(
          'dag-dev-1',
          [
            '请完成以下工程开发任务：',
            '1. 用 workspace_read 读取 SPEC.md 和 scheduler.test.mjs。',
            '2. 用 workspace_write 完整实现 scheduler.mjs（导出 CycleError 和 runDag）。',
            '3. 调用 run_tests 运行测试，若有失败项请自行定位修复直到 exitCode=0 全部通过。',
            '4. 通过后简短说明核心实现设计。',
          ].join('\n'),
        );
        expect(r1.status).toBe('completed');

        // 宿主侧独立验证阶段 1 的 7 项测试确实全绿
        const stage1Out = execFileSync(process.execPath, ['--test', 'scheduler.test.mjs'], {
          cwd: ws,
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect(stage1Out).toContain('pass 7');

        // 阶段 2：追加第 8 项优先级调度需求测试，在长文档生成途中用 CST-Pilot Steering 强打断改代码
        appendFileSync(join(ws, 'scheduler.test.mjs'), DAG_PRIORITY_TEST_APPEND, 'utf8');

        const sub2 = runtime.submit(
          'dag-dev-1',
          '请基于你刚写的 scheduler.mjs，撰写一份超过 1800 字的分布式工作流引擎演进综述与形式化正确性证明，不要调用工具。',
          'queue',
        );
        await new Promise<void>((r) => setTimeout(r, 180));
        runtime.steer(
          'dag-dev-1',
          '立刻停下写文档！紧急需求变更：我已在 scheduler.test.mjs 末尾追加了第 8 项优先级调度测试（ready 队列按 priority 降序启动，同优先级按声明顺序）。请先 workspace_read 看最新测试，再更新 scheduler.mjs 并用 run_tests 跑到全部 8 项测试通过！',
        );

        const r2 = await sub2.runPromise!;
        expect(r2.status).toBe('completed');
        expect(steeredCount).toBeGreaterThanOrEqual(1);

        // 宿主侧独立复跑全部 8 项测试验真
        const stage2Out = execFileSync(process.execPath, ['--test', 'scheduler.test.mjs'], {
          cwd: ws,
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect(stage2Out).toContain('pass 8');
        expect(stage2Out).toContain('fail 0');

        console.log(
          `[工程开发真实成绩] 阶段1(7/7) + Steering需求变更阶段2(8/8) 全部独立验真通过 | steered=${steeredCount} | calls=${trackedLLM.getStats().responsesApiCalls} | tokens=${trackedLLM.getStats().totalTokens}`,
        );

        const stats = trackedLLM.getStats();
        expect(stats.responsesApiCalls).toBeGreaterThanOrEqual(5);
        expect(stats.chatCompletionsCalls).toBe(0);
        expect(verifyMessageProtocol('dag-dev-1', runtime.getMessages('dag-dev-1'))).toEqual([]);
        expect(verifyRuntimeHealth(runtime, { sessionsDir, expectNoRunning: true })).toEqual({
          ok: true,
          checkedSessions: 1,
          issues: [],
        });
      } finally {
        unsub();
        runtime.dispose();
        logger.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
