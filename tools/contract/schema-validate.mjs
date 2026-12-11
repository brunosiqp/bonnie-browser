#!/usr/bin/env node
// Validates recorded API traffic against a reference API description.
//
//   node tools/contract/schema-validate.mjs <reference openapi .yaml|.json> <traffic.jsonl> [more.jsonl ...] [--out <file>]
//
// The traffic files come from `tools/sdk/with-platform.mjs --record <file>`: one JSON
// object per line with the method, the path, the request body, the status and the
// response body of a call that a client made against the platform.
//
// For every exchange whose method and path match an operation of the reference:
//   - the request body is checked against the request schema of the operation;
//   - a 2xx response is checked against the statuses and media types the reference lists,
//     and a JSON body against the response schema for that status.
// An operation is "validated" when at least one 2xx exchange was recorded for it and
// every recorded exchange passed. The result file holds, per operation, only the method,
// the path, the counts and the names of the fields that failed, plus lists that do not
// change the level: query parameters and request fields the reference does not name,
// refusal statuses it does not list, error bodies of another shape, string formats that
// do not hold, fields of the reference that no response carried and fields that only the
// platform returns. No value from the traffic is written. The reference file is only
// read, and it must stay outside the repository.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { REPO_ROOT, readFlag } from './lib.mjs';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

export function normalizePath(route) {
  const normalized = route
    .trim()
    .replace(/\{[^/}]+\}/g, '{}')
    .replace(/:[A-Za-z0-9_]+/g, '{}');
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function resolveRef(document, ref) {
  if (!ref.startsWith('#/')) return {};
  return ref
    .slice(2)
    .split('/')
    .reduce((node, part) => node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')], document) ?? {};
}

const typeOf = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value);

function typeMatches(expected, value) {
  const actual = typeOf(value);
  if (expected === actual) return true;
  if (expected === 'number' && actual === 'integer') return true;
  return false;
}

/** Keywords that constrain a value; a schema with none of them accepts anything. */
const STRUCTURAL = ['enum', 'const', 'properties', 'required', 'items', 'allOf', 'anyOf', 'oneOf', 'additionalProperties'];

const FORMATS = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'date-time': /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  uri: /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/,
};

/**
 * String formats the reference declares (uuid, date-time, date, uri) that the value does
 * not have. Reported apart from the differences: a generated client keeps such a value as
 * a plain string, so it is a deviation worth knowing and not a failed exchange.
 */
export function formatNotes(document, schema, value, at = '', depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 40 || value === null || value === undefined) return [];
  if (schema.$ref) return formatNotes(document, resolveRef(document, schema.$ref), value, at, depth + 1);
  const notes = [];
  if (typeof value === 'string' && schema.format && FORMATS[schema.format] && !FORMATS[schema.format].test(value)) {
    notes.push(`${at || '(body)'}: not a ${schema.format}`);
  }
  for (const part of schema.allOf ?? []) notes.push(...formatNotes(document, part, value, at, depth + 1));
  const alternatives = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
  const match = alternatives.find((option) => validate(document, option, value, at, depth + 1).length === 0);
  if (match) notes.push(...formatNotes(document, match, value, at, depth + 1));
  if (typeOf(value) === 'object') {
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      if (name in value) notes.push(...formatNotes(document, child, value[name], at ? `${at}.${name}` : name, depth + 1));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.slice(0, 50).forEach((item) => notes.push(...formatNotes(document, schema.items, item, `${at}[]`, depth + 1)));
  }
  return notes;
}

/**
 * Compares the field names of a response with the ones the reference names, in both
 * directions, as dotted paths: `declared` are the fields of the reference that the body
 * could have carried at the places it reached, `present` the ones it did carry, `extra`
 * the ones the reference does not name. Most reference fields are optional, so a renamed
 * field passes `validate`; this is what shows it.
 */
