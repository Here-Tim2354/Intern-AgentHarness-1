import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Tool } from '../types/index.js';

export const PWSH_SAFETY_PROMPT = [
  '使用 pwsh 工具执行 PowerShell 命令时遵守以下安全规则：',
  '1. 执行前先确认当前目录、目标路径与影响范围，优先用只读命令查看状态、列表和文件内容。',
  '2. 遇到删除、覆盖、清空、重置、强推、修改系统配置或终止进程等不可逆操作时（例如 Remove-Item -Recurse -Force、rm -rf、Clear-Content、git reset --hard、git clean -fd、git push --force、Stop-Process、修改注册表或系统环境变量），先向用户说明命令与影响范围，取得确认后再执行。',
  '3. 临时脚本和验证产物统一写入当前工作目录或 E:\\tmp\\<YYYY-MM-DD>\\，不改动用户主目录、系统目录或其他无关仓库。',
  '4. 不读取、不打印 .env、API Key、Token 或其他凭据内容。',
  '5. 优先使用 PowerShell 原生命令，避免把外部文本直接拼接进可执行脚本，也不执行远程下载即运行管道（如 irm ... | iex）。',
].join('\n');

export interface PwshToolOptions {
  /** 指定 PowerShell 可执行文件路径，默认 'pwsh' */
  shellPath?: string;
  /** 默认工作目录；若未传则优先使用会话 projectPath，其次 process.cwd() */
  defaultCwd?: string;
  /** 可选工作目录边界；配置后 cwd 必须位于该目录下 */
  allowedRoot?: string;
  /** 单条命令默认超时时间（毫秒），默认 30000 */
  defaultTimeoutMs?: number;
  /** 采集的 stdout/stderr 总字符上限，默认 12000 */
  maxOutputChars?: number;
  /** 是否跳过内置破坏性命令拦截，默认 false */
  allowDestructive?: boolean;
}

interface DestructiveRule {
  label: string;
  pattern: RegExp;
}

const DESTRUCTIVE_RULES: readonly DestructiveRule[] = [
  {
    label: '磁盘格式化或分区变更',
    pattern:
      /\b(?:Format-Volume|Clear-Disk|Remove-Partition|Initialize-Disk|diskpart|bcdedit)\b|\bcipher\s+\/w\b/i,
  },
  {
    label: '系统关机、重启或执行策略变更',
    pattern: /\b(?:Stop-Computer|Restart-Computer|Set-ExecutionPolicy)\b/i,
  },
  {
    label: '删除注册表项或属性',
    pattern:
      /\bRemove-ItemProperty\b|\breg\s+delete\b|\bRemove-Item\b[\s\S]*\b(?:HKLM|HKCU|Registry):/i,
  },
  {
    label: '递归强制删除文件或目录',
    pattern:
      /\bRemove-Item\b(?=[\s\S]*-(?:Recurse|r)\b)(?=[\s\S]*-(?:Force|fo)\b)|\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b|\b(?:rd|rmdir)\s+\/s\b|\bdel\s+\/[sqf]/i,
  },
  {
    label: '清空文件内容',
    pattern: /\bClear-Content\b/i,
  },
  {
    label: '强制终止进程',
    pattern: /\bStop-Process\b[\s\S]*-Force\b/i,
  },
  {
    label: '破坏性 Git 操作（hard reset / clean / force push / 强删分支）',
    pattern:
      /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*[fdx]|branch\s+-D\b|push\b[\s\S]*(?:--force(?:-with-lease)?|\s-f\b))/i,
  },
  {
    label: '远程下载直接管道执行脚本',
    pattern:
      /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest|curl|wget)\b[\s\S]*\|\s*(?:iex|Invoke-Expression|pwsh|powershell|sh|bash)\b/i,
  },
  {
    label: '清空持久化环境变量',
    pattern: /\[Environment\]::SetEnvironmentVariable\s*\([\s\S]*,\s*(?:\$null|''|"")/i,
  },
];

