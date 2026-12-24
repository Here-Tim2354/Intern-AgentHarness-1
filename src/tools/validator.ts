import type { JSONSchemaObject, JSONSchemaProperty } from '../types/index.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateValue(
  value: unknown,
  schema: JSONSchemaProperty,
  path: string,
  errors: string[],
): void {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') {
        errors.push(`${path} 应为 string`);
        return;
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${path} 应为 number`);
        return;
      }
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push(`${path} 应为 integer`);
        return;
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        errors.push(`${path} 应为 boolean`);
        return;
      }
      break;
    case 'array':
      if (!Array.isArray(value)) {
        errors.push(`${path} 应为 array`);
        return;
      }
      if (schema.items) {
        value.forEach((item, index) => {
          validateValue(item, schema.items!, `${path}[${index}]`, errors);
        });
      }
      break;
    case 'object':
      if (!isPlainObject(value)) {
        errors.push(`${path} 应为 object`);
        return;
      }
      if (schema.required) {
        for (const reqKey of schema.required) {
          if (!(reqKey in value) || value[reqKey] === undefined) {
            errors.push(`缺少必填字段 ${path}.${reqKey}`);
          }
        }
      }
      if (schema.properties) {
        for (const [key, propSchema] of Object.entries(schema.properties)) {
          if (key in value && value[key] !== undefined) {
            validateValue(value[key], propSchema, `${path}.${key}`, errors);
          }
        }
      }
      break;
  }

  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    errors.push(`${path} 必须是以下取值之一: ${schema.enum.join(', ')}`);
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path} 不能小于 ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path} 不能大于 ${schema.maximum}`);
    }
  }
}

export function validateToolArguments(
  args: Record<string, unknown>,
  schema: JSONSchemaObject,
): string[] {
  const errors: string[] = [];

  if (schema.required) {
    for (const key of schema.required) {
      if (!(key in args) || args[key] === undefined) {
        errors.push(`缺少必填参数 "${key}"`);
      }
    }
  }

  if (schema.additionalProperties === false) {
    const allowed = new Set(Object.keys(schema.properties));
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) {
        errors.push(`包含未定义参数 "${key}"`);
      }
    }
  }

  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (key in args && args[key] !== undefined) {
      validateValue(args[key], propSchema, key, errors);
    }
  }

  return errors;
}
