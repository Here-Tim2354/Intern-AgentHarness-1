import { render } from 'ink';
import { TuiApp, type TuiAppProps } from './App.js';

export { TuiApp, type TuiAppProps, type TuiTab } from './App.js';

export async function startTui(props: TuiAppProps): Promise<void> {
  const instance = render(<TuiApp {...props} />);
  await instance.waitUntilExit();
}
