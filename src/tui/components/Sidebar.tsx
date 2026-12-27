import type { TodoItem } from '../../tools/todo.js';
import type {
  LogEntry,
  MemoryDreamState,
  MemoryEntry,
  RuntimeSessionSnapshot,
} from '../../types/index.js';
import { clip } from '../text-utils.js';
import { levelColor, sessionStatusColor, THEME } from '../theme.js';

export interface SidebarProps {
  width: number;
  sessions: readonly RuntimeSessionSnapshot[];
  activeSessionId: string;
  todos: readonly TodoItem[];
  memories: readonly MemoryEntry[];
  dreamState: MemoryDreamState;
  recentLogs: readonly LogEntry[];
  logCounts: { debug: number; info: number; warn: number; error: number };
  dreamIntervalMin: number;
}

export function Sidebar(props: SidebarProps) {
  const {
    width,
    sessions,
    activeSessionId,
    todos,
    memories,
    dreamState,
    recentLogs,
    logCounts,
    dreamIntervalMin,
  } = props;
  const inner = Math.max(18, width - 3);

  return (
    <box
      width={width}
      flexShrink={0}
      flexDirection="column"
      backgroundColor={THEME.panel}
      border={['left']}
      borderStyle="single"
      borderColor={THEME.border}
      paddingX={1}
      paddingTop={1}
      gap={0}
    >
      {/* 会话列表 */}
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.textSecondary}>
          <b>会话</b>
        </text>
        <text fg={THEME.textMuted}>{String(sessions.length)}</text>
      </box>
      <box flexDirection="column" width="100%">
        {sessions.slice(0, 4).map((s) => {
          const isCur = s.metadata.id === activeSessionId;
          return (
            <box
              key={s.metadata.id}
              flexDirection="row"
              justifyContent="space-between"
              width="100%"
              backgroundColor={isCur ? THEME.panelRaised : undefined}
            >
              <text fg={isCur ? THEME.text : THEME.textSecondary} truncate>
                <span fg={sessionStatusColor(s.metadata.status)}>●</span>{' '}
                {clip(s.metadata.id, Math.max(8, inner - 7))}
              </text>
              <text fg={THEME.textMuted}>{s.messageCount}条</text>
            </box>
          );
        })}
      </box>

      {/* 待办清单 */}
      <box flexDirection="row" marginTop={1} justifyContent="space-between" width="100%">
        <text fg={THEME.textSecondary}>
          <b>待办</b>
        </text>
        <text fg={THEME.textMuted}>
          {todos.filter((t) => !t.done).length}/{todos.length}
        </text>
      </box>
      <box flexDirection="column" width="100%">
        {todos.length === 0 ? (
          <text fg={THEME.textMuted}>暂无待办</text>
        ) : (
          todos.slice(0, 5).map((item) => (
            <text key={item.id} fg={item.done ? THEME.textMuted : THEME.textSecondary} truncate>
              <span fg={item.done ? THEME.ok : THEME.textMuted}>{item.done ? '✓' : '○'}</span>{' '}
              {clip(item.title, inner - 2)}
            </text>
          ))
        )}
      </box>

      {/* 长期记忆 */}
      <box flexDirection="row" marginTop={1} justifyContent="space-between" width="100%">
        <text fg={THEME.textSecondary}>
          <b>记忆</b>
        </text>
        <text fg={dreamState.dirty ? THEME.warn : THEME.textMuted}>
          {dreamState.dirty ? '待整理' : dreamIntervalMin > 0 ? `${dreamIntervalMin}m` : '手动'}
        </text>
      </box>
      <box flexDirection="column" width="100%">
        {memories.length === 0 ? (
          <text fg={THEME.textMuted}>当前作用域为空</text>
        ) : (
          memories.slice(0, 4).map((m) => (
            <text key={m.id} fg={THEME.textSecondary} truncate>
              <span fg={m.pinned ? THEME.accent : THEME.textMuted}>·</span>{' '}
              {clip(m.title, inner - 2)}
            </text>
          ))
        )}
      </box>

      {/* 实时运行日志 */}
      <box flexDirection="row" marginTop={1} justifyContent="space-between" width="100%">
        <text fg={THEME.textSecondary}>
          <b>实时运行日志</b>
        </text>
        <text fg={THEME.textMuted}>
          {logCounts.warn > 0 ? `W${logCounts.warn} ` : ''}
          {logCounts.error > 0 ? `E${logCounts.error}` : `I${logCounts.info}`}
        </text>
      </box>
      <box flexDirection="column" width="100%">
        {recentLogs.length === 0 ? (
          <text fg={THEME.textMuted}>暂无运行事件</text>
        ) : (
          recentLogs.slice(0, 5).map((entry) => (
            <text key={entry.id} fg={THEME.textSecondary} truncate>
              <span fg={levelColor(entry.level)}>●</span>{' '}
              <span fg={THEME.textMuted}>{entry.timestamp.slice(11, 16)}</span>{' '}
              {clip(entry.message, Math.max(8, inner - 8))}
            </text>
          ))
        )}
      </box>
    </box>
  );
}