export function fieldCoverage(document, schema, value, at = '', depth = 0, out = { declared: new Set(), present: new Set(), extra: new Set() }) {
  if (!schema || typeof schema !== 'object' || depth > 40 || value === null || value === undefined) return out;
  if (schema.$ref) return fieldCoverage(document, resolveRef(document, schema.$ref), value, at, depth + 1, out);
  if (Array.isArray(value)) {
    if (schema.items) value.slice(0, 50).forEach((item) => fieldCoverage(document, schema.items, item, `${at}[]`, depth + 1, out));
    for (const part of schema.allOf ?? []) fieldCoverage(document, part, value, at, depth + 1, out);
    return out;
  }
  if (typeOf(value) !== 'object') return out;
  // The object schema in force: the schema itself, its allOf parts, and the anyOf/oneOf
  // alternative that the value satisfies (or, failing that, the closest one).
  const parts = [];
  const collect = (node, level) => {
    if (!node || typeof node !== 'object' || level > 12) return;
    const resolved = node.$ref ? resolveRef(document, node.$ref) : node;
    parts.push(resolved);
    for (const part of resolved.allOf ?? []) collect(part, level + 1);
    const alternatives = [...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])];
    if (alternatives.length > 0) {
      const scored = alternatives.map((option) => ({ option, errors: validate(document, option, value, at, depth + 1).length }));
      collect(scored.reduce((best, entry) => (entry.errors < best.errors ? entry : best)).option, level + 1);
    }
  };
  collect(schema, 0);
  const known = Object.assign({}, ...parts.map((part) => part.properties ?? {}));
  const open = parts.find((part) => part.additionalProperties && typeof part.additionalProperties === 'object')?.additionalProperties;
  const anything = parts.some((part) => part.additionalProperties === true) || Object.keys(known).length === 0;
  const where = (name) => (at ? `${at}.${name}` : name);
  for (const name of Object.keys(known)) out.declared.add(where(name));
  for (const [name, child] of Object.entries(value)) {
    if (name in known) {
      out.present.add(where(name));
      fieldCoverage(document, known[name], child, where(name), depth + 1, out);
    } else if (open) {
      fieldCoverage(document, open, child, where('*'), depth + 1, out);
    } else if (!anything) {
      out.extra.add(where(name));
    }
  }
  return out;
}

/**
 * A validator for the part of JSON Schema that OpenAPI documents use: type, nullable,
 * enum, const, properties, required, additionalProperties (as a schema), items,
 * allOf, anyOf, oneOf and $ref. Returns a list of `{ path, message }`.
 */
export function validate(document, schema, value, at = '', depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 40) return [];
  if (schema.$ref) {
    // OpenAPI 3.1 lets keywords sit next to $ref (`nullable`, `type: [.., 'null']`): both apply.
    const { $ref, ...siblings } = schema;
    if (value === null && (siblings.nullable === true || [].concat(siblings.type ?? []).includes('null'))) return [];
    const errors = validate(document, resolveRef(document, $ref), value, at, depth + 1);
    const structural = STRUCTURAL.some((keyword) => keyword in siblings);
    return structural ? [...errors, ...validate(document, siblings, value, at, depth + 1)] : errors;
  }
  const errors = [];
  const here = at || '(body)';

  if (value === null) {
    const types = [].concat(schema.type ?? []);
    if (schema.nullable === true || types.includes('null')) return errors;
    if (Array.isArray(schema.enum) && schema.enum.includes(null)) return errors;
    if ('const' in schema && schema.const === null) return errors;
    const alternatives = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
    if (alternatives.some((option) => validate(document, option, null, at, depth + 1).length === 0)) return errors;
    // A schema that constrains nothing ({} or a description only) accepts null as well.
    const constrained = types.length > 0 || alternatives.length > 0 || STRUCTURAL.some((keyword) => keyword in schema);
    if (!constrained) return errors;
    // An allOf whose every part accepts null accepts null.
    if (types.length === 0 && alternatives.length === 0 && Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      if (schema.allOf.every((part) => validate(document, part, null, at, depth + 1).length === 0)) return errors;
    }
    return [{ path: here, message: 'null is not allowed' }];
  }

  for (const part of schema.allOf ?? []) errors.push(...validate(document, part, value, at, depth + 1));
  for (const keyword of ['anyOf', 'oneOf']) {
    const options = schema[keyword];
    if (!Array.isArray(options) || options.length === 0) continue;
    const results = options.map((option) => validate(document, option, value, at, depth + 1));
    if (!results.some((result) => result.length === 0)) {
      const closest = results.reduce((best, result) => (result.length < best.length ? result : best));
      errors.push(...closest.map((error) => ({ ...error, message: `${error.message} (no ${keyword} alternative matches)` })));
    }
  }

  const types = [].concat(schema.type ?? []);
  if (types.length > 0 && !types.some((type) => typeMatches(type, value))) {
    errors.push({ path: here, message: `expected ${types.join(' or ')}, got ${typeOf(value)}` });
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({ path: here, message: `value is not one of the ${schema.enum.length} allowed values` });
  }
  if ('const' in schema && schema.const !== value) errors.push({ path: here, message: 'value is not the expected constant' });

  if (typeOf(value) === 'object') {
    for (const name of schema.required ?? []) {
      if (!(name in value)) errors.push({ path: at ? `${at}.${name}` : name, message: 'required field is missing' });
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      if (name in value) errors.push(...validate(document, child, value[name], at ? `${at}.${name}` : name, depth + 1));
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [name, child] of Object.entries(value)) {
        if (!(name in (schema.properties ?? {}))) {
          errors.push(...validate(document, schema.additionalProperties, child, at ? `${at}.${name}` : name, depth + 1));
        }
      }
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.slice(0, 50).forEach((item, index) => errors.push(...validate(document, schema.items, item, `${at}[${index}]`, depth + 1)));
  }
  return errors;
}

