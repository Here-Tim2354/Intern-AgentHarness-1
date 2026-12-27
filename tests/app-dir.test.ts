import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultRuntime,
  DEFAULT_APP_CONFIG,
  ensureAppDir,
  loadAppConfig,
  MockWeatherProvider,
  resolveAppDir,
  SimulationLLMClient,
  saveAppConfig,
  TodoStore,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('app/ 持久化配置目录', () => {
  it('ensureAppDir 初始化默认 config.json 及子目录且不覆盖已有配置', () => {
    const appDir = join(makeTempDir('harness-app-'), 'app');
    const first = ensureAppDir(appDir);

    expect(existsSync(first.paths.configFile)).toBe(true);
    expect(existsSync(first.paths.sessionsDir)).toBe(true);
    expect(existsSync(first.paths.logsDir)).toBe(true);
    expect(first.config).toEqual(DEFAULT_APP_CONFIG);

    const saved = saveAppConfig(appDir, {
      userId: 'tim',
      maxSteps: 12,
      logLevel: 'debug',
      pwsh: false,
      reasoningEffort: 'high',
    });
    expect(saved.userId).toBe('tim');
    expect(saved.maxSteps).toBe(12);

    const second = ensureAppDir(appDir);
    expect(second.config.userId).toBe('tim');
    expect(second.config.maxSteps).toBe(12);
    expect(second.config.logLevel).toBe('debug');
    expect(second.config.pwsh).toBe(false);
    expect(second.config.reasoningEffort).toBe('high');
  });

  it('saveAppConfig 仅写入非密钥白名单字段，loadAppConfig 拒绝损坏 JSON', () => {
    const appDir = makeTempDir('harness-app-sanitize-');
    saveAppConfig(appDir, {
      userId: 'alice',
      model: 'gpt-4o-mini',
      ...({ apiKey: 'fake-key-should-not-persist', OPENAI_API_KEY: 'fake-env-value' } as object),
    });

    const raw = readFileSync(join(appDir, 'config.json'), 'utf8');
    expect(raw).not.toContain('fake-key-should-not-persist');
    expect(raw).not.toContain('fake-env-value');
    expect(raw).not.toContain('apiKey');
    expect(loadAppConfig(appDir).userId).toBe('alice');

    writeFileSync(join(appDir, 'config.json'), '{broken', 'utf8');
    expect(() => loadAppConfig(appDir)).toThrow(/解析失败/);
  });

  it('resolveAppDir 支持显式参数与 AGENT_APP_DIR 优先级', () => {
    const prev = process.env.AGENT_APP_DIR;
    const envDir = makeTempDir('harness-app-env-');
    const argDir = makeTempDir('harness-app-arg-');
    try {
      process.env.AGENT_APP_DIR = envDir;
      expect(resolveAppDir()).toBe(envDir);
      expect(resolveAppDir(argDir)).toBe(argDir);
    } finally {
      if (prev === undefined) {
        delete process.env.AGENT_APP_DIR;
      } else {
        process.env.AGENT_APP_DIR = prev;
      }
    }
  });

  it('TodoStore 落盘后可跨实例恢复条目、完成状态与已关闭状态', () => {
    const todosFile = join(makeTempDir('harness-todos-'), 'todos.json');
    const store1 = new TodoStore({ filePath: todosFile });
    store1.createForSession('win-1');
    const added = store1.add('win-1', '检查持久化配置');
    store1.complete('win-1', added.id);
    store1.add('win-1', '补写文档');
    store1.createForSession('win-closed');
    store1.closeForSession('win-closed');

    const store2 = new TodoStore({ filePath: todosFile });
    expect(store2.listSessionIds().sort()).toEqual(['win-1', 'win-closed']);
    const restoredItems = store2.list('win-1');
    expect(restoredItems).toHaveLength(2);
    expect(restoredItems[0]?.done).toBe(true);
    expect(restoredItems[1]?.done).toBe(false);
    expect(store2.getSessionState('win-closed')).toBe('closed');
    const nextItem = store2.add('win-1', '继续新增');
    expect(nextItem.id).toBe(3);
  });

  it('createDefaultRuntime({ appDir }) 完整落盘会话、待办、记忆与日志并在重启后恢复', async () => {
    const appDir = join(makeTempDir('harness-app-rt-'), 'app');
    const first = createDefaultRuntime({
      appDir,
      llm: new SimulationLLMClient({ latencyMs: 0 }),
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });

    first.runtime.createSession({ id: 'win-1', userId: 'u1', title: '持久化窗口' });
    await first.runtime.chat('win-1', '记住我的开发偏好：主力使用 TypeScript 和 pnpm');
    first.todoStore.add('win-1', '验证重启恢复');
    first.runtime.dispose();
    first.logger.close();

    expect(existsSync(join(appDir, 'config.json'))).toBe(true);
    expect(existsSync(join(appDir, 'sessions', 'win-1.jsonl'))).toBe(true);
    expect(existsSync(join(appDir, 'memory.sqlite'))).toBe(true);
    expect(existsSync(join(appDir, 'todos.json'))).toBe(true);
    expect(existsSync(join(appDir, 'logs', 'app.jsonl'))).toBe(true);

    const second = createDefaultRuntime({
      appDir,
      llm: new SimulationLLMClient({ latencyMs: 0 }),
      weatherProvider: new MockWeatherProvider(),
      pwsh: false,
    });
    try {
      expect(second.runtime.hasSession('win-1')).toBe(true);
      expect(second.runtime.getMessages('win-1').length).toBeGreaterThanOrEqual(3);
      expect(second.todoStore.list('win-1').map((t) => t.title)).toEqual(['验证重启恢复']);
      expect(
        second.memoryStore.list({ userId: 'u1', scope: 'all', status: 'active' }).length,
      ).toBeGreaterThan(0);
      expect(second.runtime.verifyConsistency().ok).toBe(true);
    } finally {
      second.runtime.dispose();
      second.logger.close();
    }
  });
});
