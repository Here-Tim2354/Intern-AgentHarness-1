import type { LogLevel } from '../types/index.js';

export interface TuiBoxStyle {
  topLeft: string;
  top: string;
  topRight: string;
  left: string;
  right: string;
  bottomLeft: string;
  bottom: string;
  bottomRight: string;
}

/**
 * 参考 OpenTUI / OpenCode 的纯净中性灰阶色板，配单一高辨识度主色。
 * 状态色仅用于小圆点与简短标签文字。
 */
export const THEME = {
  bg: '#0f1115',
  panel: '#161920',
  panelRaised: '#1e222c',
  border: '#3b4252',
  borderFocus: '#525c70',
  text: '#e6e8ec',
  textSecondary: '#a3acb9',
  textMuted: '#808896',
  accent: '#4f9cf9',
  accentSoft: '#192a3f',
  ok: '#3fb950',
  warn: '#d29922',
  error: '#f85149',
} as const;

export const RAIL_BORDER: TuiBoxStyle = {
  topLeft: '',
  top: '',
  topRight: '',
  left: '┃',
  right: '',
  bottomLeft: '',
  bottom: '',
  bottomRight: '',
};

export const THIN_RAIL_BORDER: TuiBoxStyle = {
  topLeft: '',
  top: '',
  topRight: '',
  left: '│',
  right: '',
  bottomLeft: '',
  bottom: '',
  bottomRight: '',
};

export const ROUND_PANEL_BORDER: TuiBoxStyle = {
  topLeft: '╭',
  top: '─',
  topRight: '╮',
  left: '│',
  right: '│',
  bottomLeft: '╰',
  bottom: '─',
  bottomRight: '╯',
};

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export function levelColor(level: LogLevel): string {
  switch (level) {
    case 'debug':
      return THEME.textMuted;
    case 'info':
      return THEME.accent;
    case 'warn':
      return THEME.warn;
    case 'error':
      return THEME.error;
  }
}

export function sessionStatusColor(status: 'idle' | 'running' | 'closed'): string {
  if (status === 'running') return THEME.warn;
  if (status === 'closed') return THEME.textMuted;
  return THEME.ok;
}