/** Fields the request body carries that the reference request schema does not name. */
export function unknownFields(document, schema, value, at = '', depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 40 || typeOf(value) !== 'object') return [];
  if (schema.$ref) return unknownFields(document, resolveRef(document, schema.$ref), value, at, depth + 1);
  const parts = [schema, ...(schema.allOf ?? [])].map((part) => (part.$ref ? resolveRef(document, part.$ref) : part));
  if (schema.anyOf || schema.oneOf || parts.some((part) => part.additionalProperties)) return [];
  const known = Object.assign({}, ...parts.map((part) => part.properties ?? {}));
  if (Object.keys(known).length === 0) return [];
  const found = [];
  for (const [name, child] of Object.entries(value)) {
    const where = at ? `${at}.${name}` : name;
    if (!(name in known)) found.push(where);
    else found.push(...unknownFields(document, known[name], child, where, depth + 1));
  }
  return found;
}

function jsonSchemaOf(content) {
  if (!content) return null;
  const entry = content['application/json'] ?? Object.entries(content).find(([type]) => /json/.test(type))?.[1];
  return entry?.schema ?? null;
}

export function loadReference(file) {
  const text = readFileSync(file, 'utf8');
  const document = /^\s*\{/.test(text) ? JSON.parse(text) : parseYaml(text);
  const operations = new Map();
  for (const [route, item] of Object.entries(document.paths ?? {})) {
    for (const method of METHODS) {
      const operation = item?.[method];
      if (!operation) continue;
      const body = operation.requestBody?.$ref ? resolveRef(document, operation.requestBody.$ref) : operation.requestBody;
      const responses = {};
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        const resolved = response?.$ref ? resolveRef(document, response.$ref) : response;
        // Status keys are compared in upper case, so `2xx` and `2XX` are the same entry.
        responses[String(status).toUpperCase()] = {
          schema: jsonSchemaOf(resolved?.content),
          hasContent: Boolean(resolved?.content),
          mediaTypes: Object.keys(resolved?.content ?? {}).map((type) => type.split(';')[0].trim().toLowerCase()),
        };
      }
      // Parameters of the path item apply to each of its operations; the operation wins.
      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])].map((parameter) =>
        parameter?.$ref ? resolveRef(document, parameter.$ref) : parameter,
      );
      // Keyed by the literal route: two routes that differ only in a parameter name in
      // different positions must not overwrite each other.
      operations.set(`${method.toUpperCase()} ${route}`, {
        method: method.toUpperCase(),
        path: route,
        hidden: operation['x-hidden'] === true || item['x-hidden'] === true,
        request: jsonSchemaOf(body?.content),
        requestTypes: Object.keys(body?.content ?? {}).map((type) => type.split(';')[0].trim().toLowerCase()),
        query: parameters.filter((parameter) => parameter?.in === 'query').map((parameter) => parameter.name),
        responses,
      });
    }
  }
  return { document, operations };
}