export function detectDestructivePwshCommand(command: string): string | null {
  const normalized = command.trim();
  for (const rule of DESTRUCTIVE_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.label;
    }
  }
  return null;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (!pid) {
    fallbackKill();
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      fallbackKill();
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    fallbackKill();
  }
}

export function createPwshTool(options: PwshToolOptions = {}): Tool {
  const shellPath = options.shellPath ?? 'pwsh';
  const defaultTimeoutMs = Math.max(1000, Math.min(120_000, options.defaultTimeoutMs ?? 30_000));
  const maxOutputChars = Math.max(1000, options.maxOutputChars ?? 12_000);
  const allowDestructive = Boolean(options.allowDestructive);

  return {
    name: 'pwsh',
    description: [
      '通过 PowerShell 7（pwsh）执行命令行操作并返回 exitCode、stdout 与 stderr。',
      PWSH_SAFETY_PROMPT,
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要执行的 PowerShell 命令文本',
        },
        cwd: {
          type: 'string',
          description: '可选工作目录路径，缺省使用当前项目目录或进程工作目录',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 120_000,
          description: '可选超时时间（毫秒，范围 1000-120000）',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const command = String(args.command ?? '').trim();
      if (!command) {
        throw new Error('command 不能为空');
      }

      if (!allowDestructive) {
        const hit = detectDestructivePwshCommand(command);
        if (hit) {
          throw new Error(
            `已拦截高风险命令（${hit}）。请先向用户说明具体命令和影响范围，取得确认后再执行。`,
          );
        }
      }

      const rawCwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? args.cwd.trim()
          : (context.projectPath ?? options.defaultCwd ?? process.cwd());
      const resolvedCwd = resolve(rawCwd);

      if (options.allowedRoot && !isWithinRoot(resolvedCwd, options.allowedRoot)) {
        throw new Error(`工作目录 "${resolvedCwd}" 超出允许范围 "${resolve(options.allowedRoot)}"`);
      }

      const timeoutMs =
        typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
          ? Math.max(1000, Math.min(120_000, Math.floor(args.timeoutMs)))
          : defaultTimeoutMs;

      const wrappedCommand = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ${command}`;

      return await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
        const startedAt = Date.now();
        let stdout = '';
        let stderr = '';
        let totalChars = 0;
        let truncated = false;
        let timedOut = false;
        let aborted = false;
        let settled = false;

        const child = spawn(
          shellPath,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrappedCommand],
          {
            cwd: resolvedCwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32',
          },
        );

        const appendOutput = (target: 'stdout' | 'stderr', chunk: Buffer) => {
          const text = chunk.toString('utf8');
          const remain = maxOutputChars - totalChars;
          if (remain <= 0) {
            truncated = true;
            return;
          }
          const slice = text.length > remain ? text.slice(0, remain) : text;
          if (slice.length < text.length) {
            truncated = true;
          }
          if (target === 'stdout') {
            stdout += slice;
          } else {
            stderr += slice;
          }
          totalChars += slice.length;
        };

        child.stdout?.on('data', (chunk: Buffer) => appendOutput('stdout', chunk));
        child.stderr?.on('data', (chunk: Buffer) => appendOutput('stderr', chunk));

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child.pid, () => child.kill('SIGKILL'));
        }, timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          aborted = true;
          killProcessTree(child.pid, () => child.kill('SIGKILL'));
        };

        if (context.signal) {
          if (context.signal.aborted) {
            onAbort();
          } else {
            context.signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        const cleanup = () => {
          clearTimeout(timer);
          context.signal?.removeEventListener('abort', onAbort);
        };

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(new Error(`启动 ${shellPath} 失败: ${err.message}`));
        });

        child.on('close', (exitCode) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise({
            command,
            cwd: resolvedCwd,
            exitCode,
            timedOut,
            aborted,
            truncated,
            durationMs: Date.now() - startedAt,
            stdout: stdout.trimEnd(),
            stderr: stderr.trimEnd(),
          });
        });
      });
    },
  };
}
