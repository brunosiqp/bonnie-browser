#!/usr/bin/env node
// Builds the compatibility matrix between a reference API description and the
// routes registered on the platform.
//
//   node compat-matrix.mjs <reference openapi .yaml|.json> [--out <file>] [--validation <file>]
//
// `--validation` names the result of tools/contract/schema-validate.mjs (default:
// docs/api/validation.json). It adds the third level, "validated by schema".
//
// The reference file is only read: nothing but the method and the path of each
// operation is taken from it, and it is never copied anywhere.
//
// Status of a reference route:
//   implemented  registered on the platform and not answering 501
//   stub (501)   registered, but the handler only answers 501
//   missing      not registered
//
// How 501 is told apart without side effects:
//   - every route: the source of the built handler is inspected for a 501;
//   - GET routes only: the route is also called once with the API key on a
//     throwaway platform (temporary data directory, no browser session).
// Nothing but GET is ever sent, so no handler that changes state runs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, importBuilt, readFlag, startThrowawayPlatform } from './lib.mjs';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PROBE_PARAM = 'contract-probe-0000';

/** `/a/{x}/b/:y/` and `/a/{z}/b/{w}` both become `/a/{}/b/{}`. */
export function normalizePath(route) {
  const normalized = route
    .trim()
    .replace(/\{[^/}]+\}/g, '{}')
    .replace(/:[A-Za-z0-9_]+/g, '{}');
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

const routeKey = (method, route) => `${method.toUpperCase()} ${normalizePath(route)}`;

/** `/v1/sessions/:session_id` → `/v1/sessions/{session_id}` */
const displayPath = (route) => route.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

/** First fixed segment after the version prefix: `/v1/sessions/{id}/tags` → `sessions`. */
export function areaOf(route) {
  const segments = route.split('/').filter(Boolean);
  const rest = /^v\d+$/.test(segments[0] ?? '') ? segments.slice(1) : segments;
  const first = rest.find((segment) => !segment.startsWith('{') && !segment.startsWith(':'));
  return first ?? 'root';
}

/**
 * Reads method + path pairs from an OpenAPI document. YAML is scanned line by
 * line (the `paths` mapping, its keys and the HTTP method keys below them), so
 * no YAML library is needed and nothing else of the file is interpreted.
 */
export function readReferenceRoutes(file) {
  const text = readFileSync(file, 'utf8');
  const routes = [];
  if (/^\s*\{/.test(text)) {
    for (const [route, item] of Object.entries(JSON.parse(text).paths ?? {})) {
      for (const method of Object.keys(item ?? {})) {
        if (METHODS.includes(method.toUpperCase())) routes.push({ method: method.toUpperCase(), path: route });
      }
    }
    return routes;
  }
  let inPaths = false;
  let pathIndent = -1;
  let current = null;
  let methodIndent = -1;
  const seen = new Set();
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      inPaths = /^paths:\s*$/.test(line);
      pathIndent = -1;
      current = null;
      continue;
    }
    if (!inPaths) continue;
    if (pathIndent === -1) pathIndent = indent;
    if (indent === pathIndent) {
      const match = /^(?:"([^"]+)"|'([^']+)'|(\/[^\s:]*)):\s*$/.exec(line);
      current = match ? (match[1] ?? match[2] ?? match[3]) : null;
      continue;
    }
    if (current && indent > pathIndent) {
      // Only the first nesting level below a path holds its operations.
      if (methodIndent === -1) methodIndent = indent;
      if (indent !== methodIndent) continue;
      const match = /^([a-z]+):\s*$/.exec(line);
      if (!match || !METHODS.includes(match[1].toUpperCase())) continue;
      const key = `${match[1].toUpperCase()} ${current}`;
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push({ method: match[1].toUpperCase(), path: current });
    }
  }
  return routes;
}

