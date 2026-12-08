// Bundles the command line client into one file that ships inside the installed app, where it
// runs on the app's own runtime (see resources/cli/bonnie.cmd).
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'out', 'cli');
mkdirSync(outDir, { recursive: true });
await build({
  entryPoints: [join(here, '..', '..', '..', 'packages', 'cli', 'dist', 'cli.js')],
  outfile: join(outDir, 'bonnie.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // `bonnie serve` is not offered by the bundled copy: the app itself runs the platform.
  external: ['@bonnie/platform'],
  logLevel: 'warning',
});
copyFileSync(join(here, 'bonnie.cmd'), join(outDir, 'bonnie.cmd'));
console.log('bundled the command line client');