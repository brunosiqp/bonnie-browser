// Builds the Windows release artifacts and their integrity files.
//   node tools/release/build-release.mjs [--skip-build]
// Output in release/: installer, portable build, update manifest, SBOM (CycloneDX JSON) and
// SHA256SUMS.txt covering every file meant to be attached to a GitHub release.
import { execSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const releaseDir = join(root, 'release');
const desktop = join(root, 'apps', 'desktop');
const version = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version;
const run = (command, cwd = root) => execSync(command, { cwd, stdio: 'inherit' });

if (!process.argv.includes('--skip-build')) {
  run('pnpm -r build');
  run('pnpm exec electron-builder --win --publish never', desktop);
}

// ------------------------------------------------------------------ SBOM
const raw = execSync('pnpm -r licenses list --prod --json', { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const grouped = JSON.parse(raw.slice(raw.indexOf('{')));
const components = [];
for (const [group, entries] of Object.entries(grouped)) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const v of entry.versions?.length ? entry.versions : [entry.version ?? 'unknown']) {
      components.push({
        type: 'library',
        name: entry.name,
        version: v,
        purl: `pkg:npm/${entry.name.replace(/^@/, '%40')}@${v}`,
        licenses: [{ license: { name: entry.license || group } }],
      });
    }
  }
}
components.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
const electronVersion = JSON.parse(readFileSync(join(desktop, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
components.unshift({ type: 'framework', name: 'electron', version: electronVersion, purl: `pkg:npm/electron@${electronVersion}`, licenses: [{ license: { id: 'MIT' } }] });
const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: { type: 'application', name: 'bonnie-browser', version, licenses: [{ license: { id: 'Apache-2.0' } }] },
  },
  components,
};
const sbomName = `Bonnie-${version}-sbom.cdx.json`;
writeFileSync(join(releaseDir, sbomName), JSON.stringify(sbom, null, 2));

// ------------------------------------------------------------- checksums
const wanted = (name) => name.includes(`-${version}-`) || name === 'latest.yml';
const files = readdirSync(releaseDir).filter((name) => wanted(name) && /\.(exe|blockmap|yml|json)$/.test(name)).sort();
const lines = files.map((name) => `${createHash('sha256').update(readFileSync(join(releaseDir, name))).digest('hex')}  ${name}`);
writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);

for (const required of [`Bonnie-Setup-${version}-x64.exe`, `Bonnie-Portable-${version}-x64.exe`, 'latest.yml']) {
  if (!existsSync(join(releaseDir, required))) {
    console.error(`build-release: missing ${required}`);
    process.exit(1);
  }
}
console.log(`build-release: version ${version}, ${components.length} SBOM components`);
for (const line of lines) console.log(`  ${line}`);
