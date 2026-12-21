import type { Tool } from '../types/index.js';
import { createCalculatorTool } from './calculator.js';
import { TodoStore, createTodoTool } from './todo.js';
import { createWeatherTool, type WeatherProvider } from './weather.js';

export { ToolRegistry } from './registry.js';
export { validateToolArguments } from './validator.js';
export { TodoStore, createTodoTool, validateSessionId, type TodoItem } from './todo.js';
export { createCalculatorTool, evaluateArithmetic } from './calculator.js';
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
}

export function createDefaultTools(
  options: TodoStore | DefaultToolsOptions = {},
): {
  tools: Tool[];
  todoStore: TodoStore;
} {
  const todoStore = options instanceof TodoStore ? options : (options.todoStore ?? new TodoStore());
  const weatherProvider = options instanceof TodoStore ? undefined : options.weatherProvider;

  return {
    todoStore,
    tools: [
      createTodoTool(todoStore),
      createCalculatorTool(),
      createWeatherTool(weatherProvider),
    ],
  };
}
