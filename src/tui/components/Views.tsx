import { Box, Text } from 'ink';
import type { SimulationProgress, SimulationReport } from '../../simulation/runner.js';
import type { TodoItem } from '../../tools/todo.js';
import type {
  LogEntry,
  LogLevel,
  MemoryDreamState,
  MemoryEntry,
  MemoryStatus,
  RuntimeSessionSnapshot,
  SessionTranscriptSummary,
} from '../../types/index.js';
import { QUICK_PROMPTS } from '../commands.js';
import { type ChatBlock, clip, padEndCols, renderBar } from '../text-utils.js';
import { levelColor, RAIL_BORDER, sessionStatusColor, THEME, THIN_RAIL_BORDER } from '../theme.js';

const WORDMARK = [
  '█▀▀█ █▀▀▀ █▀▀▀ █▄  █ ▀▀█▀▀   █  █ █▀▀█ █▀▀█ █▄  █ █▀▀▀ █▀▀▀ █▀▀▀',
  '█▄▄█ █ ▀█ █▀▀  █ █ █   █     █▄▄█ █▄▄█ █▄▄▀ █ █ █ █▀▀  ▀▀▀█ ▀▀▀█',
  '█  █ ▀▀▀▀ ▀▀▀▀ █  ▀█   ▀     █  █ █  █ █  █ █  ▀█ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
] as const;

