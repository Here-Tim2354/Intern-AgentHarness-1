import { Box, Text } from 'ink';
import type { CommandItem } from '../commands.js';
import { clip, padEndCols } from '../text-utils.js';
import { THEME } from '../theme.js';

export interface SlashMenuProps {
  items: readonly CommandItem[];
  selectedIndex: number;
  width: number;
}

export function SlashMenu(props: SlashMenuProps) {
  const { items, selectedIndex, width } = props;
  if (items.length === 0) return null;
  const maxShow = 6;
  const start = Math.max(
    0,
    Math.min(selectedIndex - maxShow + 1, Math.max(0, items.length - maxShow)),
  );
  const visible = items.slice(start, start + maxShow);
  const inner = Math.max(24, width - 4);

  return (
    <Box
      flexDirection="column"
      backgroundColor={THEME.panel}
      borderStyle="single"
      borderLeft
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={THEME.borderFocus}
      paddingX={1}
    >
      {visible.map((item, idx) => {
        const active = start + idx === selectedIndex;
        return (
          <Box
            key={item.id}
            justifyContent="space-between"
            backgroundColor={active ? THEME.panelRaised : undefined}
          >
            <Text color={active ? THEME.text : THEME.textSecondary} bold={active}>
              <Text color={active ? THEME.accent : THEME.textMuted}>
                {padEndCols(item.slash.trim(), 13)}
              </Text>{' '}
              {clip(item.description, Math.max(12, inner - 26))}
            </Text>
            <Text color={THEME.textMuted}>{item.title}</Text>
          </Box>
        );
      })}
    </Box>
  );
}
