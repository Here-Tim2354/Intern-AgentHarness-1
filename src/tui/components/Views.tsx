import type { ScrollBoxRenderable } from '@opentui/core';
import type { RefObject } from 'react';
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
import { type ChatBlock, clip, displayWidth, padEndCols, wrapText } from '../text-utils.js';
import { levelColor, sessionStatusColor, THEME } from '../theme.js';
import { MarkdownView, useMarkdownStyle } from './MarkdownView.js';

export function ChatView(props: {
  blocks: readonly ChatBlock[];
  width: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  isBusy: boolean;
  streamingText?: string;
  streamingReasoning?: string;
  spinnerFrame: string;
  showSidebar: boolean;
  showDetails: boolean;
  isBlockExpanded: (key: string) => boolean;
  onToggleBlock: (key: string) => void;
  onToggleAllDetails: () => void;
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
    showDetails,
    isBlockExpanded,
    onToggleBlock,
    onToggleAllDetails,
    recentLogs,
    logCounts,
  } = props;
  const showCompactLogStrip = !showSidebar;
  const rule = '─'.repeat(Math.max(16, width - 2));
  const markdownStyle = useMarkdownStyle();
  const streamReasoningLines = streamingReasoning
    ? wrapText(streamingReasoning, Math.max(20, width - 8))
    : [];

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
          <text fg={THEME.textSecondary}>多会话对话 · 待办 · 长期记忆 · 本地工具</text>
          <box flexDirection="column" marginTop={1}>
            <text fg={THEME.textMuted}>试试这样问（直接输入发送，或按 Ctrl+P 打开命令面板）</text>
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

              if (b.kind === 'thought') {
                const expanded = isBlockExpanded(b.key);
                return (
                  <box
                    key={b.key}
                    flexDirection="column"
                    marginTop={1}
                    paddingLeft={1}
                    border={['left']}
                    borderStyle="single"
                    borderColor={expanded ? THEME.borderFocus : THEME.border}
                    width="100%"
                  >
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      width="100%"
                      onMouseDown={() => onToggleBlock(b.key)}
                    >
                      <text fg={THEME.textMuted} truncate>
                        <span fg={THEME.borderFocus}>{expanded ? '▼' : '▶'}</span> 思考过程
                        {!expanded && b.preview ? `  ${b.preview}` : ''}
                      </text>
                      {expanded ? <text fg={THEME.textMuted}>收起</text> : null}
                    </box>
                    {expanded ? (
                      <text fg={THEME.textSecondary} selectable wrapMode="word">
                        {b.lines.join('\n')}
                      </text>
                    ) : null}
                  </box>
                );
              }

              if (b.kind === 'tool_group') {
                const expanded = isBlockExpanded(b.key);
                const dotColor =
                  b.status === 'ok' ? THEME.ok : b.status === 'error' ? THEME.error : THEME.warn;
                const statusLabel =
                  b.status === 'ok' ? '完成' : b.status === 'error' ? '失败' : '进行中';

                if (expanded) {
                  const detailWidth = Math.max(20, width - 8);
                  const argsLines = wrapText(b.rawArgs, detailWidth);
                  const resultLines = wrapText(b.fullResult, detailWidth);
                  return (
                    <box
                      key={b.key}
                      flexDirection="column"
                      paddingLeft={1}
                      paddingRight={1}
                      border={['left']}
                      borderStyle="single"
                      borderColor={THEME.borderFocus}
                      backgroundColor={THEME.panel}
                      width="100%"
                    >
                      <box
                        flexDirection="row"
                        justifyContent="space-between"
                        width="100%"
                        onMouseDown={() => onToggleBlock(b.key)}
                      >
                        <text fg={THEME.textSecondary} truncate>
                          <span fg={THEME.borderFocus}>▼</span> <span fg={dotColor}>●</span>{' '}
                          <b>{b.toolName}</b> <span fg={dotColor}>{statusLabel}</span>
                        </text>
                        <text fg={THEME.textMuted}>点击收起</text>
                      </box>
                      <text fg={THEME.textMuted}>参数</text>
                      <text fg={THEME.textSecondary} selectable wrapMode="char">
                        {argsLines.join('\n')}
                      </text>
                      <text fg={THEME.textMuted}>结果</text>
                      <text fg={THEME.text} selectable wrapMode="char">
                        {resultLines.join('\n')}
                      </text>
                    </box>
                  );
                }

                const innerBudget = Math.max(20, width - 8);
                const prefixWidth = b.toolName.length + displayWidth(statusLabel) + 8;
                const remaining = Math.max(0, innerBudget - prefixWidth);
                const argsText =
                  remaining >= 14 ? clip(b.argsPreview, Math.floor(remaining * 0.44)) : '';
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
                    onMouseDown={() => onToggleBlock(b.key)}
                  >
                    <text fg={THEME.textMuted} truncate>
                      <span fg={THEME.borderFocus}>▶</span> <span fg={dotColor}>●</span>{' '}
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
                const collapsible = b.lines.length > 3;
                const expanded = !collapsible || isBlockExpanded(b.key);
                const visibleLines = expanded ? b.lines : b.lines.slice(0, 3);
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
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      width="100%"
                      onMouseDown={collapsible ? () => onToggleBlock(b.key) : undefined}
                    >
                      <text fg={THEME.textMuted}>
                        {collapsible ? `${expanded ? '▼' : '▶'} ` : ''}对话摘要
                        {collapsible && !expanded ? `（共 ${b.lines.length} 行，点击展开）` : ''}
                      </text>
                      {collapsible && expanded ? <text fg={THEME.textMuted}>收起</text> : null}
                    </box>
                    {expanded ? (
                      <MarkdownView
                        content={b.rawContent}
                        syntaxStyle={markdownStyle}
                        fg={THEME.textSecondary}
                      />
                    ) : (
                      <text fg={THEME.textSecondary} selectable wrapMode="word">
                        {visibleLines.join('\n')}
                      </text>
                    )}
                  </box>
                );
              }

              return (
                <box key={b.key} flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
                  <box flexDirection="row" gap={1}>
                    <text fg={THEME.textSecondary}>
                      <b>Agent</b>
                    </text>
                    {b.steered ? <text fg={THEME.warn}>已改向</text> : null}
                  </box>
                  <MarkdownView content={b.rawContent} syntaxStyle={markdownStyle} />
                </box>
              );
            })}

            {streamingText ? (
              <box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
                {streamingReasoning ? (
                  showDetails ? (
                    <box
                      flexDirection="column"
                      paddingLeft={1}
                      border={['left']}
                      borderStyle="single"
                      borderColor={THEME.borderFocus}
                      width="100%"
                    >
                      <box
                        flexDirection="row"
                        justifyContent="space-between"
                        width="100%"
                        onMouseDown={onToggleAllDetails}
                      >
                        <text fg={THEME.textMuted}>
                          <span fg={THEME.borderFocus}>▼</span> 思考过程
                        </text>
                        <text fg={THEME.textMuted}>Ctrl+O 收起</text>
                      </box>
                      <text fg={THEME.textSecondary} selectable wrapMode="char">
                        {streamReasoningLines.join('\n')}
                      </text>
                    </box>
                  ) : (
                    <box flexDirection="row" width="100%" onMouseDown={onToggleAllDetails}>
                      <text fg={THEME.textMuted} truncate>
                        <span fg={THEME.borderFocus}>▶</span> 思考：
                        {clip(streamingReasoning, Math.max(16, width - 22))}（Ctrl+O 展开）
                      </text>
                    </box>
                  )
                ) : null}
                <box flexDirection="row" gap={1}>
                  <text fg={THEME.accent}>{spinnerFrame}</text>
                  <text fg={THEME.textSecondary}>
                    <b>Agent</b>
                  </text>
                </box>
                <MarkdownView content={streamingText} syntaxStyle={markdownStyle} streaming />
              </box>
            ) : isBusy ? (
              streamingReasoning && showDetails ? (
                <box
                  flexDirection="column"
                  marginTop={1}
                  paddingLeft={1}
                  border={['left']}
                  borderStyle="single"
                  borderColor={THEME.borderFocus}
                  width="100%"
                >
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    width="100%"
                    onMouseDown={onToggleAllDetails}
                  >
                    <text fg={THEME.textMuted}>
                      <span fg={THEME.accent}>{spinnerFrame}</span>{' '}
                      <span fg={THEME.borderFocus}>▼</span> 思考过程
                    </text>
                    <text fg={THEME.textMuted}>Ctrl+O 收起</text>
                  </box>
                  <text fg={THEME.textSecondary} selectable wrapMode="char">
                    {streamReasoningLines.join('\n')}
                  </text>
                </box>
              ) : (
                <box
                  flexDirection="row"
                  marginTop={1}
                  paddingLeft={1}
                  onMouseDown={streamingReasoning ? onToggleAllDetails : undefined}
                >
                  <text fg={THEME.accent}>{spinnerFrame}</text>
                  <text fg={THEME.textSecondary} truncate>
                    {streamingReasoning
                      ? ` ▶ 思考：${clip(streamingReasoning, Math.max(16, width - 26))}（Ctrl+O 展开）`
                      : ' 正在思考…'}
                  </text>
                </box>
              )
            ) : null}
          </box>
        </scrollbox>
      )}

      {showCompactLogStrip && (
        <box flexDirection="column" marginTop={1} flexShrink={0} width="100%">
          <text fg={THEME.border}>{rule}</text>
          <box flexDirection="row" justifyContent="space-between" width="100%">
            <text fg={THEME.textMuted}>最近动态（/logs 查看详情）</text>
            <text fg={THEME.textMuted}>
              信息:{logCounts.info} 警告:{logCounts.warn} 错误:{logCounts.error}
            </text>
          </box>
          {recentLogs.length === 0 ? (
            <text fg={THEME.textMuted}>暂无动态</text>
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
          {logFile ? ` · ${clip(logFile, 24)}` : ' · 临时内存'}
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
  selectedIndex: number;
  selectedSessionId: string;
  todos: readonly TodoItem[];
  sessionsDir?: string;
  width: number;
  onSelectSession: (index: number) => void;
  onEnterSession: (sessionId: string) => void;
}) {
  const {
    sessions,
    activeSessionId,
    selectedIndex,
    selectedSessionId,
    todos,
    sessionsDir,
    width,
    onSelectSession,
    onEnterSession,
  } = props;
  const rule = '─'.repeat(Math.max(16, width - 2));

  const formatSessionStatus = (status: 'idle' | 'running' | 'closed'): string =>
    status === 'running' ? '回复中' : status === 'closed' ? '已归档' : '就绪';

  return (
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          <b>会话列表（{sessions.length}）</b>
          <span fg={THEME.textMuted}> ↑↓ 选择 · Enter 进入 · 点击切换</span>
        </text>
        <text fg={THEME.textMuted}>
          {sessionsDir ? `本地目录 ${clip(sessionsDir, 28)}` : '临时内存'}
        </text>
      </box>
      <text fg={THEME.border}>{rule}</text>
      <text fg={THEME.textMuted}>
        {'  '}
        {padEndCols('ID', 14)} {padEndCols('标题', 18)} {padEndCols('状态', 9)}{' '}
        {padEndCols('消息', 6)} {padEndCols('待办', 7)} 待发 / 摘要
      </text>

      <scrollbox flexGrow={1} scrollY>
        <box flexDirection="column" width="100%">
          {sessions.map((s, idx) => {
            const isCur = s.metadata.id === activeSessionId;
            const isSelected = idx === selectedIndex;
            const td = s.resources.todo as { count?: number; pendingCount?: number } | undefined;
            return (
              <box
                key={s.metadata.id}
                width="100%"
                backgroundColor={isSelected ? THEME.panelRaised : undefined}
                onMouseDown={() => {
                  onSelectSession(idx);
                  onEnterSession(s.metadata.id);
                }}
              >
                <text fg={isSelected || isCur ? THEME.text : THEME.textSecondary} truncate>
                  <span fg={isSelected ? THEME.accent : isCur ? THEME.ok : THEME.textMuted}>
                    {isSelected ? '▸ ' : isCur ? '● ' : '  '}
                  </span>
                  {padEndCols(s.metadata.id, 14)}{' '}
                  {padEndCols(isCur ? `${s.metadata.title} [当前]` : s.metadata.title, 18)}{' '}
                  <span fg={sessionStatusColor(s.metadata.status)}>
                    {padEndCols(formatSessionStatus(s.metadata.status), 9)}{' '}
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
              <b>
                {selectedSessionId === activeSessionId ? '当前会话待办' : '选中会话待办'}（
                {selectedSessionId}）
              </b>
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

  const formatMemStatus = (status: MemoryStatus | 'all'): string =>
    status === 'active'
      ? '有效'
      : status === 'archived'
        ? '已归档'
        : status === 'superseded'
          ? '已替换'
          : '全部';

  return (
    <box flexDirection="column" flexGrow={1} paddingX={1}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          记忆筛选 <span fg={THEME.accent}>{formatMemStatus(memFilter)}</span>
          <span fg={THEME.textMuted}> /memories active|archived|superseded|all</span>
        </text>
        <text fg={THEME.textMuted}>
          {dbPath === ':memory:' ? '临时内存' : clip(dbPath, 24)} ·{' '}
          {dreamState.dirty ? '待整理' : '已整理'}
          {dreamState.lastDreamAt ? ` · 上次 ${dreamState.lastDreamAt.slice(11, 19)}` : ''}
        </text>
      </box>
      <text fg={THEME.border}>{rule}</text>
      <text fg={THEME.textMuted}>
        {padEndCols('ID', 9)} {padEndCols('类型 / 范围', 14)} {padEndCols('状态', 9)}{' '}
        {padEndCols('重要/引用', 10)} 标题
      </text>

      <scrollbox flexGrow={1} scrollY>
        <box flexDirection="column" width="100%">
          {memories.length === 0 ? (
            <text fg={THEME.textMuted}>当前筛选条件下暂无记忆</text>
          ) : (
            memories.map((m) => (
              <text key={m.id} fg={THEME.text} truncate>
                <span fg={THEME.accent}>{padEndCols(m.id, 9)} </span>
                <span fg={THEME.textSecondary}>
                  {padEndCols(
                    `${m.kind === 'semantic' ? '事实' : '事件'} / ${m.projectPath ? '项目' : '全局'}`,
                    14,
                  )}{' '}
                </span>
                <span fg={m.status === 'active' ? THEME.ok : THEME.textMuted}>
                  {padEndCols(formatMemStatus(m.status), 9)}{' '}
                </span>
                <span fg={THEME.textMuted}>
                  {padEndCols(`${m.importance} / ${m.accessCount}`, 10)}{' '}
                </span>
                {m.pinned ? '[置顶] ' : ''}
                {clip(m.title, Math.max(16, width - 48))}
              </text>
            ))
          )}

          <box marginTop={1} flexDirection="column" width="100%">
            <text fg={THEME.border}>{rule}</text>
            <text fg={THEME.text}>
              <b>历史对话（{transcripts.length}）</b>
            </text>
            {transcripts.length === 0 ? (
              <text fg={THEME.textMuted}>暂无历史对话</text>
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
