import { createCliRenderer } from '@opentui/core';
import { createRoot } from '@opentui/react';
import { TuiApp, type TuiAppProps } from './App.js';
import { THEME } from './theme.js';

export { TuiApp, type TuiAppProps, type TuiTab } from './App.js';
export { COMMANDS, type CommandItem, filterCommands, TABS } from './commands.js';
export { THEME } from './theme.js';

export async function startTui(props: TuiAppProps): Promise<void> {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    screenMode: 'alternate-screen',
    backgroundColor: THEME.bg,
    useMouse: true,
    selectionBg: THEME.accentSoft,
    selectionFg: THEME.text,
  });

  const root = createRoot(renderer);

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      root.unmount();
      renderer.destroy();
      resolve();
    };

    renderer.once('destroy', () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    root.render(
      <TuiApp
        {...props}
        onExit={() => {
          props.onExit?.();
          finish();
        }}
      />,
    );
  });
}
