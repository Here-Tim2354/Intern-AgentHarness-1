export type TuiTab = 'chat' | 'sessions' | 'memory' | 'logs';

export const TABS: ReadonlyArray<{ id: TuiTab; index: number; label: string }> = [
  { id: 'chat', index: 1, label: '1 对话' },
  { id: 'sessions', index: 2, label: '2 会话' },
  { id: 'memory', index: 3, label: '3 记忆' },
  { id: 'logs', index: 4, label: '4 日志' },
];

export interface CommandItem {
  id: string;
  slash: string;
  title: string;
  category: '会话' | '视图' | '记忆' | '系统';
  description: string;
  shortcut?: string;
  /** instant 直接执行；insert 填充到输入框等待补充参数 */
  mode: 'instant' | 'insert';
}

export const COMMANDS: readonly CommandItem[] = [
  {
    id: 'new',
    slash: '/new',
    title: '新建对话',
    category: '会话',
    description: '开启一段新对话并切换过去',
    mode: 'instant',
  },
  {
    id: 'switch',
    slash: '/switch ',
    title: '切换对话',
    category: '会话',
    description: '按 ID 切到其他历史对话',
    mode: 'insert',
  },
  {
    id: 'steer',
    slash: '/steer ',
    title: '中途改向',
    category: '会话',
    description: '暂停当前回复并按新要求继续',
    shortcut: '!内容',
    mode: 'insert',
  },
  {
    id: 'abort',
    slash: '/abort',
    title: '停止当前回复',
    category: '会话',
    description: '终止当前处理并保留已有记录',
    mode: 'instant',
  },
  {
    id: 'close',
    slash: '/close',
    title: '归档当前对话',
    category: '会话',
    description: '设为只读归档，保留查看记录',
    mode: 'instant',
  },
  {
    id: 'delete',
    slash: '/delete ',
    title: '删除对话',
    category: '会话',
    description: '移除对话及对应待办和本地记录',
    mode: 'insert',
  },
  {
    id: 'tab-chat',
    slash: '/tab chat',
    title: '切到对话页',
    category: '视图',
    description: '查看消息流与输入区',
    shortcut: 'Tab',
    mode: 'instant',
  },
  {
    id: 'tab-sessions',
    slash: '/sessions',
    title: '切到会话与待办',
    category: '视图',
    description: '管理多窗口对话与当前待办',
    mode: 'instant',
  },
  {
    id: 'tab-memory',
    slash: '/memories',
    title: '切到记忆页',
    category: '视图',
    description: '查看长期记忆与历史对话记录',
    mode: 'instant',
  },
  {
    id: 'tab-logs',
    slash: '/logs',
    title: '切到日志页',
    category: '视图',
    description: '浏览和筛选运行记录',
    mode: 'instant',
  },
  {
    id: 'toggle-details',
    slash: '/details',
    title: '展开或收起过程详情',
    category: '视图',
    description: '显示或隐藏思考过程、工具参数与完整结果',
    shortcut: 'Ctrl+O',
    mode: 'instant',
  },
  {
    id: 'toggle-sidebar',
    slash: '/sidebar',
    title: '切换右侧状态栏',
    category: '视图',
    description: '展开或收起会话、待办与最近动态',
    shortcut: 'Ctrl+B',
    mode: 'instant',
  },
  {
    id: 'compact',
    slash: '/compact',
    title: '压缩当前对话',
    category: '记忆',
    description: '总结较早内容以节省对话长度',
    mode: 'instant',
  },
  {
    id: 'dream',
    slash: '/dream',
    title: '整理长期记忆',
    category: '记忆',
    description: '整理并更新当前用户的长期记忆',
    mode: 'instant',
  },
  {
    id: 'help',
    slash: '/help',
    title: '查看快捷键与指令',
    category: '系统',
    description: '在底栏显示常用快捷键与指令',
    mode: 'instant',
  },
  {
    id: 'exit',
    slash: '/exit',
    title: '退出',
    category: '系统',
    description: '保存并返回终端',
    shortcut: 'Ctrl+C',
    mode: 'instant',
  },
];

export function filterCommands(query: string): CommandItem[] {
  const q = query.trim().toLowerCase().replace(/^\//, '');
  if (!q) {
    return [...COMMANDS];
  }
  return COMMANDS.filter((item) => {
    const haystack =
      `${item.slash} ${item.title} ${item.category} ${item.description}`.toLowerCase();
    return haystack.includes(q);
  });
}

export const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: '天气与待办', prompt: '帮我查广州天气并记一条带伞待办' },
  { label: '记住偏好', prompt: '记住我的偏好：用 pnpm 管理依赖' },
  { label: '算术计算', prompt: '帮我算一下 (137 * 29 - 418) / 3' },
  { label: '回顾记忆', prompt: '我以前记住过哪些偏好？' },
];
