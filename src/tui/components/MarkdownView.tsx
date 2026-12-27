import {
  BoxRenderable,
  type MarkdownBlock,
  type MarkdownTableOptions,
  SyntaxStyle,
  TextRenderable,
} from '@opentui/core';
import { useRenderer } from '@opentui/react';
import { useEffect, useMemo } from 'react';
import { THEME } from '../theme.js';

export const MARKDOWN_TABLE_OPTIONS: MarkdownTableOptions = {
  style: 'grid',
  widthMode: 'content',
  borderStyle: 'single',
  borderColor: THEME.border,
  cellPaddingX: 1,
  wrapMode: 'word',
  selectable: true,
};

export function useMarkdownStyle(): SyntaxStyle {
  const renderer = useRenderer();
  const style = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          default: { fg: THEME.text },
          'markup.heading': { fg: THEME.accent, bold: true },
          'markup.strong': { fg: THEME.text, bold: true },
          'markup.italic': { fg: THEME.text, italic: true },
          'markup.raw': { fg: THEME.textSecondary, bg: THEME.panelRaised },
          'markup.raw.block': { fg: THEME.text, bg: THEME.panel },
          'markup.list': { fg: THEME.accent },
          'markup.quote': { fg: THEME.textSecondary, italic: true },
          'markup.link.label': { fg: THEME.accent, underline: true },
          'markup.link.url': { fg: THEME.textMuted },
          'markup.strikethrough': { fg: THEME.textMuted, strikethrough: true },
          conceal: { fg: THEME.borderFocus },
        },
        renderer.nativeScene,
      ),
    [renderer],
  );

  useEffect(() => () => style.destroy(), [style]);
  return style;
}

export function MarkdownView(props: {
  content: string;
  syntaxStyle: SyntaxStyle;
  fg?: string;
  streaming?: boolean;
}) {
  const { content, syntaxStyle, fg = THEME.text, streaming = false } = props;
  const renderer = useRenderer();

  const renderBlock = useMemo(
    () => (block: MarkdownBlock) => {
      if (block.kind !== 'code') {
        return undefined;
      }
      const box = new BoxRenderable(renderer, {
        flexDirection: 'column',
        border: ['left'],
        borderStyle: 'single',
        borderColor: THEME.border,
        backgroundColor: THEME.panel,
        paddingLeft: 1,
        paddingRight: 1,
        width: '100%',
      });
      if (block.lang?.trim()) {
        box.add(
          new TextRenderable(renderer, {
            content: block.lang.trim(),
            fg: THEME.textMuted,
          }),
        );
      }
      const body = (block.text || block.raw || '').replace(/\n$/, '');
      box.add(
        new TextRenderable(renderer, {
          content: body,
          fg: THEME.text,
          selectable: true,
          wrapMode: 'char',
        }),
      );
      return box;
    },
    [renderer],
  );

  return (
    <markdown
      content={content}
      syntaxStyle={syntaxStyle}
      fg={fg}
      conceal
      streaming={streaming}
      tableOptions={MARKDOWN_TABLE_OPTIONS}
      renderBlock={renderBlock}
      width="100%"
    />
  );
}
