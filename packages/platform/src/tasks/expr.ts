/**
 * Restricted expression language for task logic. Expressions are parsed into
 * a tree and interpreted; nothing is ever compiled to JavaScript.
 *
 * Supported: literals (numbers, strings, `true`, `false`, `null`), array and
 * object literals, variables, member access (`a.b`, `a[0]`, `a["k"]`),
 * arithmetic (`+ - * / %`), comparison, `&& || ?? !`, the conditional
 * operator and calls to the built-in functions below. There is no assignment,
 * no access to prototypes and no way to reach anything outside the variables.
 */

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

type Node =
  | { kind: 'literal'; value: unknown }
  | { kind: 'identifier'; name: string }
  | { kind: 'member'; object: Node; property: Node; optional: boolean }
  | { kind: 'unary'; operator: string; operand: Node }
  | { kind: 'binary'; operator: string; left: Node; right: Node }
  | { kind: 'conditional'; test: Node; then: Node; otherwise: Node }
  | { kind: 'call'; name: string; args: Node[] }
  | { kind: 'array'; items: Node[] }
  | { kind: 'object'; entries: Array<[string, Node]> };

interface Token {
  type: 'number' | 'string' | 'identifier' | 'operator' | 'end';
  value: string;
  position: number;
}

const OPERATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '+', '-', '*', '/', '%', '<', '>', '!', '(', ')', '[', ']', '{', '}', ',', '.', '?', ':'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_LENGTH = 4000;
const MAX_DEPTH = 60;
const MAX_STEPS = 100_000;

function tokenize(source: string): Token[] {
  if (source.length > MAX_LENGTH) throw new ExpressionError('The expression is too long.');
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const match = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(source.slice(index));
      const value = match?.[0] ?? char;
      tokens.push({ type: 'number', value, position: index });
      index += value.length;
      continue;
    }
    if (char === '"' || char === "'") {
      let value = '';
      let cursor = index + 1;
      for (;;) {
        const next = source[cursor];
        if (next === undefined) throw new ExpressionError(`Unterminated string at position ${index}.`);
        if (next === char) break;
        if (next === '\\') {
          const escaped = source[cursor + 1];
          if (escaped === undefined) throw new ExpressionError(`Unterminated string at position ${index}.`);
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped === 'r' ? '\r' : escaped;
          cursor += 2;
          continue;
        }
        value += next;
        cursor += 1;
      }
      tokens.push({ type: 'string', value, position: index });
      index = cursor + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(index));
      const value = match?.[0] ?? char;
      tokens.push({ type: 'identifier', value, position: index });
      index += value.length;
      continue;
    }
    const operator = OPERATORS.find((candidate) => source.startsWith(candidate, index));
    if (!operator) throw new ExpressionError(`Unexpected character "${char}" at position ${index}.`);
    tokens.push({ type: 'operator', value: operator, position: index });
    index += operator.length;
  }
  tokens.push({ type: 'end', value: '', position: source.length });
  return tokens;
}

const BINARY_PRECEDENCE: Record<string, number> = {
  '??': 1,
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '===': 4,
  '!==': 4,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
};

