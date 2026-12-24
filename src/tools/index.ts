import type { MemoryStore, SessionTranscriptStore, Tool } from '../types/index.js';
import { createCalculatorTool } from './calculator.js';
import { createMemoryTool } from './memory.js';
import { TodoStore, createTodoTool } from './todo.js';
import { createWeatherTool, type WeatherProvider } from './weather.js';

export { ToolRegistry } from './registry.js';
export { validateToolArguments } from './validator.js';
export {
  TodoStore,
  createTodoSessionResource,
  createTodoTool,
  validateSessionId,
  type TodoItem,
} from './todo.js';
export { createCalculatorTool, evaluateArithmetic } from './calculator.js';
export {
  createMemoryDreamTool,
  createMemoryTool,
  type MemoryDreamToolOptions,
  type MemoryToolOptions,
} from './memory.js';
export {
  MockWeatherProvider,
  OpenMeteoWeatherProvider,
  createWeatherTool,
  describeWmoCode,
  type OpenMeteoProviderOptions,
  type WeatherData,
  type WeatherProvider,
} from './weather.js';

export interface DefaultToolsOptions {
  todoStore?: TodoStore;
  weatherProvider?: WeatherProvider;
  memoryStore?: MemoryStore;
  sessionStore?: SessionTranscriptStore;
}

export function createDefaultTools(
  options: TodoStore | DefaultToolsOptions = {},
): {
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