export function ChatView(props: {
  blocks: readonly ChatBlock[];
  width: number;
  bodyHeight: number;
  scrollOffset: number;
  isBusy: boolean;
  spinnerFrame: string;
  showSidebar: boolean;
  recentLogs: readonly LogEntry[];
  logCounts: { debug: number; info: number; warn: number; error: number };
}) {
  const {
    blocks,
    width,
    bodyHeight,
    scrollOffset,
    isBusy,
    spinnerFrame,
    showSidebar,
    recentLogs,
    logCounts,
  } = props;

  // 窄屏自动隐藏侧栏时，对话页底部保留简洁的 3 行实时运行日志条
  const showCompactLogStrip = !showSidebar;
  const maxContentRows = Math.max(6, bodyHeight - (showCompactLogStrip ? 5 : 1));

  // 从末尾向前按预估行数取当前视口可见块
  const totalBlocks = blocks.length;
  const endIdx = Math.max(0, totalBlocks - scrollOffset);
  const visible: ChatBlock[] = [];
  let usedRows = 0;
  for (let i = endIdx - 1; i >= 0; i--) {
    const b = blocks[i]!;
    const estRows = b.kind === 'tool_group' ? 1 : Math.max(2, b.lines.length + 1) + 1;
    if (visible.length > 0 && usedRows + estRows > maxContentRows) {
      break;
    }
    visible.unshift(b);
    usedRows += estRows;
  }

  return (
    <Box flexDirection="column" flexGrow={1} justifyContent="space-between" paddingX={1}>
      {blocks.length === 0 ? (
        <Box flexDirection="column" flexGrow={1} justifyContent="center" paddingX={1}>
          {width >= 70 ? (
            <Box flexDirection="column" marginBottom={1}>
              {WORDMARK.map((line) => (
                <Text key={line} bold color={THEME.text}>
                  {line}
                </Text>
              ))}
            </Box>
          ) : (
            <Box marginBottom={1}>
              <Text bold color={THEME.text}>
                AgentHarness
              </Text>
            </Box>
          )}
          <Text color={THEME.textSecondary}>ReAct · Steering · SQLite Memory · Responses API</Text>
          <Box flexDirection="column" marginTop={1}>
            <Text color={THEME.textMuted}>
              快捷示例（输入文字直接发送，或按 Ctrl+P 打开命令面板）
            </Text>
            {QUICK_PROMPTS.map((q) => (
              <Box key={q.label} gap={2}>
                <Text color={THEME.accent}>{padEndCols(q.label, 14)}</Text>
                <Text color={THEME.textSecondary}>{clip(q.prompt, Math.max(16, width - 22))}</Text>
              </Box>
            ))}
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" flexGrow={1}>
          {scrollOffset > 0 && (
            <Box justifyContent="flex-end">
              <Text color={THEME.accent}>↑ 已向上滚动 {scrollOffset} 块 · PgDn 返回底部</Text>
            </Box>
          )}
          {visible.map((b) => {
            if (b.kind === 'user') {
              return (
                <Box
                  key={b.key}
                  flexDirection="column"
                  marginTop={1}
                  paddingLeft={1}
                  borderStyle={RAIL_BORDER}
                  borderLeft
                  borderTop={false}
                  borderRight={false}
                  borderBottom={false}
                  borderColor={THEME.accent}
                  backgroundColor={THEME.panel}
                >
                  <Text color={THEME.text}>{b.lines.join('\n')}</Text>
                </Box>
              );
            }

            if (b.kind === 'tool_group') {
              const dotColor =
                b.status === 'ok' ? THEME.ok : b.status === 'error' ? THEME.error : THEME.warn;
              const statusLabel = b.status === 'ok' ? 'OK' : b.status === 'error' ? 'ERR' : 'RUN';
              const innerBudget = Math.max(20, width - 6);
              const prefixWidth = b.toolName.length + statusLabel.length + 6;
              const remaining = Math.max(0, innerBudget - prefixWidth);
              const argsText =
                remaining >= 14 ? clip(b.argsPreview, Math.floor(remaining * 0.48)) : '';
              const resultBudget = Math.max(0, remaining - (argsText ? argsText.length + 4 : 0));
              const resultText = resultBudget >= 8 ? clip(b.resultPreview, resultBudget) : '';
              return (
                <Box
                  key={b.key}
                  paddingLeft={1}
                  borderStyle={THIN_RAIL_BORDER}
                  borderLeft
                  borderTop={false}
                  borderRight={false}
                  borderBottom={false}
                  borderColor={THEME.border}
                >
                  <Text color={THEME.textMuted} wrap="truncate-end">
                    <Text color={dotColor}>●</Text>{' '}
                    <Text color={THEME.textSecondary}>{b.toolName}</Text>
                    {argsText ? <Text color={THEME.textMuted}>({argsText})</Text> : null}
                    {'  '}
                    <Text color={dotColor}>{statusLabel}</Text>
                    {resultText ? `  ${resultText}` : ''}
                  </Text>
                </Box>
              );
            }

            if (b.kind === 'summary') {
              return (
                <Box
                  key={b.key}
                  flexDirection="column"
                  marginTop={1}
                  paddingLeft={1}
                  borderStyle={THIN_RAIL_BORDER}
                  borderLeft
                  borderTop={false}
                  borderRight={false}
                  borderBottom={false}
                  borderColor={THEME.borderFocus}
                >
                  <Text color={THEME.textMuted}>上下文摘要</Text>
                  <Text color={THEME.textSecondary}>{b.lines.join('\n')}</Text>
                </Box>
              );
            }

            return (
              <Box key={b.key} flexDirection="column" marginTop={1} paddingLeft={1}>
                <Box gap={1}>
                  <Text bold color={THEME.textSecondary}>
                    Agent
                  </Text>
                  {b.steered && <Text color={THEME.warn}>转向</Text>}
                </Box>
                <Text color={THEME.text}>{b.lines.join('\n')}</Text>
              </Box>
            );
          })}

          {isBusy && (
            <Box marginTop={1} paddingLeft={1}>
              <Text color={THEME.accent}>{spinnerFrame}</Text>
              <Text color={THEME.textSecondary}> 正在生成或执行工具…</Text>
            </Box>
          )}
        </Box>
      )}

      {showCompactLogStrip && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.border}>{'─'.repeat(Math.max(16, width - 2))}</Text>
          <Box justifyContent="space-between">
            <Text color={THEME.textMuted}>实时运行日志（/logs 查看全量）</Text>
            <Text color={THEME.textMuted}>
              I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
            </Text>
          </Box>
          {recentLogs.length === 0 ? (
            <Text color={THEME.textMuted}>暂无运行事件</Text>
          ) : (
            recentLogs.slice(0, 3).map((entry) => (
              <Text key={entry.id} color={THEME.textSecondary}>
                <Text color={THEME.textMuted}>{entry.timestamp.slice(11, 19)}</Text>{' '}
                <Text color={levelColor(entry.level)}>●</Text>{' '}
                <Text color={THEME.textMuted}>{clip(entry.category, 14)}</Text>{' '}
                {clip(entry.message, Math.max(16, width - 32))}
              </Text>
            ))
          )}
        </Box>
      )}
    </Box>
  );
}

