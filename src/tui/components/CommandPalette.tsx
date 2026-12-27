import { Box, Text } from 'ink';
import type { CommandItem } from '../commands.js';
import { clip, padEndCols } from '../text-utils.js';
import { ROUND_PANEL_BORDER, THEME } from '../theme.js';

export interface CommandPaletteProps {
  query: string;
  items: readonly CommandItem[];
  selectedIndex: number;
  termWidth: number;
  termHeight: number;
}

export function CommandPalette(props: CommandPaletteProps) {
  const { query, items, selectedIndex, termWidth, termHeight } = props;
  const width = Math.max(44, Math.min(68, termWidth - 8));
  const left = Math.max(1, Math.floor((termWidth - width) / 2));
  const visibleCount = Math.max(4, Math.min(10, termHeight - 10));
  const top = Math.max(2, Math.floor((termHeight - visibleCount - 7) / 2));
  const inner = width - 4;

  const windowStart = Math.max(
    0,
    Math.min(selectedIndex - visibleCount + 1, Math.max(0, items.length - visibleCount)),
  );
  const visible = items.slice(windowStart, windowStart + visibleCount);

  return (
    <Box
      position="absolute"
      marginLeft={left}
      marginTop={top}
      width={width}
      flexDirection="column"
      backgroundColor={THEME.panel}
      borderStyle={ROUND_PANEL_BORDER}
      borderColor={THEME.borderFocus}
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={THEME.text}>
          命令面板
        </Text>
        <Text color={THEME.textMuted}>Esc</Text>
      </Box>

      <Box marginTop={0} marginBottom={0}>
        <Text color={THEME.accent}>› </Text>
        <Text color={query ? THEME.text : THEME.textMuted}>
          {query || '输入指令名或关键词筛选…'}
        </Text>
        <Text color={THEME.accent}>▏</Text>
      </Box>

      <Text color={THEME.border}>{'─'.repeat(inner)}</Text>

      <Box flexDirection="column">
        {visible.length === 0 ? (
          <Text color={THEME.textMuted}>未匹配到指令</Text>
        ) : (
          visible.map((item, idx) => {
            const actualIndex = windowStart + idx;
            const active = actualIndex === selectedIndex;
            const leftCol = `${item.title}`;
            const rightCol = item.shortcut ?? item.slash.trim();
            return (
              <Box
                key={item.id}
                justifyContent="space-between"
                backgroundColor={active ? THEME.panelRaised : undefined}
              >
                <Text color={active ? THEME.text : THEME.textSecondary} bold={active}>
                  <Text color={active ? THEME.accent : THEME.panel}>{active ? '┃' : ' '}</Text>{' '}
                  {padEndCols(leftCol, Math.min(18, Math.floor(inner * 0.36)))}{' '}
                  <Text color={THEME.textMuted}>
                    {clip(item.description, Math.max(10, inner - 32))}
                  </Text>
                </Text>
                <Text color={active ? THEME.accent : THEME.textMuted}>{clip(rightCol, 14)}</Text>
              </Box>
            );
          })
        )}
      </Box>

      <Text color={THEME.border}>{'─'.repeat(inner)}</Text>
      <Box justifyContent="space-between">
        <Text color={THEME.textMuted}>↑↓ 选择 · Enter 执行</Text>
        <Text color={THEME.textMuted}>
          {items.length > 0 ? `${selectedIndex + 1}/${items.length}` : '0/0'}
        </Text>
      </Box>
    </Box>
  );
}