export function readTraffic(files) {
  const exchanges = [];
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.trim()) exchanges.push(JSON.parse(line));
    }
  }
  return exchanges;
}

/** Matches a concrete request path against the reference operations. */
function findOperation(operations, method, requestPath) {
  const segments = requestPath.split('?')[0].split('/').filter(Boolean);
  let best = null;
  for (const operation of operations.values()) {
    if (operation.method !== String(method).toUpperCase()) continue;
    const pattern = operation.path.split('/').filter(Boolean);
    if (pattern.length !== segments.length) continue;
    let fixed = 0;
    let ok = true;
    for (let index = 0; index < pattern.length && ok; index += 1) {
      if (/^\{.*\}$/.test(pattern[index])) continue;
      if (pattern[index] === segments[index]) fixed += 1;
      else ok = false;
    }
    if (ok && (!best || fixed > best.fixed)) best = { operation, fixed };
  }
  return best?.operation ?? null;
}

export function evaluate(reference, exchanges) {
  const results = new Map();
  let unmatched = 0;
  for (const exchange of exchanges) {
    const operation = findOperation(reference.operations, exchange.method, exchange.path);
    if (!operation) {
      unmatched += 1;
      continue;
    }
    const key = `${operation.method} ${operation.path}`;
    const entry = results.get(key) ?? {
      method: operation.method,
      path: operation.path,
      exchanges: 0,
      statuses: {},
      failures: new Map(),
      extraRequestFields: new Set(),
      extraQueryParameters: new Set(),
      unlistedStatuses: new Set(),
      errorBodyNotes: new Set(),
      formatNotes: new Set(),
      coverage: { declared: new Set(), present: new Set(), extra: new Set() },
      clients: new Set(),
    };
    results.set(key, entry);
    entry.exchanges += 1;
    entry.statuses[exchange.status] = (entry.statuses[exchange.status] ?? 0) + 1;
    if (exchange.client) entry.clients.add(exchange.client);
    for (const name of exchange.query ?? []) {
      if (!operation.query.includes(name)) entry.extraQueryParameters.add(name);
    }
    const isJson = (type) => /(^|[/+])json$/.test(type ?? '');
    const accepts = (types, type) => types.some((listed) => listed === type || listed === '*/*' || (listed.endsWith('/*') && type.startsWith(listed.slice(0, -1))));

    const note = (kind, errors) => {
      for (const error of errors) {
        const label = `${kind} ${error.path.replace(/\[\d+\]/g, '[]')}: ${error.message}`;
        entry.failures.set(label, (entry.failures.get(label) ?? 0) + 1);
      }
    };
    const success = exchange.status >= 200 && exchange.status < 300;
    if (success && operation.request && exchange.requestBody !== undefined && exchange.requestBody !== null) {
      note('request', validate(reference.document, operation.request, exchange.requestBody));
      for (const field of unknownFields(reference.document, operation.request, exchange.requestBody)) entry.extraRequestFields.add(field);
    }
    const listed = (status) => operation.responses[String(status)] ?? operation.responses[`${String(status)[0]}XX`] ?? operation.responses.DEFAULT;
    if (success) {
      const response = listed(exchange.status);
      // Older traffic files carry no media type; then only the parsed body can be judged.
      const type = exchange.responseType ?? (exchange.responseBody !== undefined ? 'application/json' : undefined);
      if (!response) {
        note('response', [{ path: '(status)', message: `status ${exchange.status} is not one the reference lists (${Object.keys(operation.responses).join(', ')})` }]);
      } else if (response.mediaTypes.length > 0 && type && !accepts(response.mediaTypes, type)) {
        note('response', [{ path: '(body)', message: `media type ${type} is not one the reference lists (${response.mediaTypes.join(', ')})` }]);
      } else if (response.mediaTypes.length > 0 && !type && exchange.responseBytes === 0) {
        note('response', [{ path: '(body)', message: `empty body, the reference describes ${response.mediaTypes.join(', ')}` }]);
      } else if (response.schema && (isJson(type) || response.mediaTypes.every(isJson))) {
        // The JSON schema applies when the answer is JSON, or when JSON is all the reference offers.
        if (exchange.responseBody === undefined) note('response', [{ path: '(body)', message: 'expected a JSON body' }]);
        else {
          note('response', validate(reference.document, response.schema, exchange.responseBody));
          for (const text of formatNotes(reference.document, response.schema, exchange.responseBody)) entry.formatNotes.add(text);
          fieldCoverage(reference.document, response.schema, exchange.responseBody, '', 0, entry.coverage);
        }
      }
    } else {
      // Refusals do not decide the level; what is recorded is whether the reference knows
      // the status and whether the error body has the shape the reference gives it.
      const response = listed(exchange.status);
      if (!response) entry.unlistedStatuses.add(String(exchange.status));
      else if (response.schema && exchange.responseBody !== undefined) {
        for (const error of validate(reference.document, response.schema, exchange.responseBody)) {
          entry.errorBodyNotes.add(`${exchange.status} ${error.path.replace(/\[\d+\]/g, '[]')}: ${error.message}`);
        }
      }
    }
  }
  const operations = [...reference.operations.values()]
    .map((operation) => {
      const entry = results.get(`${operation.method} ${operation.path}`);
      if (!entry) return { method: operation.method, path: operation.path, level: 'not exercised', exchanges: 0, ...(operation.hidden ? { hidden: true } : {}) };
      const failures = [...entry.failures.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
      const seen2xx = Object.entries(entry.statuses).some(([status]) => Number(status) >= 200 && Number(status) < 300);
      return {
        method: entry.method,
        path: entry.path,
        ...(operation.hidden ? { hidden: true } : {}),
        level: !seen2xx ? 'no successful call' : failures.length === 0 ? 'validated' : 'differences',
        exchanges: entry.exchanges,
        statuses: entry.statuses,
        clients: [...entry.clients].sort(),
        failures,
        extraRequestFields: [...entry.extraRequestFields].sort(),
        extraQueryParameters: [...entry.extraQueryParameters].sort(),
        // Informative, they do not change the level:
        unlistedStatuses: [...entry.unlistedStatuses].sort(),
        errorBodyNotes: [...entry.errorBodyNotes].sort(),
        formatNotes: [...entry.formatNotes].sort(),
        referenceFieldsNeverReturned: [...entry.coverage.declared].filter((name) => !entry.coverage.present.has(name)).sort(),
        fieldsOutsideTheReference: [...entry.coverage.extra].sort(),
      };
    })
    .sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path < b.path ? -1 : 1));
  return { operations, unmatched, total: exchanges.length };
}