export function LogsView(props: {
  entries: readonly LogEntry[];
  logFilter: LogLevel | 'all';
  logCounts: { debug: number; info: number; warn: number; error: number };
  logFile?: string;
  width: number;
  bodyHeight: number;
  scrollOffset: number;
}) {
  const { entries, logFilter, logCounts, logFile, width, bodyHeight, scrollOffset } = props;
  const rows = Math.max(6, bodyHeight - 4);
  const start = Math.max(0, Math.min(scrollOffset, Math.max(0, entries.length - rows)));
  const visible = entries.slice(start, start + rows);
  const rule = '─'.repeat(Math.max(16, width - 2));

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Box justifyContent="space-between">
        <Text color={THEME.text}>
          日志筛选 <Text color={THEME.accent}>{logFilter}</Text>
          <Text color={THEME.textMuted}> /logs all|debug|info|warn|error</Text>
        </Text>
        <Text color={THEME.textMuted}>
          D:{logCounts.debug} I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
          {logFile ? ` · ${clip(logFile, 24)}` : ' · 内存'}
        </Text>
      </Box>
      <Text color={THEME.border}>{rule}</Text>

      <Box>
        <Text color={THEME.textMuted}>
          {padEndCols('时间', 12)} {padEndCols('级别', 6)} {padEndCols('分类', 16)}{' '}
          {padEndCols('会话', 12)} 内容
        </Text>
      </Box>

      {visible.length === 0 ? (
        <Box paddingY={1}>
          <Text color={THEME.textMuted}>当前筛选条件下暂无日志</Text>
        </Box>
      ) : (
        visible.map((entry) => (
          <Box key={entry.id}>
            <Text color={THEME.textMuted}>{padEndCols(entry.timestamp.slice(11, 23), 12)} </Text>
            <Text color={levelColor(entry.level)}>{padEndCols(entry.level.toUpperCase(), 6)} </Text>
            <Text color={THEME.textSecondary}>{padEndCols(entry.category, 16)} </Text>
            <Text color={THEME.textMuted}>{padEndCols(entry.sessionId ?? '-', 12)} </Text>
            <Text color={THEME.text}>
              {clip(
                entry.durationMs !== undefined
                  ? `${entry.message} (${entry.durationMs}ms)`
                  : entry.message,
                Math.max(16, width - 54),
              )}
            </Text>
          </Box>
        ))
      )}
    </Box>
  );
}

export function SessionsView(props: {
  sessions: readonly RuntimeSessionSnapshot[];
  activeSessionId: string;
  todos: readonly TodoItem[];
  sessionsDir?: string;
  width: number;
}) {
  const { sessions, activeSessionId, todos, sessionsDir, width } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Box justifyContent="space-between">
        <Text bold color={THEME.text}>
          会话列表（{sessions.length}）
        </Text>
        <Text color={THEME.textMuted}>持久化 {sessionsDir ?? '内存'}</Text>
      </Box>
      <Text color={THEME.border}>{rule}</Text>

      <Box>
        <Text color={THEME.textMuted}>
          {'  '}
          {padEndCols('ID', 14)} {padEndCols('标题', 18)} {padEndCols('状态', 9)}{' '}
          {padEndCols('消息', 6)} {padEndCols('待办', 7)} 排队 / 摘要
        </Text>
      </Box>

      {sessions.map((s) => {
        const isCur = s.metadata.id === activeSessionId;
        const td = s.resources.todo as { count?: number; pendingCount?: number } | undefined;
        return (
          <Box key={s.metadata.id} backgroundColor={isCur ? THEME.panelRaised : undefined}>
            <Text color={isCur ? THEME.accent : THEME.textMuted}>{isCur ? '┃ ' : '  '}</Text>
            <Text bold={isCur} color={isCur ? THEME.text : THEME.textSecondary}>
              {padEndCols(s.metadata.id, 14)}{' '}
            </Text>
            <Text color={THEME.text}>{padEndCols(s.metadata.title, 18)} </Text>
            <Text color={sessionStatusColor(s.metadata.status)}>
              {padEndCols(s.metadata.status, 9)}{' '}
            </Text>
            <Text color={THEME.textSecondary}>{padEndCols(String(s.messageCount), 6)} </Text>
            <Text color={THEME.textSecondary}>
              {padEndCols(`${td?.pendingCount ?? 0}/${td?.count ?? 0}`, 7)}{' '}
            </Text>
            <Text color={THEME.textMuted}>
              {s.queuedFollowUps} / {s.hasCompactionSummary ? '有' : '无'}
            </Text>
          </Box>
        );
      })}

      <Box marginTop={1} flexDirection="column">
        <Text color={THEME.border}>{rule}</Text>
        <Text bold color={THEME.text}>
          当前会话待办（{activeSessionId}）
        </Text>
        {todos.length === 0 ? (
          <Text color={THEME.textMuted}>暂无待办</Text>
        ) : (
          todos.map((item) => (
            <Text key={item.id} color={item.done ? THEME.textMuted : THEME.text}>
              <Text color={item.done ? THEME.ok : THEME.textMuted}>{item.done ? '✓' : '○'}</Text> #
              {item.id} {clip(item.title, Math.max(20, width - 10))}
            </Text>
          ))
        )}
      </Box>
    </Box>
  );
}

