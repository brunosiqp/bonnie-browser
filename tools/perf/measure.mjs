// Measures start time, memory with open tabs and idle CPU of Bonnie next to other
// Chromium-family browsers on this machine. Windows only.
//
//   node tools/perf/measure.mjs --bonnie <path to Bonnie.exe> [--runs 5] [--out docs/performance.json]
//
// Every browser runs on a new, empty profile in a temporary directory, with the same
// local pages. Nothing is read from or written to an existing profile.
//
// What is measured:
//   start     milliseconds from starting the process until the first page has loaded
//             (median of --runs cold starts of the process, with the files in the OS cache)
//   memory    private working set of the whole process tree with 10 and with 30 tabs,
//             read 20 seconds after the last tab has loaded
//   idle CPU  CPU time used by the whole process tree during 30 seconds with 30 tabs
//             open and nothing happening, as a share of one core
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.error('measure: Windows only');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const RUNS = Number(option('--runs', '5'));
const OUT = option('--out', '');
const SETTLE_MS = Number(option('--settle', '20000'));
const IDLE_MS = Number(option('--idle', '30000'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const candidates = {
  Bonnie: [option('--bonnie', '')],
  'Microsoft Edge': [
    path.join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env['ProgramFiles'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
  ],
  'Google Chrome': [
    path.join(process.env['ProgramFiles'] ?? '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] ?? '', 'Google/Chrome/Application/chrome.exe'),
  ],
};

// ------------------------------------------------------------------ pages
const paragraph = 'The quick brown fox jumps over the lazy dog near the river bank. ';
const server = createServer((request, response) => {
  const id = (request.url ?? '/').replace(/\D/g, '') || '0';
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(
    `<!doctype html><title>Page ${id}</title><style>body{font:16px system-ui;margin:40px;max-width:70ch}` +
      `.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.cell{height:60px;background:hsl(${(Number(id) * 37) % 360} 60% 70%)}</style>` +
      `<h1>Page ${id}</h1><div class="grid">${'<div class="cell"></div>'.repeat(40)}</div>` +
      `${`<p>${paragraph.repeat(8)}</p>`.repeat(30)}` +
      `<script>window.items=Array.from({length:20000},(_,i)=>({i,text:'item '+i}));document.title='Page ${id} ready'</script>`,
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const site = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------------------ processes
function processTable() {
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime | ConvertTo-Csv -NoTypeInformation;' +
    "'---';" +
    'Get-CimInstance Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,WorkingSetPrivate | ConvertTo-Csv -NoTypeInformation';
  const [processes, memory] = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('---');
  const rows = (text) =>
    text
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.replaceAll('"', '').split(','));
  const privateBytes = new Map(rows(memory).map(([pid, bytes]) => [Number(pid), Number(bytes)]));
  return rows(processes).map(([pid, parent, kernel, user]) => ({
    pid: Number(pid),
    parent: Number(parent),
    cpu100ns: Number(kernel) + Number(user),
    privateBytes: privateBytes.get(Number(pid)) ?? 0,
  }));
}

function tree(rootPid) {
  const table = processTable();
  const members = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of table) {
      if (members.has(row.parent) && !members.has(row.pid)) {
        members.add(row.pid);
        grew = true;
      }
    }
  }
  const rows = table.filter((row) => members.has(row.pid));
  return {
    processes: rows.length,
    privateMb: Math.round(rows.reduce((sum, row) => sum + row.privateBytes, 0) / 1048576),
    cpuMs: rows.reduce((sum, row) => sum + row.cpu100ns, 0) / 10000,
  };
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* already gone */
  }
}

async function pagesOf(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await response.json();
    return list.filter((target) => target.type === 'page' && String(target.url).startsWith(site));
  } catch {
    return [];
  }
}

function start(name, exe, profile, port, url) {
  const common = [`--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check'];
  const env = { ...process.env };
  let argv;
  if (name === 'Bonnie') {
    Object.assign(env, { BONNIE_USER_DATA: profile, BONNIE_NO_REGISTER: '1', BONNIE_PLATFORM: '0', BONNIE_UPDATE_DELAY_MS: '3600000' });
    argv = [...common, url];
  } else {
    argv = [...common, `--user-data-dir=${profile}`, '--disable-sync', '--disable-component-update', '--disable-background-networking', url];
  }
  return { child: spawn(exe, argv, { env, stdio: 'ignore' }), env, argv };
}

async function measureStart(name, exe) {
  const samples = [];
  for (let run = 0; run < RUNS + 1; run += 1) {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'perf-start-'));
    const port = 9300 + Math.floor(Math.random() * 300);
    const began = performance.now();
    const { child } = start(name, exe, profile, port, `${site}/1`);
    let elapsed = null;
    while (performance.now() - began < 60000) {
      const pages = await pagesOf(port);
      if (pages.some((page) => /ready$/.test(page.title))) {
        elapsed = performance.now() - began;
        break;
      }
      await sleep(15);
    }
    killTree(child.pid);
    await sleep(2500);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
    // The first run warms the file cache and is not counted.
    if (run > 0 && elapsed !== null) samples.push(Math.round(elapsed));
  }
  samples.sort((a, b) => a - b);
  return { medianMs: samples[Math.floor(samples.length / 2)] ?? null, samplesMs: samples };
}

async function measureTabs(name, exe) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'perf-tabs-'));
  const port = 9300 + Math.floor(Math.random() * 300);
  const { child, env, argv } = start(name, exe, profile, port, `${site}/1`);
  const openUntil = async (count) => {
    for (let waited = 0; waited < 120 && (await pagesOf(port)).length < 1; waited += 1) await sleep(250);
    for (let index = (await pagesOf(port)).length + 1; index <= count; index += 1) {
      // A second start with an address opens it as a tab in the running browser.
      spawn(exe, [...argv.slice(0, -1).filter((arg) => !arg.startsWith('--remote-debugging-port')), `${site}/${index}`], { env, stdio: 'ignore', detached: true }).unref();
      await sleep(350);
    }
    for (let waited = 0; waited < 240; waited += 1) {
      const pages = await pagesOf(port);
      if (pages.length >= count && pages.every((page) => /ready$/.test(page.title))) break;
      await sleep(250);
    }
    return (await pagesOf(port)).length;
  };
  const result = {};
  for (const count of [10, 30]) {
    const open = await openUntil(count);
    await sleep(SETTLE_MS);
    result[`tabs${count}`] = { tabsOpen: open, ...tree(child.pid) };
  }
  const before = tree(child.pid);
  await sleep(IDLE_MS);
  const after = tree(child.pid);
  result.idleCpuPercentOfOneCore = Math.round(((after.cpuMs - before.cpuMs) / IDLE_MS) * 1000) / 10;
  for (const key of ['tabs10', 'tabs30']) delete result[key].cpuMs;
  killTree(child.pid);
  await sleep(3000);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  return result;
}

function fileVersion(exe) {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${exe.replaceAll("'", "''")}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

const report = {
  measuredAt: new Date().toISOString().slice(0, 10),
  machine: { cpu: os.cpus()[0]?.model.trim(), logicalCores: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), os: `${os.version()} ${os.release()}` },
  method: { runs: RUNS, settleMs: SETTLE_MS, idleMs: IDLE_MS },
  browsers: {},
};
for (const [name, paths] of Object.entries(candidates)) {
  const exe = paths.find((candidate) => candidate && existsSync(candidate));
  if (!exe) {
    console.error(`measure: ${name} not found, skipped`);
    continue;
  }
  console.error(`measure: ${name}`);
  report.browsers[name] = { version: fileVersion(exe), start: await measureStart(name, exe), ...(await measureTabs(name, exe)) };
  console.error(JSON.stringify(report.browsers[name]));
}
server.close();
const text = `${JSON.stringify(report, null, 2)}\n`;
if (OUT) writeFileSync(OUT, text);
process.stdout.write(text);
process.exit(0);