class Parser {
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.index] as Token;
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private isOperator(value: string): boolean {
    const token = this.peek();
    return token.type === 'operator' && token.value === value;
  }

  private expect(value: string): void {
    const token = this.next();
    if (token.type !== 'operator' || token.value !== value) {
      throw new ExpressionError(`Expected "${value}" at position ${token.position}.`);
    }
  }

  parse(): Node {
    const node = this.expression();
    const token = this.peek();
    if (token.type !== 'end') throw new ExpressionError(`Unexpected "${token.value}" at position ${token.position}.`);
    return node;
  }

  private nested<T>(work: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new ExpressionError('The expression is nested too deeply.');
    try {
      return work();
    } finally {
      this.depth -= 1;
    }
  }

  private expression(): Node {
    return this.nested(() => {
      const test = this.binary(0);
      if (!this.isOperator('?')) return test;
      this.next();
      const then = this.expression();
      this.expect(':');
      const otherwise = this.expression();
      return { kind: 'conditional', test, then, otherwise };
    });
  }

  private binary(minimum: number): Node {
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      const precedence = token.type === 'operator' ? BINARY_PRECEDENCE[token.value] : undefined;
      if (precedence === undefined || precedence <= minimum) return left;
      this.next();
      const right = this.nested(() => this.binary(precedence));
      left = { kind: 'binary', operator: token.value, left, right };
    }
  }

  private unary(): Node {
    const token = this.peek();
    if (token.type === 'operator' && (token.value === '!' || token.value === '-' || token.value === '+')) {
      this.next();
      return { kind: 'unary', operator: token.value, operand: this.nested(() => this.unary()) };
    }
    return this.postfix();
  }

  private postfix(): Node {
    let node = this.primary();
    for (;;) {
      if (this.isOperator('.') || this.isOperator('?.')) {
        const optional = this.next().value === '?.';
        const name = this.next();
        if (name.type !== 'identifier') throw new ExpressionError(`Expected a property name at position ${name.position}.`);
        node = { kind: 'member', object: node, property: { kind: 'literal', value: name.value }, optional };
      } else if (this.isOperator('[')) {
        this.next();
        const property = this.expression();
        this.expect(']');
        node = { kind: 'member', object: node, property, optional: false };
      } else if (this.isOperator('(')) {
        if (node.kind !== 'identifier') throw new ExpressionError('Only built-in functions can be called.');
        this.next();
        const args: Node[] = [];
        while (!this.isOperator(')')) {
          args.push(this.expression());
          if (!this.isOperator(')')) this.expect(',');
        }
        this.next();
        node = { kind: 'call', name: node.name, args };
      } else {
        return node;
      }
    }
  }

  private primary(): Node {
    const token = this.next();
    if (token.type === 'number') return { kind: 'literal', value: Number(token.value) };
    if (token.type === 'string') return { kind: 'literal', value: token.value };
    if (token.type === 'identifier') {
      if (token.value === 'true') return { kind: 'literal', value: true };
      if (token.value === 'false') return { kind: 'literal', value: false };
      if (token.value === 'null') return { kind: 'literal', value: null };
      if (token.value === 'undefined') return { kind: 'literal', value: undefined };
      return { kind: 'identifier', name: token.value };
    }
    if (token.type === 'operator' && token.value === '(') {
      const node = this.expression();
      this.expect(')');
      return node;
    }
    if (token.type === 'operator' && token.value === '[') {
      const items: Node[] = [];
      while (!this.isOperator(']')) {
        items.push(this.expression());
        if (!this.isOperator(']')) this.expect(',');
      }
      this.next();
      return { kind: 'array', items };
    }
    if (token.type === 'operator' && token.value === '{') {
      const entries: Array<[string, Node]> = [];
      while (!this.isOperator('}')) {
        const key = this.next();
        if (key.type !== 'identifier' && key.type !== 'string' && key.type !== 'number') {
          throw new ExpressionError(`Expected a property name at position ${key.position}.`);
        }
        if (FORBIDDEN_KEYS.has(key.value)) throw new ExpressionError(`The property "${key.value}" is not allowed.`);
        this.expect(':');
        entries.push([key.value, this.expression()]);
        if (!this.isOperator('}')) this.expect(',');
      }
      this.next();
      return { kind: 'object', entries };
    }
    throw new ExpressionError(
      token.type === 'end' ? 'Unexpected end of the expression.' : `Unexpected "${token.value}" at position ${token.position}.`,
    );
  }
}

type Fn = (...args: unknown[]) => unknown;

const asText = (value: unknown): string =>
  value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const asNumber = (value: unknown): number => (typeof value === 'number' ? value : Number(asText(value).replace(/,/g, '').trim()));
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function safeRegex(pattern: unknown, flags = ''): RegExp {
  const source = asText(pattern);
  if (source.length > 200) throw new ExpressionError('The pattern is too long.');
  try {
    return new RegExp(source, flags);
  } catch {
    throw new ExpressionError(`Invalid pattern: ${source}`);
  }
}

