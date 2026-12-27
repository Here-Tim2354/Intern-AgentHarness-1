import type { MemoryStore, SessionTranscriptStore, Tool } from '../types/index.js';
import { createCalculatorTool } from './calculator.js';
import { createMemoryTool } from './memory.js';
import { createPwshTool, type PwshToolOptions } from './pwsh.js';
import { createTodoTool, TodoStore } from './todo.js';
import { createWeatherTool, type WeatherProvider } from './weather.js';

export { createCalculatorTool, evaluateArithmetic } from './calculator.js';
export {
  createMemoryDreamTool,
  createMemoryTool,
  type MemoryDreamToolOptions,
  type MemoryToolOptions,
} from './memory.js';
export {
  createPwshTool,
  detectDestructivePwshCommand,
  PWSH_SAFETY_PROMPT,
  type PwshToolOptions,
} from './pwsh.js';
export { ToolRegistry } from './registry.js';
export {
  createTodoSessionResource,
  createTodoTool,
  type TodoItem,
  TodoStore,
  validateSessionId,
} from './todo.js';
export { validateToolArguments } from './validator.js';
export {
  createWeatherTool,
  describeWmoCode,
  MockWeatherProvider,
  type OpenMeteoProviderOptions,
  OpenMeteoWeatherProvider,
  type WeatherData,
  type WeatherProvider,
} from './weather.js';

export interface DefaultToolsOptions {
  todoStore?: TodoStore;
  weatherProvider?: WeatherProvider;
  memoryStore?: MemoryStore;
  sessionStore?: SessionTranscriptStore;
  /** 可选启用 PowerShell 7（pwsh）工具（传 true 使用默认安全配置） */
  pwsh?: boolean | PwshToolOptions;
}

export function createDefaultTools(options: TodoStore | DefaultToolsOptions = {}): {
  tools: Tool[];
  todoStore: TodoStore;
} {
  const todoStore = options instanceof TodoStore ? options : (options.todoStore ?? new TodoStore());
  const weatherProvider = options instanceof TodoStore ? undefined : options.weatherProvider;
  const memoryStore = options instanceof TodoStore ? undefined : options.memoryStore;
  const sessionStore = options instanceof TodoStore ? undefined : options.sessionStore;
  const pwshOption = options instanceof TodoStore ? undefined : options.pwsh;

  const tools: Tool[] = [
    createTodoTool(todoStore),
    createCalculatorTool(),
    createWeatherTool(weatherProvider),
  ];
  if (memoryStore) {
    tools.push(createMemoryTool(memoryStore, { sessionStore }));
  }
  if (pwshOption) {
    tools.push(createPwshTool(typeof pwshOption === 'object' ? pwshOption : undefined));
  }

  return {
    todoStore,
    tools,
  };
}