export function MemoryView(props: {
  memories: readonly MemoryEntry[];
  memFilter: MemoryStatus | 'all';
  dreamState: MemoryDreamState;
  transcripts: readonly SessionTranscriptSummary[];
  dbPath: string;
  width: number;
  bodyHeight: number;
}) {
  const { memories, memFilter, dreamState, transcripts, dbPath, width, bodyHeight } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));
  const memLimit = Math.max(4, Math.min(12, bodyHeight - 10));

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Box justifyContent="space-between">
        <Text color={THEME.text}>
          记忆筛选 <Text color={THEME.accent}>{memFilter}</Text>
          <Text color={THEME.textMuted}> /memories active|archived|superseded|all</Text>
        </Text>
        <Text color={THEME.textMuted}>
          {dbPath} · {dreamState.dirty ? '待整理' : '已整洁'}
          {dreamState.lastDreamAt ? ` · 上次 ${dreamState.lastDreamAt.slice(11, 19)}` : ''}
        </Text>
      </Box>
      <Text color={THEME.border}>{rule}</Text>

      <Box>
        <Text color={THEME.textMuted}>
          {padEndCols('ID', 9)} {padEndCols('作用域', 16)} {padEndCols('状态', 11)}{' '}
          {padEndCols('重要/命中', 10)} 标题
        </Text>
      </Box>

      {memories.length === 0 ? (
        <Box paddingY={1}>
          <Text color={THEME.textMuted}>当前筛选条件下暂无记忆条目</Text>
        </Box>
      ) : (
        memories.slice(0, memLimit).map((m) => (
          <Box key={m.id}>
            <Text color={THEME.accent}>{padEndCols(m.id, 9)} </Text>
            <Text color={THEME.textSecondary}>
              {padEndCols(`${m.kind}/${m.projectPath ? 'proj' : 'global'}`, 16)}{' '}
            </Text>
            <Text color={m.status === 'active' ? THEME.ok : THEME.textMuted}>
              {padEndCols(m.status, 11)}{' '}
            </Text>
            <Text color={THEME.textMuted}>
              {padEndCols(`${m.importance} / ${m.accessCount}`, 10)}{' '}
            </Text>
            <Text color={THEME.text}>
              {m.pinned ? '[置顶] ' : ''}
              {clip(m.title, Math.max(16, width - 52))}
            </Text>
          </Box>
        ))
      )}

      <Box marginTop={1} flexDirection="column">
        <Text color={THEME.border}>{rule}</Text>
        <Text bold color={THEME.text}>
          可检索历史会话（{transcripts.length}）
        </Text>
        {transcripts.length === 0 ? (
          <Text color={THEME.textMuted}>暂无历史会话</Text>
        ) : (
          transcripts.slice(0, 4).map((t) => (
            <Text key={t.sessionId} color={THEME.textSecondary}>
              {padEndCols(t.sessionId, 14)} {padEndCols(t.title, 18)}{' '}
              <Text color={THEME.textMuted}>
                {t.messageCount} 条
                {t.lastUserMessage ? ` · ${clip(t.lastUserMessage, Math.max(12, width - 48))}` : ''}
              </Text>
            </Text>
          ))
        )}
      </Box>
    </Box>
  );
}