async function main() {
  const args = process.argv.slice(2);
  const out = readFlag(args, '--out');
  const [referenceFile, ...trafficFiles] = args;
  if (!referenceFile || trafficFiles.length === 0) {
    console.error('Usage: node schema-validate.mjs <reference openapi> <traffic.jsonl> [more.jsonl ...] [--out <file>]');
    process.exit(2);
  }
  const inside = path.relative(REPO_ROOT, path.resolve(referenceFile));
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) {
    console.error('The reference file must stay outside the repository.');
    process.exit(2);
  }
  const result = evaluate(loadReference(path.resolve(referenceFile)), readTraffic(trafficFiles));
  const count = (level) => result.operations.filter((operation) => operation.level === level).length;
  const summary = {
    operations: result.operations.length,
    validated: count('validated'),
    differences: count('differences'),
    noSuccessfulCall: count('no successful call'),
    notExercised: count('not exercised'),
    exchanges: result.total,
    exchangesOutsideTheReference: result.unmatched,
  };
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify({ summary, operations: result.operations }, null, 1)}\n`);
  console.log(JSON.stringify(summary));
  for (const operation of result.operations.filter((entry) => entry.level === 'differences')) {
    console.log(`${operation.method} ${operation.path}`);
    for (const failure of operation.failures.slice(0, 12)) console.log(`    ${failure.label} (x${failure.count})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
