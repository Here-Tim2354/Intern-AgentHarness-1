export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';

export interface JSONSchemaProperty {
  type: JSONSchemaType;
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: JSONSchemaProperty;
  properties?: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  minimum?: number;
  maximum?: number;
}

export interface JSONSchemaObject {
  type: 'object';
  properties: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
}

export interface ToolExecutionContext {
  sessionId: string;
  userId: string;
  projectPath?: string;
  step: number;
  signal?: AbortSignal;
}

export type ToolExecutionOutput = string | Record<string, unknown>;

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
  execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionOutput>;
}