export function SimView(props: {
  simRunning: boolean;
  simProgress?: SimulationProgress;
  simReport?: SimulationReport;
  spinnerFrame: string;
  width: number;
}) {
  const { simRunning, simProgress, simReport, spinnerFrame, width } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));
  const barWidth = Math.max(16, Math.min(40, width - 32));

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Box justifyContent="space-between">
        <Text bold color={THEME.text}>
          离线并发模拟压测
        </Text>
        <Text color={THEME.textMuted}>/sim [会话数] [每会话轮数] [并发数]</Text>
      </Box>
      <Text color={THEME.border}>{rule}</Text>

      {simRunning &&
        simProgress &&
        (() => {
          const bar = renderBar(simProgress.completedTurns, simProgress.totalTurns, barWidth);
          return (
            <Box flexDirection="column" marginTop={1}>
              <Text color={THEME.text}>
                <Text color={THEME.accent}>{spinnerFrame}</Text> {simProgress.phase}{' '}
                <Text color={THEME.accent}>{bar.filled}</Text>
                <Text color={THEME.border}>{bar.empty}</Text> {bar.percent}% (
                {simProgress.completedTurns}/{simProgress.totalTurns})
              </Text>
              <Text color={THEME.textSecondary}>
                会话 {simProgress.completedSessions}/{simProgress.totalSessions} · 工具调用{' '}
                {simProgress.toolCallCount} · Steering {simProgress.steeredCount}
              </Text>
            </Box>
          );
        })()}

      {!simRunning && !simReport && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.textSecondary}>尚未运行压测</Text>
          <Text color={THEME.textMuted}>
            输入 /sim 8 4 4 启动 8 会话 × 4 轮并发压测（覆盖工具链、Steering、压缩与记忆整理）
          </Text>
        </Box>
      )}

      {simReport && (
        <Box flexDirection="column" marginTop={1}>
          <Box gap={4}>
            <Box width={30}>
              <Text color={THEME.textSecondary}>
                总耗时 <Text color={THEME.text}>{simReport.durationMs} ms</Text>
              </Text>
            </Box>
            <Text color={THEME.textSecondary}>
              吞吐 <Text color={THEME.text}>{simReport.throughputTurnsPerSec} turns/s</Text>
            </Text>
          </Box>
          <Box gap={4}>
            <Box width={30}>
              <Text color={THEME.textSecondary}>
                轮次{' '}
                <Text color={THEME.text}>
                  {simReport.completedTurns}/{simReport.totalTurns}
                </Text>
                （失败 {simReport.failedTurns}）
              </Text>
            </Box>
            <Text color={THEME.textSecondary}>
              平均 / P95{' '}
              <Text color={THEME.text}>
                {simReport.avgTurnLatencyMs} / {simReport.p95TurnLatencyMs} ms
              </Text>
            </Text>
          </Box>
          <Box gap={4}>
            <Box width={30}>
              <Text color={THEME.textSecondary}>
                工具调用 <Text color={THEME.text}>{simReport.toolCallCount}</Text>
                （失败 {simReport.toolErrorCount}）
              </Text>
            </Box>
            <Text color={THEME.textSecondary}>
              Steering <Text color={THEME.text}>{simReport.steeredCount}</Text> · 压缩{' '}
              <Text color={THEME.text}>{simReport.compactionCount}</Text> · 整理{' '}
              <Text color={THEME.text}>{simReport.dreamCount}</Text>
            </Text>
          </Box>
          <Box gap={4}>
            <Box width={30}>
              <Text color={THEME.textSecondary}>
                活跃记忆 <Text color={THEME.text}>{simReport.activeMemoryCount}</Text>
              </Text>
            </Box>
            <Text color={THEME.textSecondary}>
              1-to-1 一致性{' '}
              <Text color={simReport.consistencyOk ? THEME.ok : THEME.error}>
                {simReport.consistencyOk ? 'OK' : `FAIL (${simReport.consistencyIssues.length})`}
              </Text>
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={THEME.textMuted}>
              日志分布 D:{simReport.logCountsByLevel.debug} I:{simReport.logCountsByLevel.info} W:
              {simReport.logCountsByLevel.warn} E:{simReport.logCountsByLevel.error}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
