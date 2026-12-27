import type { ScrollBoxRenderable } from '@opentui/core';
import type { RefObject } from 'react';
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
import { type ChatBlock, clip, padEndCols, renderBar, wrapText } from '../text-utils.js';
import { levelColor, sessionStatusColor, THEME } from '../theme.js';

export function ChatView(props: {
  blocks: readonly ChatBlock[];
  width: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  isBusy: boolean;
  streamingText?: string;
  streamingReasoning?: string;
  spinnerFrame: string;
  showSidebar: boolean;
  recentLogs: readonly LogEntry[];
  logCounts: { debug: number; info: number; warn: number; error: number };
}) {
  const {
    blocks,
    width,
    scrollRef,
    isBusy,
    streamingText = '',
    streamingReasoning = '',
    spinnerFrame,
    showSidebar,
    recentLogs,
    logCounts,
  } = props;
  const showCompactLogStrip = !showSidebar;
  const rule = '─'.repeat(Math.max(16, width - 2));
  const streamLines = streamingText ? wrapText(streamingText, Math.max(20, width - 8)) : [];

  return (
    <box flexDirection="column" flexGrow={1} justifyContent="space-between" paddingX={1}>
      {blocks.length === 0 && !streamingText && !isBusy ? (
        <box flexDirection="column" flexGrow={1} justifyContent="center" paddingX={1} gap={1}>
          {width >= 78 ? (
            <ascii-font text="AGENT HARNESS" font="tiny" color={THEME.text} />
          ) : (
            <text fg={THEME.text}>
              <b>AgentHarness</b>
            </text>
          )}
          <text fg={THEME.textSecondary}>ReAct · Steering · SQLite Memory · Responses API</text>
          <box flexDirection="column" marginTop={1}>
            <text fg={THEME.textMuted}>快捷示例（输入文字直接发送，或按 Ctrl+P 打开命令面板）</text>
            {QUICK_PROMPTS.map((q) => (
              <box key={q.label} flexDirection="row" gap={2}>
                <text fg={THEME.accent}>{padEndCols(q.label, 14)}</text>
                <text fg={THEME.textSecondary} truncate>
                  {clip(q.prompt, Math.max(16, width - 22))}
                </text>
              </box>
            ))}
          </box>
        </box>
      ) : (
        <scrollbox
          ref={scrollRef}
          flexGrow={1}
          stickyScroll
          stickyStart="bottom"
          scrollY
          scrollbarOptions={{
            trackOptions: {
              foregroundColor: THEME.borderFocus,
              backgroundColor: THEME.bg,
            },
          }}
        >
          <box flexDirection="column" width="100%" paddingBottom={1}>
            {blocks.map((b) => {
              if (b.kind === 'user') {
                return (
                  <box
                    key={b.key}
                    flexDirection="column"
                    marginTop={1}
                    paddingLeft={1}
                    paddingRight={1}
                    border={['left']}
                    borderStyle="heavy"
                    borderColor={THEME.accent}
                    backgroundColor={THEME.panel}
                    width="100%"
                  >
                    <text fg={THEME.text} selectable wrapMode="word">
                      {b.lines.join('\n')}
                    </text>
                  </box>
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
                  remaining >= 14 ? clip(b.argsPreview, Math.floor(remaining * 0.46)) : '';
                const resultBudget = Math.max(0, remaining - (argsText ? argsText.length + 4 : 0));
                const resultText = resultBudget >= 8 ? clip(b.resultPreview, resultBudget) : '';
                return (
                  <box
                    key={b.key}
                    paddingLeft={1}
                    border={['left']}
                    borderStyle="single"
                    borderColor={THEME.border}
                    width="100%"
                  >
                    <text fg={THEME.textMuted} truncate>
                      <span fg={dotColor}>●</span>{' '}
                      <span fg={THEME.textSecondary}>{b.toolName}</span>
                      {argsText ? <span fg={THEME.textMuted}>({argsText})</span> : null}
                      {'  '}
                      <span fg={dotColor}>{statusLabel}</span>
                      {resultText ? `  ${resultText}` : ''}
                    </text>
                  </box>
                );
              }

              if (b.kind === 'summary') {
                return (
                  <box
                    key={b.key}
                    flexDirection="column"
                    marginTop={1}
                    paddingLeft={1}
                    border={['left']}
                    borderStyle="single"
                    borderColor={THEME.borderFocus}
                    width="100%"
                  >
                    <text fg={THEME.textMuted}>上下文摘要</text>
                    <text fg={THEME.textSecondary} selectable wrapMode="word">
                      {b.lines.join('\n')}
                    </text>
                  </box>
                );
              }

              return (
                <box key={b.key} flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
                  <box flexDirection="row" gap={1}>
                    <text fg={THEME.textSecondary}>
                      <b>Agent</b>
                    </text>
                    {b.steered ? <text fg={THEME.warn}>转向</text> : null}
                  </box>
                  <text fg={THEME.text} selectable wrapMode="word">
                    {b.lines.join('\n')}
                  </text>
                </box>
              );
            })}

            {streamingText ? (
              <box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
                <box flexDirection="row" gap={1}>
                  <text fg={THEME.accent}>{spinnerFrame}</text>
                  <text fg={THEME.textSecondary}>
                    <b>Agent</b>
                  </text>
                  {streamingReasoning ? (
                    <text fg={THEME.textMuted} truncate>
                      {clip(streamingReasoning, Math.max(16, width - 22))}
                    </text>
                  ) : null}
                </box>
                <text fg={THEME.text} selectable wrapMode="char">
                  {streamLines.join('\n')}
                  <span fg={THEME.accent}>▏</span>
                </text>
              </box>
            ) : isBusy ? (
              <box flexDirection="row" marginTop={1} paddingLeft={1}>
                <text fg={THEME.accent}>{spinnerFrame}</text>
                <text fg={THEME.textSecondary}>
                  {streamingReasoning
                    ? ` 思考中：${clip(streamingReasoning, Math.max(16, width - 16))}`
                    : ' 正在生成或执行工具…'}
                </text>
              </box>
            ) : null}
          </box>
        </scrollbox>
      )}

      {showCompactLogStrip && (
        <box flexDirection="column" marginTop={1} flexShrink={0} width="100%">
          <text fg={THEME.border}>{rule}</text>
          <box flexDirection="row" justifyContent="space-between" width="100%">
            <text fg={THEME.textMuted}>实时运行日志（/logs 查看全量）</text>
            <text fg={THEME.textMuted}>
              I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
            </text>
          </box>
          {recentLogs.length === 0 ? (
            <text fg={THEME.textMuted}>暂无运行事件</text>
          ) : (
            recentLogs.slice(0, 3).map((entry) => (
              <text key={entry.id} fg={THEME.textSecondary} truncate>
                <span fg={THEME.textMuted}>{entry.timestamp.slice(11, 19)}</span>{' '}
                <span fg={levelColor(entry.level)}>●</span>{' '}
                <span fg={THEME.textMuted}>{clip(entry.category, 14)}</span>{' '}
                {clip(entry.message, Math.max(16, width - 32))}
              </text>
            ))
          )}
        </box>
      )}
    </box>
  );
}

export function LogsView(props: {
  entries: readonly LogEntry[];
  logFilter: LogLevel | 'all';
  logCounts: { debug: number; info: number; warn: number; error: number };
  logFile?: string;
  width: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
}) {
  const { entries, logFilter, logCounts, logFile, width, scrollRef } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));

  return (
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          日志筛选 <span fg={THEME.accent}>{logFilter}</span>
          <span fg={THEME.textMuted}> /logs all|debug|info|warn|error</span>
        </text>
        <text fg={THEME.textMuted}>
          D:{logCounts.debug} I:{logCounts.info} W:{logCounts.warn} E:{logCounts.error}
          {logFile ? ` · ${clip(logFile, 24)}` : ' · 内存'}
        </text>
      </box>
      <text fg={THEME.border}>{rule}</text>
      <text fg={THEME.textMuted}>
        {padEndCols('时间', 12)} {padEndCols('级别', 6)} {padEndCols('分类', 16)}{' '}
        {padEndCols('会话', 12)} 内容
      </text>

      <scrollbox ref={scrollRef} flexGrow={1} scrollY>
        <box flexDirection="column" width="100%">
          {entries.length === 0 ? (
            <text fg={THEME.textMuted}>当前筛选条件下暂无日志</text>
          ) : (
            entries.map((entry) => (
              <text key={entry.id} fg={THEME.text} truncate>
                <span fg={THEME.textMuted}>{padEndCols(entry.timestamp.slice(11, 23), 12)} </span>
                <span fg={levelColor(entry.level)}>
                  {padEndCols(entry.level.toUpperCase(), 6)}{' '}
                </span>
                <span fg={THEME.textSecondary}>{padEndCols(entry.category, 16)} </span>
                <span fg={THEME.textMuted}>{padEndCols(entry.sessionId ?? '-', 12)} </span>
                {clip(
                  entry.durationMs !== undefined
                    ? `${entry.message} (${entry.durationMs}ms)`
                    : entry.message,
                  Math.max(16, width - 54),
                )}
              </text>
            ))
          )}
        </box>
      </scrollbox>
    </box>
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
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          <b>会话列表（{sessions.length}）</b>
        </text>
        <text fg={THEME.textMuted}>持久化 {sessionsDir ?? '内存'}</text>
      </box>
      <text fg={THEME.border}>{rule}</text>
      <text fg={THEME.textMuted}>
        {'  '}
        {padEndCols('ID', 14)} {padEndCols('标题', 18)} {padEndCols('状态', 9)}{' '}
        {padEndCols('消息', 6)} {padEndCols('待办', 7)} 排队 / 摘要
      </text>

      <scrollbox flexGrow={1} scrollY>
        <box flexDirection="column" width="100%">
          {sessions.map((s) => {
            const isCur = s.metadata.id === activeSessionId;
            const td = s.resources.todo as { count?: number; pendingCount?: number } | undefined;
            return (
              <box
                key={s.metadata.id}
                width="100%"
                backgroundColor={isCur ? THEME.panelRaised : undefined}
              >
                <text fg={isCur ? THEME.text : THEME.textSecondary} truncate>
                  <span fg={isCur ? THEME.accent : THEME.textMuted}>{isCur ? '┃ ' : '  '}</span>
                  {padEndCols(s.metadata.id, 14)} {padEndCols(s.metadata.title, 18)}{' '}
                  <span fg={sessionStatusColor(s.metadata.status)}>
                    {padEndCols(s.metadata.status, 9)}{' '}
                  </span>
                  {padEndCols(String(s.messageCount), 6)}{' '}
                  {padEndCols(`${td?.pendingCount ?? 0}/${td?.count ?? 0}`, 7)}{' '}
                  <span fg={THEME.textMuted}>
                    {s.queuedFollowUps} / {s.hasCompactionSummary ? '有' : '无'}
                  </span>
                </text>
              </box>
            );
          })}

          <box marginTop={1} flexDirection="column" width="100%">
            <text fg={THEME.border}>{rule}</text>
            <text fg={THEME.text}>
              <b>当前会话待办（{activeSessionId}）</b>
            </text>
            {todos.length === 0 ? (
              <text fg={THEME.textMuted}>暂无待办</text>
            ) : (
              todos.map((item) => (
                <text key={item.id} fg={item.done ? THEME.textMuted : THEME.text} truncate>
                  <span fg={item.done ? THEME.ok : THEME.textMuted}>{item.done ? '✓' : '○'}</span> #
                  {item.id} {clip(item.title, Math.max(20, width - 10))}
                </text>
              ))
            )}
          </box>
        </box>
      </scrollbox>
    </box>
  );
}