const FUNCTIONS: Record<string, Fn> = {
  len: (value) => (typeof value === 'string' || Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0),
  lower: (value) => asText(value).toLowerCase(),
  upper: (value) => asText(value).toUpperCase(),
  trim: (value) => asText(value).trim(),
  string: (value) => asText(value),
  number: (value) => asNumber(value),
  boolean: (value) => Boolean(value),
  contains: (haystack, needle) => (Array.isArray(haystack) ? haystack.includes(needle) : asText(haystack).includes(asText(needle))),
  startsWith: (value, prefix) => asText(value).startsWith(asText(prefix)),
  endsWith: (value, suffix) => asText(value).endsWith(asText(suffix)),
  matches: (value, pattern) => safeRegex(pattern).test(asText(value).slice(0, 10_000)),
  replace: (value, search, replacement) => asText(value).split(asText(search)).join(asText(replacement)),
  split: (value, separator) => asText(value).split(asText(separator)),
  join: (value, separator) => asList(value).map(asText).join(separator === undefined ? ',' : asText(separator)),
  slice: (value, start, end) =>
    typeof value === 'string' || Array.isArray(value)
      ? value.slice(asNumber(start ?? 0), end === undefined || end === null ? undefined : asNumber(end))
      : [],
  first: (value) => asList(value)[0] ?? null,
  last: (value) => asList(value).at(-1) ?? null,
  keys: (value) => (value && typeof value === 'object' ? Object.keys(value) : []),
  values: (value) => (value && typeof value === 'object' ? Object.values(value) : []),
  pluck: (value, key) => asList(value).map((item) => readProperty(item, asText(key)) ?? null),
  sum: (value) => asList(value).reduce<number>((total, item) => total + asNumber(item), 0),
  range: (from, to) => {
    const start = to === undefined ? 0 : asNumber(from);
    const end = to === undefined ? asNumber(from) : asNumber(to);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 10_000) throw new ExpressionError('The range is too large.');
    return Array.from({ length: Math.max(0, Math.ceil(end - start)) }, (_, index) => start + index);
  },
  round: (value, digits) => {
    const factor = 10 ** Math.max(0, Math.min(asNumber(digits ?? 0), 12));
    return Math.round(asNumber(value) * factor) / factor;
  },
  floor: (value) => Math.floor(asNumber(value)),
  ceil: (value) => Math.ceil(asNumber(value)),
  abs: (value) => Math.abs(asNumber(value)),
  min: (...values) => Math.min(...(Array.isArray(values[0]) ? values[0] : values).map(asNumber)),
  max: (...values) => Math.max(...(Array.isArray(values[0]) ? values[0] : values).map(asNumber)),
  defined: (value) => value !== undefined && value !== null,
  json: (value) => JSON.stringify(value),
  parseJson: (value) => {
    try {
      return JSON.parse(asText(value)) as unknown;
    } catch {
      return null;
    }
  },
};

function readProperty(target: unknown, key: string | number): unknown {
  if (target === null || target === undefined) return undefined;
  const name = String(key);
  if (FORBIDDEN_KEYS.has(name)) throw new ExpressionError(`The property "${name}" is not allowed.`);
  if (typeof target === 'string') {
    if (name === 'length') return target.length;
    return /^\d+$/.test(name) ? target[Number(name)] : undefined;
  }
  if (Array.isArray(target)) {
    if (name === 'length') return target.length;
    return /^\d+$/.test(name) ? target[Number(name)] : undefined;
  }
  if (typeof target === 'object') {
    return Object.hasOwn(target, name) ? (target as Record<string, unknown>)[name] : undefined;
  }
  return undefined;
}

export type CompiledExpression = (variables: Record<string, unknown>) => unknown;

