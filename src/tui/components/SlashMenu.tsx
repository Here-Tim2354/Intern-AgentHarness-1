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
    <box
      flexDirection="column"
      width="100%"
      backgroundColor={THEME.panel}
      border={['left']}
      borderStyle="single"
      borderColor={THEME.borderFocus}
      paddingX={1}
      flexShrink={0}
    >
      {visible.map((item, idx) => {
        const active = start + idx === selectedIndex;
        return (
          <box
            key={item.id}
            flexDirection="row"
            justifyContent="space-between"
            width="100%"
            backgroundColor={active ? THEME.panelRaised : undefined}
          >
            <text fg={active ? THEME.text : THEME.textSecondary} truncate>
              <span fg={active ? THEME.accent : THEME.textMuted}>
                {padEndCols(item.slash.trim(), 13)}
              </span>{' '}
              {clip(item.description, Math.max(12, inner - 26))}
            </text>
            <text fg={THEME.textMuted}>{item.title}</text>
          </box>
        );
      })}
    </box>
  );
}
