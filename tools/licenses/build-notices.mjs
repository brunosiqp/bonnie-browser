// Builds THIRD_PARTY_NOTICES.md from the production dependencies installed in the workspace.
//
//   node tools/licenses/build-notices.mjs [--root <dir>] [--check]
//
// The package list comes from `pnpm -r licenses list --prod --json`, run at the repository root.
// The recursive flag is required: the root project has no production dependencies of its own, so
// the non-recursive form prints an empty object.
//
// Exit codes: 0 on success, 1 when a forbidden licence (AGPL, SSPL) is present or pnpm fails.
// Licences outside the expected set are listed as warnings and do not fail the run.
// `--check` validates only and leaves the notices file untouched.
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const rootFlag = args.indexOf('--root');
const root = rootFlag >= 0 && args[rootFlag + 1] ? resolve(args[rootFlag + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const checkOnly = args.includes('--check');
const OUTPUT = 'THIRD_PARTY_NOTICES.md';

const FORBIDDEN = /AGPL|SSPL/i;
const EXPECTED = [/^MIT$/, /^ISC$/, /^BSD(-.+)?$/, /^Apache-2\.0$/, /^MPL-2\.0$/, /^0BSD$/, /^BlueOak-1\.0\.0$/, /^CC0-1\.0$/, /^Unlicense$/, /^Python-2\.0$/];

/** Splits an SPDX expression such as `(MIT OR Apache-2.0)` into its licence identifiers. */
function identifiers(expression) {
  return String(expression)
    .replace(/[()]/g, ' ')
    .split(/\s+(?:OR|AND|WITH)\s+/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isExpected(expression) {
  const ids = identifiers(expression);
  return ids.length > 0 && ids.every((id) => EXPECTED.some((pattern) => pattern.test(id)));
}

function urlFor(entry) {
  const candidate = typeof entry.homepage === 'string' ? entry.homepage.trim() : '';
  if (/^https?:\/\//i.test(candidate)) return candidate;
  return `https://www.npmjs.com/package/${entry.name}`;
}

const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

let raw;
try {
  raw = execSync('pnpm -r licenses list --prod --json', {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
} catch (error) {
  console.error(`build-notices: pnpm failed: ${error.message}`);
  process.exit(1);
}

let grouped;
try {
  grouped = JSON.parse(raw.slice(raw.indexOf('{')));
} catch (error) {
  console.error(`build-notices: could not parse the pnpm output: ${error.message}`);
  process.exit(1);
}

const rows = [];
for (const [group, entries] of Object.entries(grouped)) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    const license = entry.license || group || 'UNKNOWN';
    const versions = Array.isArray(entry.versions) && entry.versions.length > 0 ? entry.versions : [entry.version ?? 'unknown'];
    for (const version of versions) rows.push({ name: entry.name, version, license, url: urlFor(entry) });
  }
}
rows.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en', { numeric: true }));

if (rows.length === 0) {
  console.error('build-notices: pnpm reported no production dependencies. Run `pnpm install` first.');
  process.exit(1);
}

const counts = new Map();
for (const row of rows) counts.set(row.license, (counts.get(row.license) ?? 0) + 1);
const summary = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en'));

const forbidden = rows.filter((row) => FORBIDDEN.test(row.license));
const unusual = rows.filter((row) => !FORBIDDEN.test(row.license) && !isExpected(row.license));

if (!checkOnly) {
  const lines = [
    '# Third-party notices',
    '',
    'Bonnie Browser is distributed under the Apache License 2.0. It depends on the third-party packages',
    'listed below, each under its own licence. The full licence text of every package ships inside the',
    'package itself, under `node_modules/<name>/`.',
    '',
    'This file is produced by `node tools/licenses/build-notices.mjs` from the production dependencies',
    'installed in the workspace. Do not edit it by hand. It does not cover Electron, Chromium or Node.js',
    'themselves; their notices ship with the Electron distribution (`LICENSE` and `LICENSES.chromium.html`).',
    '',
    'Scope: `dependencies` and `optionalDependencies` of every workspace project, including test and',
    'tooling projects, so the list is a superset of what the installer carries. Packages declared under',
    '`devDependencies` are not listed, even when a bundler copies them into the shipped application.',
    '',
    `Packages: ${rows.length}`,
    '',
    '## Summary',
    '',
    '| Licence | Packages |',
    '|---|---|',
    ...summary.map(([license, count]) => `| ${cell(license)} | ${count} |`),
    '',
    '## Packages',
    '',
    '| Name | Version | Licence | URL |',
    '|---|---|---|---|',
    ...rows.map((row) => `| ${cell(row.name)} | ${cell(row.version)} | ${cell(row.license)} | <${row.url}> |`),
    '',
  ];
  writeFileSync(join(root, OUTPUT), lines.join('\n'), 'utf8');
}

console.log(`build-notices: ${rows.length} packages${checkOnly ? '' : `, wrote ${OUTPUT}`}`);
for (const [license, count] of summary) console.log(`  ${String(count).padStart(4)}  ${license}`);

if (unusual.length > 0) {
  console.warn(`build-notices: ${unusual.length} package(s) with a licence outside the expected set:`);
  for (const row of unusual) console.warn(`  ${row.name}@${row.version}: ${row.license}`);
}
if (forbidden.length > 0) {
  console.error(`build-notices: ${forbidden.length} package(s) with a forbidden licence (AGPL / SSPL):`);
  for (const row of forbidden) console.error(`  ${row.name}@${row.version}: ${row.license}`);
  process.exit(1);
}