/** Parses an expression once; the result can be evaluated many times. */
export function compileExpression(source: string): CompiledExpression {
  const tree = new Parser(tokenize(source)).parse();
  return (variables) => {
    let steps = 0;
    const evaluate = (node: Node): unknown => {
      steps += 1;
      if (steps > MAX_STEPS) throw new ExpressionError('The expression takes too long to evaluate.');
      switch (node.kind) {
        case 'literal':
          return node.value;
        case 'identifier':
          if (FORBIDDEN_KEYS.has(node.name)) throw new ExpressionError(`The name "${node.name}" is not allowed.`);
          return Object.hasOwn(variables, node.name) ? variables[node.name] : undefined;
        case 'member': {
          const object = evaluate(node.object);
          if (object === null || object === undefined) return undefined;
          const key = evaluate(node.property);
          if (typeof key !== 'string' && typeof key !== 'number') return undefined;
          return readProperty(object, key);
        }
        case 'unary': {
          const operand = evaluate(node.operand);
          if (node.operator === '!') return !operand;
          return node.operator === '-' ? -asNumber(operand) : asNumber(operand);
        }
        case 'conditional':
          return evaluate(node.test) ? evaluate(node.then) : evaluate(node.otherwise);
        case 'array':
          return node.items.map(evaluate);
        case 'object': {
          const out: Record<string, unknown> = {};
          for (const [key, value] of node.entries) out[key] = evaluate(value);
          return out;
        }
        case 'call': {
          const fn = Object.hasOwn(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : undefined;
          if (!fn) throw new ExpressionError(`Unknown function "${node.name}".`);
          return fn(...node.args.map(evaluate));
        }
        case 'binary': {
          if (node.operator === '&&') {
            const left = evaluate(node.left);
            return left ? evaluate(node.right) : left;
          }
          if (node.operator === '||') {
            const left = evaluate(node.left);
            return left ? left : evaluate(node.right);
          }
          if (node.operator === '??') {
            const left = evaluate(node.left);
            return left === null || left === undefined ? evaluate(node.right) : left;
          }
          const left = evaluate(node.left);
          const right = evaluate(node.right);
          switch (node.operator) {
            case '==':
            case '===':
              return left === right || (typeof left === 'object' && left !== null && JSON.stringify(left) === JSON.stringify(right));
            case '!=':
            case '!==':
              return !(left === right || (typeof left === 'object' && left !== null && JSON.stringify(left) === JSON.stringify(right)));
            case '<':
              return (left as number) < (right as number);
            case '<=':
              return (left as number) <= (right as number);
            case '>':
              return (left as number) > (right as number);
            case '>=':
              return (left as number) >= (right as number);
            case '+':
              if (typeof left === 'string' || typeof right === 'string') {
                const joined = asText(left) + asText(right);
                if (joined.length > 1_000_000) throw new ExpressionError('The resulting text is too long.');
                return joined;
              }
              if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right];
              return asNumber(left) + asNumber(right);
            case '-':
              return asNumber(left) - asNumber(right);
            case '*':
              return asNumber(left) * asNumber(right);
            case '/':
              return asNumber(left) / asNumber(right);
            case '%':
              return asNumber(left) % asNumber(right);
            default:
              throw new ExpressionError(`Unknown operator "${node.operator}".`);
          }
        }
      }
    };
    return evaluate(tree);
  };
}

export function evaluateExpression(source: string, variables: Record<string, unknown> = {}): unknown {
  return compileExpression(source)(variables);
}

const TEMPLATE = /\{\{([\s\S]+?)\}\}/g;

/**
 * Expands `{{ expression }}` in a template. A template that is exactly one
 * placeholder yields the value itself (not its text), so objects and numbers
 * survive; anything else is concatenated as text.
 */
export function renderTemplate(template: string, variables: Record<string, unknown>): unknown {
  const whole = /^\s*\{\{([\s\S]+?)\}\}\s*$/.exec(template);
  if (whole && !whole[1]?.includes('{{')) return evaluateExpression(whole[1] as string, variables);
  return template.replace(TEMPLATE, (_match, source: string) => asText(evaluateExpression(source, variables)));
}

export function renderText(template: string, variables: Record<string, unknown>): string {
  return asText(renderTemplate(template, variables));
}