export function MemoryView(props: {
  memories: readonly MemoryEntry[];
  memFilter: MemoryStatus | 'all';
  dreamState: MemoryDreamState;
  transcripts: readonly SessionTranscriptSummary[];
  dbPath: string;
  width: number;
}) {
  const { memories, memFilter, dreamState, transcripts, dbPath, width } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));

  return (
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          记忆筛选 <span fg={THEME.accent}>{memFilter}</span>
          <span fg={THEME.textMuted}> /memories active|archived|superseded|all</span>
        </text>
        <text fg={THEME.textMuted}>
          {dbPath} · {dreamState.dirty ? '待整理' : '已整洁'}
          {dreamState.lastDreamAt ? ` · 上次 ${dreamState.lastDreamAt.slice(11, 19)}` : ''}
        </text>
      </box>
      <text fg={THEME.border}>{rule}</text>
      <text fg={THEME.textMuted}>
        {padEndCols('ID', 9)} {padEndCols('作用域', 16)} {padEndCols('状态', 11)}{' '}
        {padEndCols('重要/命中', 10)} 标题
      </text>

      <scrollbox flexGrow={1} scrollY>
        <box flexDirection="column" width="100%">
          {memories.length === 0 ? (
            <text fg={THEME.textMuted}>当前筛选条件下暂无记忆条目</text>
          ) : (
            memories.map((m) => (
              <text key={m.id} fg={THEME.text} truncate>
                <span fg={THEME.accent}>{padEndCols(m.id, 9)} </span>
                <span fg={THEME.textSecondary}>
                  {padEndCols(`${m.kind}/${m.projectPath ? 'proj' : 'global'}`, 16)}{' '}
                </span>
                <span fg={m.status === 'active' ? THEME.ok : THEME.textMuted}>
                  {padEndCols(m.status, 11)}{' '}
                </span>
                <span fg={THEME.textMuted}>
                  {padEndCols(`${m.importance} / ${m.accessCount}`, 10)}{' '}
                </span>
                {m.pinned ? '[置顶] ' : ''}
                {clip(m.title, Math.max(16, width - 52))}
              </text>
            ))
          )}

          <box marginTop={1} flexDirection="column" width="100%">
            <text fg={THEME.border}>{rule}</text>
            <text fg={THEME.text}>
              <b>可检索历史会话（{transcripts.length}）</b>
            </text>
            {transcripts.length === 0 ? (
              <text fg={THEME.textMuted}>暂无历史会话</text>
            ) : (
              transcripts.map((t) => (
                <text key={t.sessionId} fg={THEME.textSecondary} truncate>
                  {padEndCols(t.sessionId, 14)} {padEndCols(t.title, 18)}{' '}
                  <span fg={THEME.textMuted}>
                    {t.messageCount} 条
                    {t.lastUserMessage
                      ? ` · ${clip(t.lastUserMessage, Math.max(12, width - 48))}`
                      : ''}
                  </span>
                </text>
              ))
            )}
          </box>
        </box>
      </scrollbox>
    </box>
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
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          <b>离线并发模拟压测</b>
        </text>
        <text fg={THEME.textMuted}>/sim [会话数] [每会话轮数] [并发数]</text>
      </box>
      <text fg={THEME.border}>{rule}</text>

      {simRunning &&
        simProgress &&
        (() => {
          const bar = renderBar(simProgress.completedTurns, simProgress.totalTurns, barWidth);
          return (
            <box flexDirection="column" marginTop={1}>
              <text fg={THEME.text}>
                <span fg={THEME.accent}>{spinnerFrame}</span> {simProgress.phase}{' '}
                <span fg={THEME.accent}>{bar.filled}</span>
                <span fg={THEME.border}>{bar.empty}</span> {bar.percent}% (
                {simProgress.completedTurns}/{simProgress.totalTurns})
              </text>
              <text fg={THEME.textSecondary}>
                会话 {simProgress.completedSessions}/{simProgress.totalSessions} · 工具调用{' '}
                {simProgress.toolCallCount} · Steering {simProgress.steeredCount}
              </text>
            </box>
          );
        })()}

      {!simRunning && !simReport && (
        <box flexDirection="column" marginTop={1}>
          <text fg={THEME.textSecondary}>尚未运行压测</text>
          <text fg={THEME.textMuted}>
            输入 /sim 8 4 4 启动 8 会话 × 4 轮并发压测（覆盖工具链、Steering、压缩与记忆整理）
          </text>
        </box>
      )}

      {simReport && (
        <box flexDirection="column" marginTop={1}>
          <box flexDirection="row" gap={4}>
            <box width={30}>
              <text fg={THEME.textSecondary}>
                总耗时 <span fg={THEME.text}>{simReport.durationMs} ms</span>
              </text>
            </box>
            <text fg={THEME.textSecondary}>
              吞吐 <span fg={THEME.text}>{simReport.throughputTurnsPerSec} turns/s</span>
            </text>
          </box>
          <box flexDirection="row" gap={4}>
            <box width={30}>
              <text fg={THEME.textSecondary}>
                轮次{' '}
                <span fg={THEME.text}>
                  {simReport.completedTurns}/{simReport.totalTurns}
                </span>
                （失败 {simReport.failedTurns}）
              </text>
            </box>
            <text fg={THEME.textSecondary}>
              平均 / P95{' '}
              <span fg={THEME.text}>
                {simReport.avgTurnLatencyMs} / {simReport.p95TurnLatencyMs} ms
              </span>
            </text>
          </box>
          <box flexDirection="row" gap={4}>
            <box width={30}>
              <text fg={THEME.textSecondary}>
                工具调用 <span fg={THEME.text}>{simReport.toolCallCount}</span>（失败{' '}
                {simReport.toolErrorCount}）
              </text>
            </box>
            <text fg={THEME.textSecondary}>
              Steering <span fg={THEME.text}>{simReport.steeredCount}</span> · 压缩{' '}
              <span fg={THEME.text}>{simReport.compactionCount}</span> · 整理{' '}
              <span fg={THEME.text}>{simReport.dreamCount}</span>
            </text>
          </box>
          <box flexDirection="row" gap={4}>
            <box width={30}>
              <text fg={THEME.textSecondary}>
                活跃记忆 <span fg={THEME.text}>{simReport.activeMemoryCount}</span>
              </text>
            </box>
            <text fg={THEME.textSecondary}>
              1-to-1 一致性{' '}
              <span fg={simReport.consistencyOk ? THEME.ok : THEME.error}>
                {simReport.consistencyOk ? 'OK' : `FAIL (${simReport.consistencyIssues.length})`}
              </span>
            </text>
          </box>
          <box marginTop={1}>
            <text fg={THEME.textMuted}>
              日志分布 D:{simReport.logCountsByLevel.debug} I:{simReport.logCountsByLevel.info} W:
              {simReport.logCountsByLevel.warn} E:{simReport.logCountsByLevel.error}
            </text>
          </box>
        </box>
      )}
    </box>
  );
}
