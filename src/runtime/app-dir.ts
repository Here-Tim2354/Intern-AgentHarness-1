import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { type OpenAIApiMode, parseOpenAIApiMode, type ReasoningEffort } from '../llm/client.js';
import { isValidLogLevel } from '../logging/sinks.js';
import type { LogLevel } from '../types/index.js';

export const DEFAULT_APP_DIR_NAME = 'app';

export interface AppConfig {
  userId: string;
  projectPath?: string;
  apiMode: OpenAIApiMode;
  model?: string;
  baseURL?: string;
  reasoningEffort?: ReasoningEffort;
  maxSteps: number;
  dreamIntervalMin: number;
  logLevel: LogLevel;
  pwsh: boolean;
  /** 相对于 appDir 的路径，也可填绝对路径或 ':memory:' */
  memoryDb: string;
  /** 相对于 appDir 的目录路径，也可填绝对路径 */
  sessionsDir: string;
  /** 相对于 appDir 的文件路径，也可填绝对路径 */
  todosFile: string;
  /** 相对于 appDir 的文件路径，也可填绝对路径 */
  logFile: string;
}

export interface AppDirPaths {
  appDir: string;
  configFile: string;
  memoryDb: string;
  sessionsDir: string;
  todosFile: string;
  logsDir: string;
  logFile: string;
}

export const DEFAULT_APP_CONFIG: AppConfig = {
  userId: 'default',
  apiMode: 'auto',
  maxSteps: 8,
  dreamIntervalMin: 30,
  logLevel: 'info',
  pwsh: true,
  memoryDb: 'memory.sqlite',
  sessionsDir: 'sessions',
  todosFile: 'todos.json',
  logFile: 'logs/app.jsonl',
};

function parseReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (
    clean === 'off' ||
    clean === 'low' ||
    clean === 'medium' ||
    clean === 'high' ||
    clean === 'max'
  ) {
    return clean;
  }
  return undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  return clean ? clean : undefined;
}

function sanitizeAppConfig(raw: Record<string, unknown>, base: AppConfig): AppConfig {
  const apiModeRaw = typeof raw.apiMode === 'string' ? parseOpenAIApiMode(raw.apiMode) : undefined;
  const logLevelRaw =
    typeof raw.logLevel === 'string' && isValidLogLevel(raw.logLevel.trim().toLowerCase())
      ? (raw.logLevel.trim().toLowerCase() as LogLevel)
      : undefined;
  const maxSteps =
    typeof raw.maxSteps === 'number' && Number.isFinite(raw.maxSteps) && raw.maxSteps > 0
      ? Math.floor(raw.maxSteps)
      : base.maxSteps;
  const dreamIntervalMin =
    typeof raw.dreamIntervalMin === 'number' &&
    Number.isFinite(raw.dreamIntervalMin) &&
    raw.dreamIntervalMin >= 0
      ? Math.floor(raw.dreamIntervalMin)
      : base.dreamIntervalMin;

  const projectPath = 'projectPath' in raw ? readNonEmptyString(raw.projectPath) : base.projectPath;
  const model = 'model' in raw ? readNonEmptyString(raw.model) : base.model;
  const baseURL = 'baseURL' in raw ? readNonEmptyString(raw.baseURL) : base.baseURL;
  const reasoningEffort =
    'reasoningEffort' in raw ? parseReasoningEffort(raw.reasoningEffort) : base.reasoningEffort;

  const result: AppConfig = {
    userId: readNonEmptyString(raw.userId) ?? base.userId,
    ...(projectPath ? { projectPath } : {}),
    apiMode: apiModeRaw ?? base.apiMode,
    ...(model ? { model } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    maxSteps,
    dreamIntervalMin,
    logLevel: logLevelRaw ?? base.logLevel,
    pwsh: typeof raw.pwsh === 'boolean' ? raw.pwsh : base.pwsh,
    memoryDb: readNonEmptyString(raw.memoryDb) ?? base.memoryDb,
    sessionsDir: readNonEmptyString(raw.sessionsDir) ?? base.sessionsDir,
    todosFile: readNonEmptyString(raw.todosFile) ?? base.todosFile,
    logFile: readNonEmptyString(raw.logFile) ?? base.logFile,
  };
  return result;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function resolveEntryPath(appDir: string, entry: string): string {
  const clean = entry.trim();
  return isAbsolute(clean) ? clean : resolve(appDir, clean);
}

export function resolveAppDir(appDir?: string): string {
  const candidate =
    appDir?.trim() ||
    process.env.AGENT_APP_DIR?.trim() ||
    join(process.cwd(), DEFAULT_APP_DIR_NAME);
  return resolve(candidate);
}

export function resolveAppPaths(appDir: string, config: Partial<AppConfig> = {}): AppDirPaths {
  const root = resolve(appDir);
  const merged = sanitizeAppConfig(config as Record<string, unknown>, DEFAULT_APP_CONFIG);
  const memoryDb =
    merged.memoryDb === ':memory:' ? ':memory:' : resolveEntryPath(root, merged.memoryDb);
  const sessionsDir = resolveEntryPath(root, merged.sessionsDir);
  const todosFile = resolveEntryPath(root, merged.todosFile);
  const logFile = resolveEntryPath(root, merged.logFile);
  return {
    appDir: root,
    configFile: join(root, 'config.json'),
    memoryDb,
    sessionsDir,
    todosFile,
    logsDir: dirname(logFile),
    logFile,
  };
}

export function loadAppConfig(appDir: string): AppConfig {
  const configFile = join(resolve(appDir), 'config.json');
  if (!existsSync(configFile)) {
    return { ...DEFAULT_APP_CONFIG };
  }
  const rawText = readFileSync(configFile, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `配置文件 "${configFile}" 解析失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件 "${configFile}" 顶层必须是 JSON 对象`);
  }
  return sanitizeAppConfig(parsed as Record<string, unknown>, DEFAULT_APP_CONFIG);
}

export function saveAppConfig(appDir: string, patch: Partial<AppConfig>): AppConfig {
  const root = resolve(appDir);
  const current = loadAppConfig(root);
  const next = sanitizeAppConfig(patch as Record<string, unknown>, current);
  writeJsonAtomic(join(root, 'config.json'), next);
  return next;
}

export function ensureAppDir(appDir?: string): { config: AppConfig; paths: AppDirPaths } {
  const root = resolveAppDir(appDir);
  const configFile = join(root, 'config.json');
  mkdirSync(root, { recursive: true });

  const config = loadAppConfig(root);
  if (!existsSync(configFile)) {
    writeJsonAtomic(configFile, config);
  }

  const paths = resolveAppPaths(root, config);
  mkdirSync(paths.sessionsDir, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });
  mkdirSync(dirname(paths.todosFile), { recursive: true });
  if (paths.memoryDb !== ':memory:') {
    mkdirSync(dirname(paths.memoryDb), { recursive: true });
  }

  return { config, paths };
}
