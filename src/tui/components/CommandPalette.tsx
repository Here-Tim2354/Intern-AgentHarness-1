import type { CommandItem } from '../commands.js';
import { clip, padEndCols } from '../text-utils.js';
import { THEME } from '../theme.js';

export interface CommandPaletteProps {
  query: string;
  items: readonly CommandItem[];
  selectedIndex: number;
  termWidth: number;
  termHeight: number;
}

export function CommandPalette(props: CommandPaletteProps) {
  const { query, items, selectedIndex, termWidth, termHeight } = props;
  const width = Math.max(44, Math.min(70, termWidth - 8));
  const left = Math.max(1, Math.floor((termWidth - width) / 2));
  const visibleCount = Math.max(4, Math.min(10, termHeight - 11));
  const top = Math.max(2, Math.floor((termHeight - visibleCount - 7) / 2));
  const inner = width - 4;

  const windowStart = Math.max(
    0,
    Math.min(selectedIndex - visibleCount + 1, Math.max(0, items.length - visibleCount)),
  );
  const visible = items.slice(windowStart, windowStart + visibleCount);

  return (
    <box
      position="absolute"
      left={left}
      top={top}
      width={width}
      zIndex={20}
      flexDirection="column"
      backgroundColor={THEME.panel}
      border
      borderStyle="rounded"
      borderColor={THEME.borderFocus}
      paddingX={1}
    >
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.text}>
          <b>命令面板</b>
        </text>
        <text fg={THEME.textMuted}>Esc</text>
      </box>

      <box flexDirection="row" width="100%">
        <text fg={THEME.accent}>{'› '}</text>
        <text fg={query ? THEME.text : THEME.textMuted}>{query || '输入指令名或关键词筛选…'}</text>
        <text fg={THEME.accent}>▏</text>
      </box>

      <text fg={THEME.border}>{'─'.repeat(Math.max(10, inner))}</text>

      <box flexDirection="column" width="100%">
        {visible.length === 0 ? (
          <text fg={THEME.textMuted}>未匹配到指令</text>
        ) : (
          visible.map((item, idx) => {
            const actualIndex = windowStart + idx;
            const active = actualIndex === selectedIndex;
            const rightCol = item.shortcut ?? item.slash.trim();
            return (
              <box
                key={item.id}
                flexDirection="row"
                justifyContent="space-between"
                width="100%"
                backgroundColor={active ? THEME.panelRaised : undefined}
              >
                <text fg={active ? THEME.text : THEME.textSecondary} truncate>
                  <span fg={active ? THEME.accent : THEME.panel}>{active ? '┃' : ' '}</span>{' '}
                  {padEndCols(item.title, Math.min(18, Math.floor(inner * 0.34)))}{' '}
                  <span fg={THEME.textMuted}>
                    {clip(item.description, Math.max(10, inner - 32))}
                  </span>
                </text>
                <text fg={active ? THEME.accent : THEME.textMuted}>{clip(rightCol, 14)}</text>
              </box>
            );
          })
        )}
      </box>

      <text fg={THEME.border}>{'─'.repeat(Math.max(10, inner))}</text>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={THEME.textMuted}>↑↓ 选择 · Enter 执行</text>
        <text fg={THEME.textMuted}>
          {items.length > 0 ? `${selectedIndex + 1}/${items.length}` : '0/0'}
        </text>
      </box>
    </box>
  );
}