function mentions501(handler) {
  const source = Function.prototype.toString.call(handler);
  return /\b501\b/.test(source) || /\bnotImplemented\(/.test(source);
}

/** Calls every registered GET route once and returns the keys that answered 501. */
async function probeGetRoutes(definitions) {
  const running = await startThrowawayPlatform({ rateLimit: { requestsPerMinute: 100_000 } });
  const answered501 = new Set();
  const statuses = new Map();
  try {
    for (const definition of definitions) {
      if (definition.method !== 'GET') continue;
      const url = running.platform.url + definition.path.replace(/:[A-Za-z0-9_]+/g, PROBE_PARAM);
      let status = 0;
      try {
        const response = await fetch(url, {
          headers: { 'bonnie-api-key': running.platform.apiKey },
          signal: AbortSignal.timeout(5000),
        });
        status = response.status;
        await response.arrayBuffer().catch(() => undefined);
      } catch {
        status = 0; // No answer within the time limit: not a 501.
      }
      statuses.set(routeKey('GET', definition.path), status);
      if (status === 501) answered501.add(routeKey('GET', definition.path));
    }
  } finally {
    await running.close();
  }
  return { answered501, statuses };
}

function table(rows) {
  const lines = ['| Method | Path | Status |', '| --- | --- | --- |'];
  for (const row of rows) lines.push(`| ${row.method} | \`${row.path}\` | ${row.status} |`);
  return lines.join('\n');
}

const mark = (value) => (value ? 'yes' : 'no');

/** One row per reference route with the three levels side by side. */
function levelTable(rows) {
  const lines = ['| Method | Path | Registered | Implemented | Validated by schema |', '| --- | --- | :---: | :---: | --- |'];
  for (const row of rows) {
    lines.push(`| ${row.method} | \`${row.path}\` | ${mark(row.registered)} | ${mark(row.implemented)} | ${row.validation} |`);
  }
  return lines.join('\n');
}

/** Why a route answers 501. Keyed by the normalized route. */
const STUB_REASONS = {
  'GET /v1/agent-access/appendix/{}':
    'The reference service publishes supplementary access documents of its own here. A local platform has no such documents, and inventing them would mislead the agents that read them.',
  'POST /v2/tasks/generate':
    'Generating a task from a description needs a language model, and no model is included. Tasks are written as definitions, or recorded, and the browsing agent runs with a provider that the user adds.',
  'GET /v2/tasks/{}/generation-status': 'Status of the generation above. It exists only together with it.',
};

/** Turns the output of schema-validate.mjs into a label per normalized route. */
function readValidation(file) {
  if (!file) return null;
  const { summary, operations } = JSON.parse(readFileSync(file, 'utf8'));
  const labels = new Map();
  for (const operation of operations) {
    // The reference marks most response fields optional, so a body with other field names
    // still passes its schema. When the platform returned fields the reference does not
    // name and never returned fields it does name, the shapes differ: not validated.
    const never = operation.referenceFieldsNeverReturned ?? [];
    const outside = operation.fieldsOutsideTheReference ?? [];
    if (operation.level === 'validated' && never.length > 0 && outside.length > 0) {
      operation.level = 'differences';
      operation.failures = [
        ...never.slice(0, 8).map((field) => ({ label: `response ${field}: named by the reference, never returned`, count: 1 })),
        ...outside.slice(0, 8).map((field) => ({ label: `response ${field}: returned, not named by the reference`, count: 1 })),
      ];
    }
    const clients = operation.clients?.length ? ` (${operation.clients.join(', ')})` : '';
    const label =
      operation.level === 'validated'
        ? `yes${clients}`
        : operation.level === 'differences'
          ? `differences: ${operation.failures.length}`
          : operation.level === 'no successful call'
            ? 'no: no successful call'
            : 'no: not exercised';
    labels.set(routeKey(operation.method, operation.path), { label, operation });
  }
  return { summary, labels };
}

const bySortKey = (left, right) =>
  left.path === right.path ? METHODS.indexOf(left.method) - METHODS.indexOf(right.method) : left.path < right.path ? -1 : 1;

function groupByArea(rows) {
  const areas = new Map();
  for (const row of rows) {
    const area = areaOf(row.path);
    areas.set(area, [...(areas.get(area) ?? []), row]);
  }
  return [...areas.entries()].sort(([left], [right]) => (left < right ? -1 : 1));
}

async function main() {
  const args = process.argv.slice(2);
  const out = path.resolve(readFlag(args, '--out') ?? path.join(REPO_ROOT, 'docs/api/compatibility.md'));
  const validationFile = readFlag(args, '--validation') ?? path.join(REPO_ROOT, 'docs/api/validation.json');
  const validation = existsSync(validationFile) ? readValidation(validationFile) : null;
  const referenceFile = args[0];
  if (!referenceFile) {
    console.error('Usage: node compat-matrix.mjs <reference openapi .yaml|.json> [--out <file>]');
    process.exit(2);
  }
  const resolvedReference = path.resolve(referenceFile);
  if (!path.relative(REPO_ROOT, resolvedReference).startsWith('..') && !path.isAbsolute(path.relative(REPO_ROOT, resolvedReference))) {
    console.error('The reference file must stay outside the repository.');
    process.exit(2);
  }

  const reference = readReferenceRoutes(resolvedReference);
  if (reference.length === 0) throw new Error('No routes found in the reference document.');

  const { allRoutes } = await importBuilt('packages/platform/dist/api/server.js');
  const definitions = allRoutes();
  const { answered501, statuses } = await probeGetRoutes(definitions);

  // Every registered path, aliases included, by normalized key.
  const registered = new Map();
  const disagreements = [];
  for (const definition of definitions) {
    const bySource = mentions501(definition.handler);
    const byProbe = definition.method === 'GET' ? answered501.has(routeKey('GET', definition.path)) : null;
    if (byProbe !== null && byProbe !== bySource) {
      disagreements.push(`${definition.method} ${displayPath(definition.path)} (source: ${bySource}, probe: HTTP ${statuses.get(routeKey('GET', definition.path))})`);
    }
    const stub = byProbe ?? bySource;
    for (const [index, route] of [definition.path, ...(definition.aliases ?? [])].entries()) {
      const key = routeKey(definition.method, route);
      if (!registered.has(key)) {
        registered.set(key, { method: definition.method, path: displayPath(route), stub, alias: index > 0, hidden: definition.hidden === true });
      }
    }
  }

  const matched = new Set();
  const rows = reference
    .map((route) => {
      const key = routeKey(route.method, route.path);
      const found = registered.get(key);
      if (found) matched.add(key);
      const checked = validation?.labels.get(key);
      return {
        method: route.method,
        path: route.path,
        key,
        status: !found ? 'missing' : found.stub ? 'stub (501)' : 'implemented',
        registered: Boolean(found),
        implemented: Boolean(found) && !found.stub,
        validated: checked?.operation.level === 'validated',
        validation: !found ? 'no' : found.stub ? 'no: answers 501' : (checked?.label ?? 'no: not exercised'),
        failures: checked?.operation.level === 'differences' ? checked.operation.failures : [],
      };
    })
    .sort(bySortKey);

  const extras = [...registered.entries()]
    .filter(([key, route]) => !matched.has(key) && !route.alias)
    .map(([, route]) => ({ method: route.method, path: route.path, status: route.stub ? 'stub (501)' : 'implemented' }))
    .sort(bySortKey);

  const count = (status) => rows.filter((row) => row.status === status).length;
  const total = rows.length;
  const implemented = count('implemented');
  const stubs = count('stub (501)');
  const missing = count('missing');
  const percent = (value) => `${((value / total) * 100).toFixed(1)}%`;
  const validatedCount = rows.filter((row) => row.validated).length;

  const lines = [
    '# API compatibility matrix',
    '',
    'Routes of the reference API compared with the routes registered on the platform.',
    'A route matches when the method and the path are equal once parameter names are ignored',
    '(`{id}`, `{session_id}` and `:sessionId` are the same placeholder).',
    '',
    'Produced by `tools/contract/compat-matrix.mjs`; do not edit by hand.',
    '',
    '## The three levels',
    '',
    'Every route of the reference API is rated on three levels. Each level includes the one before it.',
    '',
    '1. **Registered.** The platform has a route with the same method and path.',
    '2. **Implemented.** The route does its work. A registered route that is not implemented answers `501`.',
    '3. **Validated by schema.** A client library of the reference API called the route on a running platform,',
    '   at least one call succeeded, and every request body and every successful response body matched the',
    '   schemas of the reference description. The label names the client that made the calls.',
    '',
    'A route that is implemented but not validated is not known to be wrong. Either no client called it in the',
    'validation run, no call succeeded there (some routes need a language model, a third-party account or a',
    'second machine), or a field differed. Differences are listed at the end.',
    '',
    '## Summary',
    '',
    '| Level | Routes | Share |',
    '| --- | ---: | ---: |',
    `| 1. registered | ${implemented + stubs} | ${percent(implemented + stubs)} |`,
    `| 2. implemented | ${implemented} | ${percent(implemented)} |`,
    `| 3. validated by schema | ${validatedCount} | ${percent(validatedCount)} |`,
    `| **reference API total** | **${total}** | 100.0% |`,
    '',
    `Not registered: ${missing}. Registered and answering \`501\`: ${stubs}.`,
    `Routes of the platform that the reference API does not have: ${extras.length}.`,
  ];
  if (validation) {
    lines.push(
      '',
      `The validation run recorded ${validation.summary.exchanges} calls. Of the implemented routes, ` +
        `${rows.filter((row) => row.implemented && row.failures.length > 0).length} showed a difference, ` +
        `${rows.filter((row) => row.implemented && row.validation === 'no: no successful call').length} had no successful call and ` +
        `${rows.filter((row) => row.implemented && row.validation === 'no: not exercised').length} were not called.`,
    );
  } else {
    lines.push('', 'No validation run is recorded, so level 3 is empty.');
  }

  lines.push('', '## Routes that answer 501', '');
  const stubRows = rows.filter((row) => row.status === 'stub (501)');
  if (stubRows.length === 0) lines.push('None.');
  else {
    lines.push('| Method | Path | Reason |', '| --- | --- | --- |');
    for (const row of stubRows) lines.push(`| ${row.method} | \`${row.path}\` | ${STUB_REASONS[row.key] ?? 'No local implementation.'} |`);
  }

  lines.push('', '## Reference API routes by area', '', '| Area | Registered | Implemented | Validated | Total |', '| --- | ---: | ---: | ---: | ---: |');
  const areas = groupByArea(rows);
  for (const [area, areaRows] of areas) {
    const of = (field) => areaRows.filter((row) => row[field]).length;
    lines.push(`| ${area} | ${of('registered')} | ${of('implemented')} | ${of('validated')} | ${areaRows.length} |`);
  }
  for (const [area, areaRows] of areas) lines.push('', `### ${area}`, '', levelTable(areaRows));

  const differing = rows.filter((row) => row.failures.length > 0);
  lines.push('', '## Differences found by the validation run', '');
  if (differing.length === 0) lines.push('None.');
  for (const row of differing) {
    lines.push(`### ${row.method} \`${row.path}\``, '');
    for (const failure of row.failures.slice(0, 15)) lines.push(`- ${failure.label}`);
    lines.push('');
  }

  lines.push('', '## Routes only the platform has', '');
  if (extras.length === 0) lines.push('None.');
  for (const [area, areaRows] of groupByArea(extras)) lines.push(`### ${area}`, '', table(areaRows), '');

  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${lines.join('\n').trimEnd()}\n`, 'utf8');

  console.log(`Wrote ${path.relative(REPO_ROOT, out)}`);
  console.log(JSON.stringify({ reference: total, implemented, stub: stubs, missing, validated: validatedCount, extras: extras.length, registered: definitions.length }));
  if (disagreements.length) {
    console.log('Source inspection and GET probe disagree (the probe wins):');
    for (const entry of disagreements) console.log(`  ${entry}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
