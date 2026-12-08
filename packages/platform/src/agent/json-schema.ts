/**
 * Validator for the commonly used subset of JSON Schema: `type` (including a
 * list of types), `properties`, `required`, `additionalProperties: false`,
 * `items`, `enum`, `const`, `minItems`, `maxItems`, `minLength`, `maxLength`,
 * `minimum`, `maximum` and `pattern`. Unknown keywords are ignored.
 */

export type JsonSchema = Record<string, unknown>;

export interface SchemaIssue {
  /** JSON pointer style path, `$` for the root. */
  path: string;
  message: string;
}

const MAX_ISSUES = 50;
const MAX_DEPTH = 64;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) =>
    deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function walk(schema: unknown, value: unknown, path: string, issues: SchemaIssue[], depth: number): void {
  if (issues.length >= MAX_ISSUES || !isObject(schema)) return;
  if (depth > MAX_DEPTH) {
    issues.push({ path, message: 'the schema is nested too deeply' });
    return;
  }

  const type = schema['type'];
  if (typeof type === 'string' || Array.isArray(type)) {
    const types = (Array.isArray(type) ? type : [type]).filter((item): item is string => typeof item === 'string');
    if (types.length > 0 && !types.some((item) => matchesType(value, item))) {
      issues.push({ path, message: `expected ${types.join(' or ')}, got ${typeOf(value)}` });
      return;
    }
  }
  if (Array.isArray(schema['enum']) && !schema['enum'].some((item) => deepEqual(item, value))) {
    issues.push({ path, message: `must be one of ${JSON.stringify(schema['enum']).slice(0, 200)}` });
  }
  if ('const' in schema && !deepEqual(schema['const'], value)) {
    issues.push({ path, message: `must equal ${JSON.stringify(schema['const']).slice(0, 200)}` });
  }

  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) {
      issues.push({ path, message: `must have at least ${schema['minLength']} characters` });
    }
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength']) {
      issues.push({ path, message: `must have at most ${schema['maxLength']} characters` });
    }
    if (typeof schema['pattern'] === 'string' && schema['pattern'].length <= 500) {
      try {
        if (!new RegExp(schema['pattern'], 'u').test(value)) {
          issues.push({ path, message: `must match the pattern ${schema['pattern']}` });
        }
      } catch {
        // An invalid pattern is ignored rather than failing every value.
      }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      issues.push({ path, message: `must be >= ${schema['minimum']}` });
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      issues.push({ path, message: `must be <= ${schema['maximum']}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) {
      issues.push({ path, message: `must have at least ${schema['minItems']} items` });
    }
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems']) {
      issues.push({ path, message: `must have at most ${schema['maxItems']} items` });
    }
    if (isObject(schema['items'])) {
      for (let index = 0; index < value.length && issues.length < MAX_ISSUES; index += 1) {
        walk(schema['items'], value[index], `${path}[${index}]`, issues, depth + 1);
      }
    }
  }

  if (isObject(value)) {
    const properties = isObject(schema['properties']) ? schema['properties'] : {};
    if (Array.isArray(schema['required'])) {
      for (const name of schema['required']) {
        if (typeof name === 'string' && !Object.hasOwn(value, name)) {
          issues.push({ path: `${path}.${name}`, message: 'is required' });
        }
      }
    }
    for (const [name, child] of Object.entries(properties)) {
      if (Object.hasOwn(value, name)) walk(child, value[name], `${path}.${name}`, issues, depth + 1);
    }
    const additional = schema['additionalProperties'];
    if (additional === false || isObject(additional)) {
      for (const name of Object.keys(value)) {
        if (Object.hasOwn(properties, name)) continue;
        if (additional === false) issues.push({ path: `${path}.${name}`, message: 'is not allowed' });
        else walk(additional, value[name], `${path}.${name}`, issues, depth + 1);
      }
    }
  }
}

/** Returns the list of problems; an empty list means the value conforms. */
export function validateJsonSchema(schema: JsonSchema, value: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  walk(schema, value, '$', issues, 0);
  return issues;
}

export function formatSchemaIssues(issues: SchemaIssue[]): string {
  return issues.map((issue) => `${issue.path} ${issue.message}`).join('; ');
}
