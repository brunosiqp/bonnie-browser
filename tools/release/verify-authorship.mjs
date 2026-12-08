// Release gate: every commit must be authored and committed by the project owner, and neither
// the history nor the tracked files may carry attribution trailers, third-party brand material
// or obvious secrets. Exits non-zero with a list of findings.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const OWNER = process.env.BONNIE_OWNER ?? 'brunosiqp';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const word = (...parts) => parts.join('');

// Patterns are assembled from fragments so this file does not match itself.
const messagePatterns = [
  new RegExp(word('co-', 'authored', '-by'), 'i'),
  new RegExp(word('generated ', '(with|by)'), 'i'),
  new RegExp(word('cl', 'aude'), 'i'),
  new RegExp(word('chat', 'gpt'), 'i'),
  new RegExp(word('co', 'pilot'), 'i'),
];
const filePatterns = [
  ...messagePatterns,
  new RegExp(word('anchor', 'browser'), 'i'),
  new RegExp(word('anchor', '-api-key'), 'i'),
  new RegExp(word('SF ', 'Pro') + '|' + word('SF ', 'Symbols') + '|' + word('SF-', 'Pro')),
];
const secretPatterns = [
  /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
];
const binary = /\.(png|ico|gif|jpe?g|webp|mp4|woff2?|ttf|pdf|zip|7z|exe|bin)$/i;
const findings = [];

const log = git('log', '--all', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e');
let commits = 0;
for (const record of log.split('\x1e')) {
  const [hash, an, ae, cn, ce, body = ''] = record.trim().split('\x1f');
  if (!hash) continue;
  commits++;
  const short = hash.slice(0, 8);
  if (an !== OWNER || !ae.includes(OWNER)) findings.push(`${short}: author is "${an} <${ae}>"`);
  if (cn !== OWNER || !ce.includes(OWNER)) findings.push(`${short}: committer is "${cn} <${ce}>"`);
  for (const pattern of messagePatterns) if (pattern.test(body)) findings.push(`${short}: commit message matches ${pattern}`);
}

const files = git('ls-files', '-z').split('\0').filter(Boolean);
for (const file of files) {
  for (const pattern of filePatterns) if (pattern.test(file)) findings.push(`${file}: path matches ${pattern}`);
  if (binary.test(file) || file === 'pnpm-lock.yaml' || /(^|\/)(LICENSE|THIRD_PARTY_NOTICES)(\.|$)/.test(file)) continue;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    for (const pattern of filePatterns) if (pattern.test(line)) findings.push(`${file}:${index + 1}: matches ${pattern}`);
    for (const pattern of secretPatterns) if (pattern.test(line)) findings.push(`${file}:${index + 1}: looks like a secret (${pattern})`);
  });
}

if (findings.length > 0) {
  console.error(`verify-authorship: ${findings.length} finding(s)`);
  for (const finding of findings.slice(0, 200)) console.error(`  ${finding}`);
  process.exit(1);
}
console.log(`verify-authorship: ok (${commits} commits, ${files.length} files)`);