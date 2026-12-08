#!/usr/bin/env node
// Exports the OpenAPI document served by the platform.
//
//   node export-openapi.mjs [--out <file>]
//
// Starts the platform on a free loopback port with a temporary data directory,
// downloads /v1/openapi.json and writes it formatted. The output does not
// depend on the port that happened to be free: the server URL is rewritten to
// the default one.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, importBuilt, readFlag, startThrowawayPlatform } from './lib.mjs';

const args = process.argv.slice(2);
const out = path.resolve(readFlag(args, '--out') ?? path.join(REPO_ROOT, 'docs/api/openapi.json'));

const { DEFAULT_PORT } = await importBuilt('packages/platform/dist/index.js');
const running = await startThrowawayPlatform();
let document;
try {
  const response = await fetch(`${running.platform.url}/v1/openapi.json`, {
    headers: { 'bonnie-api-key': running.platform.apiKey },
  });
  if (!response.ok) throw new Error(`GET /v1/openapi.json answered HTTP ${response.status}.`);
  document = await response.json();
} finally {
  await running.close();
}

document.servers = [{ url: `http://127.0.0.1:${DEFAULT_PORT}` }];

mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

const operations = Object.values(document.paths ?? {}).reduce((count, item) => count + Object.keys(item).length, 0);
console.log(`Wrote ${path.relative(REPO_ROOT, out)}: ${Object.keys(document.paths ?? {}).length} paths, ${operations} operations.`);
