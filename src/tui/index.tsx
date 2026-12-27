import { render } from 'ink';
import { TuiApp, type TuiAppProps } from './App.js';

export { TuiApp, type TuiAppProps, type TuiTab } from './App.js';
export { COMMANDS, type CommandItem, filterCommands, TABS } from './commands.js';
export { THEME } from './theme.js';

export async function startTui(props: TuiAppProps): Promise<void> {
  const instance = render(<TuiApp {...props} />, {
    alternateScreen: true,
    incrementalRendering: true,
    exitOnCtrlC: false,
  });
  await instance.waitUntilExit();
}
