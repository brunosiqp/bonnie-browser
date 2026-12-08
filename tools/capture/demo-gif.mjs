// Builds the README animation from the screenshots made by screens.mjs.
//   node tools/capture/demo-gif.mjs [screenshotsDir]      (default: docs/screenshots)
// Windows only: frames are scaled and encoded by the imaging classes that ship with the system,
// then this script adds what that encoder leaves out (frame delays and endless looping).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dir = resolve(process.argv[2] ?? join(root, 'docs/screenshots'));
const frames = ['browser-light', 'sidebar-light', 'start-page-light', 'settings-light', 'browser-dark', 'agent-session-dark', 'agent-dashboard-dark'];
const out = join(dir, 'tour.gif');
const WIDTH = 880;
const HEIGHT = 573;
const DELAY = 220; // hundredths of a second per frame

const script = `
$ErrorActionPreference = 'Stop'
$job = $env:BONNIE_GIF_JOB | ConvertFrom-Json
Add-Type -AssemblyName PresentationCore, WindowsBase, System.Drawing
$encoder = New-Object System.Windows.Media.Imaging.GifBitmapEncoder
foreach ($file in $job.frames) {
  $source = [System.Drawing.Image]::FromFile($file)
  $canvas = New-Object System.Drawing.Bitmap ${WIDTH}, ${HEIGHT}
  $g = [System.Drawing.Graphics]::FromImage($canvas)
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.Clear([System.Drawing.Color]::FromArgb(24, 24, 26))
  $scale = [Math]::Min(${WIDTH} / $source.Width, ${HEIGHT} / $source.Height)
  $w = [int]($source.Width * $scale); $h = [int]($source.Height * $scale)
  $g.DrawImage($source, [int]((${WIDTH} - $w) / 2), [int]((${HEIGHT} - $h) / 2), $w, $h)
  $g.Dispose(); $source.Dispose()
  $stream = New-Object System.IO.MemoryStream
  $canvas.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png); $canvas.Dispose()
  $stream.Position = 0
  $decoded = [System.Windows.Media.Imaging.BitmapFrame]::Create($stream, 'None', 'OnLoad')
  $encoder.Frames.Add($decoded)
}
$file = [System.IO.File]::Create($job.out)
$encoder.Save($file)
$file.Close()
`;
// Paths travel in an environment variable: they may contain spaces.
const scriptFile = join(mkdtempSync(join(tmpdir(), 'bonnie-gif-')), 'encode.ps1');
writeFileSync(scriptFile, script);
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
  stdio: 'inherit',
  env: { ...process.env, BONNIE_GIF_JOB: JSON.stringify({ out, frames: frames.map((name) => join(dir, `${name}.png`)) }) },
});

// ---- walk the GIF blocks, set every frame delay and insert the looping extension
const gif = readFileSync(out);
const parts = [];
let at = 13;
const flags = gif[10];
if (flags & 0x80) at += 3 * 2 ** ((flags & 7) + 1);
parts.push(gif.subarray(0, at));
parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00]));
const skipSubBlocks = (from) => {
  let p = from;
  while (gif[p] !== 0) p += gif[p] + 1;
  return p + 1;
};
let count = 0;
while (at < gif.length) {
  const start = at;
  const kind = gif[at];
  if (kind === 0x3b) {
    parts.push(gif.subarray(at));
    break;
  }
  if (kind === 0x21) {
    const label = gif[at + 1];
    at = skipSubBlocks(at + 2);
    // An application extension written by the encoder would duplicate the one added above.
    if (label === 0xff) continue;
    const block = Buffer.from(gif.subarray(start, at));
    if (label === 0xf9) block.writeUInt16LE(DELAY, 4);
    parts.push(block);
  } else if (kind === 0x2c) {
    const local = gif[at + 9];
    at += 10;
    if (local & 0x80) at += 3 * 2 ** ((local & 7) + 1);
    at = skipSubBlocks(at + 1);
    parts.push(gif.subarray(start, at));
    count += 1;
  } else {
    throw new Error(`Unexpected block 0x${kind.toString(16)} at ${at}`);
  }
}
const done = Buffer.concat(parts);
writeFileSync(out, done);
console.log(`${out} ${count} frames, ${(done.length / 1024).toFixed(0)} KiB`);
