export type TuiTab = 'chat' | 'logs' | 'sessions' | 'memory' | 'sim';

export const TABS: ReadonlyArray<{ id: TuiTab; index: number; label: string }> = [
  { id: 'chat', index: 1, label: '1 对话' },
  { id: 'logs', index: 2, label: '2 日志' },
  { id: 'sessions', index: 3, label: '3 会话' },
  { id: 'memory', index: 4, label: '4 记忆' },
  { id: 'sim', index: 5, label: '5 压测' },
];

export interface CommandItem {
  id: string;
  slash: string;
  title: string;
  category: '会话' | '视图' | '记忆与压缩' | '压测与系统';
  description: string;
  shortcut?: string;
  /** instant 直接执行；insert 填充到输入框等待补充参数 */
  mode: 'instant' | 'insert';
}

export const COMMANDS: readonly CommandItem[] = [
  {
    id: 'new',
    slash: '/new',
    title: '新建会话',
    category: '会话',
    description: '创建独立窗口并切换过去',
    mode: 'instant',
  },
  {
    id: 'switch',
    slash: '/switch ',
    title: '切换会话',
    category: '会话',
    description: '按 ID 切换到其他历史窗口',
    mode: 'insert',
  },
  {
    id: 'steer',
    slash: '/steer ',
    title: '强打断转向',
    category: '会话',
    description: '中止当前请求或工具链并改向新指令',
    shortcut: '!文本',
    mode: 'insert',
  },
  {
    id: 'abort',
    slash: '/abort',
    title: '取消当前运行',
    category: '会话',
    description: '停止在途任务并保留此前历史',
    mode: 'instant',
  },
  {
    id: 'close',
    slash: '/close',
    title: '关闭当前会话',
    category: '会话',
    description: '冻结为只读归档态',
    mode: 'instant',
  },
  {
    id: 'delete',
    slash: '/delete ',
    title: '删除会话',
    category: '会话',
    description: '移除会话、待办与 JSONL 文件',
    mode: 'insert',
  },
  {
    id: 'tab-chat',
    slash: '/tab chat',
    title: '切到对话视图',
    category: '视图',
    description: '查看消息流与输入区',
    shortcut: 'Tab',
    mode: 'instant',
  },
  {
    id: 'tab-logs',
    slash: '/logs',
    title: '切到日志视图',
    category: '视图',
    description: '浏览和筛选分级结构化日志',
    mode: 'instant',
  },
  {
    id: 'tab-sessions',
    slash: '/sessions',
    title: '切到会话与待办',
    category: '视图',
    description: '管理多窗口状态与当前待办',
    mode: 'instant',
  },
  {
    id: 'tab-memory',
    slash: '/memories',
    title: '切到记忆视图',
    category: '视图',
    description: '查看长期记忆与历史会话记录',
    mode: 'instant',
  },
  {
    id: 'toggle-sidebar',
    slash: '/sidebar',
    title: '切换右侧状态栏',
    category: '视图',
    description: '展开或收起会话、待办与日志侧栏',
    shortcut: 'Ctrl+B',
    mode: 'instant',
  },
  {
    id: 'compact',
    slash: '/compact',
    title: '压缩当前上下文',
    category: '记忆与压缩',
    description: '调度独立压缩循环折叠旧轮次',
    mode: 'instant',
  },
  {
    id: 'dream',
    slash: '/dream',
    title: '整理长期记忆',
    category: '记忆与压缩',
    description: '运行当前作用域的记忆整理循环',
    mode: 'instant',
  },
  {
    id: 'sim',
    slash: '/sim 6 4 3',
    title: '启动离线并发压测',
    category: '压测与系统',
    description: '运行 6 会话 × 4 轮并发模拟压测',
    mode: 'instant',
  },
  {
    id: 'help',
    slash: '/help',
    title: '查看指令说明',
    category: '压测与系统',
    description: '在状态栏显示常用快捷键与斜杠指令',
    mode: 'instant',
  },
  {
    id: 'exit',
    slash: '/exit',
    title: '退出终端界面',
    category: '压测与系统',
    description: '释放资源并回到原终端画面',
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
  { label: '写入长期记忆', prompt: '记住我的偏好：用 pnpm 管理依赖' },
  { label: '精确算术计算', prompt: '帮我算一下 (137 * 29 - 418) / 3' },
  { label: '并发模拟压测', prompt: '/sim 6 4 3' },
];
