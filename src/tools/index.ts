import type { MemoryStore, SessionTranscriptStore, Tool } from '../types/index.js';
import { createCalculatorTool } from './calculator.js';
import { createMemoryTool } from './memory.js';
import { createTodoTool, TodoStore } from './todo.js';
import { createWeatherTool, type WeatherProvider } from './weather.js';

export { createCalculatorTool, evaluateArithmetic } from './calculator.js';
export {
  createMemoryDreamTool,
  createMemoryTool,
  type MemoryDreamToolOptions,
  type MemoryToolOptions,
} from './memory.js';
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
}

export function createDefaultTools(options: TodoStore | DefaultToolsOptions = {}): {
  tools: Tool[];
  todoStore: TodoStore;
} {
  const todoStore = options instanceof TodoStore ? options : (options.todoStore ?? new TodoStore());
  const weatherProvider = options instanceof TodoStore ? undefined : options.weatherProvider;
  const memoryStore = options instanceof TodoStore ? undefined : options.memoryStore;
  const sessionStore = options instanceof TodoStore ? undefined : options.sessionStore;

  const tools: Tool[] = [
    createTodoTool(todoStore),
    createCalculatorTool(),
    createWeatherTool(weatherProvider),
  ];
  if (memoryStore) {
    tools.push(createMemoryTool(memoryStore, { sessionStore }));
  }

  return {
    todoStore,
    tools,
  };
}
