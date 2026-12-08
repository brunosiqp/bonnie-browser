// Renders assets/brand/icon.svg to PNG sizes and a Windows .ico. Run with: electron tools/brand/build-icons.cjs
const { app, BrowserWindow } = require('electron');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const svg = readFileSync(join(root, 'assets/brand/icon.svg'), 'utf8');
const outDir = join(root, 'assets/brand/png');
const scratch = mkdtempSync(join(tmpdir(), 'bonnie-icons-'));
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();
// Windows are created and destroyed one at a time; keep the app alive in between.
app.on('window-all-closed', () => {});

async function render(size) {
  const win = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  const html = `<html><body style="margin:0;background:transparent;overflow:hidden"><img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" width="${size}" height="${size}"></body></html>`;
  const file = join(scratch, `icon-${size}.html`);
  writeFileSync(file, html);
  await win.loadFile(file);
  await new Promise((r) => setTimeout(r, 250));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  win.destroy();
  return image.resize({ width: size, height: size }).toPNG();
}

function ico(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  const dir = entries.map(({ size, png }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += png.length;
    return e;
  });
  return Buffer.concat([header, ...dir, ...entries.map((e) => e.png)]);
}

process.on('unhandledRejection', (error) => {
  console.error(error);
  app.exit(1);
});

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const entries = [];
  for (const size of sizes) {
    const png = await render(size);
    writeFileSync(join(outDir, `icon-${size}.png`), png);
    entries.push({ size, png });
  }
  writeFileSync(join(root, 'assets/brand/icon.ico'), ico(entries.filter((e) => e.size <= 256)));
  const resources = join(root, 'apps/desktop/resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, 'icon.png'), entries.find((e) => e.size === 512).png);
  writeFileSync(join(resources, 'icon.ico'), ico(entries.filter((e) => e.size <= 256)));
  rmSync(scratch, { recursive: true, force: true });
  console.log('icons written');
  app.quit();
});