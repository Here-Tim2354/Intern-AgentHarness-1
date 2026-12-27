import { Box, Text } from 'ink';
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
    <Box
      width={width}
      flexShrink={0}
      flexDirection="column"
      backgroundColor={THEME.panel}
      borderStyle="single"
      borderLeft
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={THEME.border}
      paddingX={1}
      paddingY={0}
    >
      {/* 会话列表 */}
      <Box justifyContent="space-between">
        <Text bold color={THEME.textSecondary}>
          会话
        </Text>
        <Text color={THEME.textMuted}>{sessions.length}</Text>
      </Box>
      <Box flexDirection="column" marginTop={0}>
        {sessions.slice(0, 4).map((s) => {
          const isCur = s.metadata.id === activeSessionId;
          return (
            <Box
              key={s.metadata.id}
              justifyContent="space-between"
              backgroundColor={isCur ? THEME.panelRaised : undefined}
            >
              <Text color={isCur ? THEME.text : THEME.textSecondary} bold={isCur}>
                <Text color={sessionStatusColor(s.metadata.status)}>●</Text>{' '}
                {clip(s.metadata.id, Math.max(8, inner - 7))}
              </Text>
              <Text color={THEME.textMuted}>{s.messageCount}条</Text>
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1} justifyContent="space-between">
        <Text bold color={THEME.textSecondary}>
          待办
        </Text>
        <Text color={THEME.textMuted}>
          {todos.filter((t) => !t.done).length}/{todos.length}
        </Text>
      </Box>
      <Box flexDirection="column">
        {todos.length === 0 ? (
          <Text color={THEME.textMuted}>暂无待办</Text>
        ) : (
          todos.slice(0, 5).map((item) => (
            <Text key={item.id} color={item.done ? THEME.textMuted : THEME.textSecondary}>
              <Text color={item.done ? THEME.ok : THEME.textMuted}>{item.done ? '✓' : '○'}</Text>{' '}
              {clip(item.title, inner - 2)}
            </Text>
          ))
        )}
      </Box>

      <Box marginTop={1} justifyContent="space-between">
        <Text bold color={THEME.textSecondary}>
          记忆
        </Text>
        <Text color={dreamState.dirty ? THEME.warn : THEME.textMuted}>
          {dreamState.dirty ? '待整理' : dreamIntervalMin > 0 ? `${dreamIntervalMin}m` : '手动'}
        </Text>
      </Box>
      <Box flexDirection="column">
        {memories.length === 0 ? (
          <Text color={THEME.textMuted}>当前作用域为空</Text>
        ) : (
          memories.slice(0, 4).map((m) => (
            <Text key={m.id} color={THEME.textSecondary}>
              <Text color={m.pinned ? THEME.accent : THEME.textMuted}>·</Text>{' '}
              {clip(m.title, inner - 2)}
            </Text>
          ))
        )}
      </Box>

      <Box marginTop={1} justifyContent="space-between">
        <Text bold color={THEME.textSecondary}>
          实时运行日志
        </Text>
        <Text color={THEME.textMuted}>
          {logCounts.warn > 0 ? `W${logCounts.warn} ` : ''}
          {logCounts.error > 0 ? `E${logCounts.error}` : `I${logCounts.info}`}
        </Text>
      </Box>
      <Box flexDirection="column">
        {recentLogs.length === 0 ? (
          <Text color={THEME.textMuted}>暂无运行事件</Text>
        ) : (
          recentLogs.slice(0, 5).map((entry) => (
            <Text key={entry.id} color={THEME.textSecondary}>
              <Text color={levelColor(entry.level)}>●</Text>{' '}
              <Text color={THEME.textMuted}>{entry.timestamp.slice(11, 16)}</Text>{' '}
              {clip(entry.message, Math.max(8, inner - 8))}
            </Text>
          ))
        )}
      </Box>
    </Box>
  );
}
