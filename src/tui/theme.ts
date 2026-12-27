import type { LogLevel } from '../types/index.js';

/**
 * OpenTUI / OpenCode 风格纯净中性灰阶色板，配单一高辨识度主色。
 * 状态色仅用于小圆点与简短状态标签。
 */
export const THEME = {
  bg: '#0f1115',
  panel: '#161920',
  panelRaised: '#1e222c',
  border: '#323947',
  borderFocus: '#4f5a70',
  text: '#e6e8ec',
  textSecondary: '#a3acb9',
  textMuted: '#7e8797',
  accent: '#4f9cf9',
  accentSoft: '#192a3f',
  ok: '#3fb950',
  warn: '#d29922',
  error: '#f85149',
} as const;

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
