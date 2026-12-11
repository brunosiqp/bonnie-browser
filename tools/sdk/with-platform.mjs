// Starts a platform on a free loopback port with a throwaway data directory, starts the
// local target app, runs a command with the addresses in its environment, and stops
// everything again. The exit status is the status of the command.
//
//   node tools/sdk/with-platform.mjs -- python -m unittest discover -s sdks/python/tests
//
// Variables given to the command:
//   BONNIE_BASE_URL, BONNIE_API_URL   address of the platform
//   BONNIE_API_KEY                    its primary key
//   BONNIE_TEST_TARGET                address of the target app
//   BONNIE_E2E                        "1"
// Extra NAME=value pairs before `--` are added, with {url}, {key} and {target} replaced.
// `--record <file>` puts a recording proxy in front of the platform and appends every
// JSON exchange to the file (see tools/contract/schema-validate.mjs); `--client <name>`
// labels the lines.
// Needs the workspace built (`pnpm -r build`) and a Chromium-family browser installed.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);

const args = process.argv.slice(2);
const split = args.indexOf('--');
if (split < 0 || split === args.length - 1) {
  console.error('usage: with-platform.mjs [NAME=value ...] -- <command> [arguments]');
  process.exit(2);
}
const before = args.slice(0, split);
const flag = (name) => {
  const index = before.indexOf(name);
  return index >= 0 ? before.splice(index, 2)[1] : undefined;
};
const recordFile = flag('--record');
const clientName = flag('--client') ?? '';
const extra = before;
const [command, ...commandArgs] = args.slice(split + 1);

/**
 * A loopback proxy that appends one JSON line per API call to `file`: method, path,
 * request body, status and response body, JSON bodies only, plus the media type of
 * both bodies (the part of Content-Type before the first `;`) and the response size.
 * No other header value is written. WebSocket upgrades are passed through untouched
 * and not recorded.
 */
async function startRecorder(targetUrl, file, client) {
  const target = new URL(targetUrl);
  const parseJson = (buffer, type, encoding) => {
    if (!/json/i.test(type ?? '') || buffer.length === 0) return undefined;
    try {
      return JSON.parse(decode(buffer, encoding).toString('utf8'));
    } catch {
      return undefined;
    }
  };
  // The bytes are forwarded as they came; only the copy that is parsed is decompressed.
  const decode = (buffer, encoding) => {
    const name = String(encoding ?? '').trim().toLowerCase();
    if (name === 'gzip' || name === 'x-gzip') return zlib.gunzipSync(buffer);
    if (name === 'deflate') return zlib.inflateSync(buffer);
    if (name === 'br') return zlib.brotliDecompressSync(buffer);
    return buffer;
  };
  // "application/json; charset=utf-8" -> "application/json"; absent -> undefined.
  const mediaType = (value) => (typeof value === 'string' && value.trim() ? value.split(';')[0].trim().toLowerCase() : undefined);
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const upstream = http.request(
        { host: target.hostname, port: target.port, method: request.method, path: request.url, headers: { ...request.headers, host: target.host } },
        (reply) => {
          const parts = [];
          reply.on('data', (chunk) => parts.push(chunk));
          reply.on('end', () => {
            const payload = Buffer.concat(parts);
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            response.end(payload);
            const [pathname, query = ''] = (request.url ?? '/').split('?');
            appendFileSync(
              file,
              `${JSON.stringify({
                client,
                method: request.method,
                path: pathname,
                query: [...new URLSearchParams(query).keys()],
                requestType: mediaType(request.headers['content-type']),
                requestBody: parseJson(body, request.headers['content-type'], request.headers['content-encoding']),
                status: reply.statusCode,
                responseType: mediaType(reply.headers['content-type']),
                responseBytes: payload.length,
                responseBody: parseJson(payload, reply.headers['content-type'], reply.headers['content-encoding']),
              })}\n`,
            );
          });
        },
      );
      upstream.on('error', () => {
        response.writeHead(502);
        response.end();
      });
      upstream.end(body);
    });
  });
  server.on('upgrade', (request, socket, head) => {
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index];
        lines.push(`${name}: ${name.toLowerCase() === 'host' ? target.host : request.rawHeaders[index + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const { createPlatform } = await load('packages/platform/dist/index.js');
const { startTargetApp } = await load('tools/test-target/dist/index.js');

const dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-sdk-'));
const target = await startTargetApp();
const platform = createPlatform({
  dataDir,
  port: 0,
  scheduler: false,
  sessionDefaults: { headless: true, recording: false },
  // Hosted Linux runners do not allow the Chromium sandbox for an unprivileged user.
  chromium: { extraArgs: process.env.BONNIE_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : [] },
});
await platform.start();

// With --record, the command talks to a recording proxy in front of the platform.
const front = recordFile ? await startRecorder(platform.url, recordFile, clientName) : null;
const publicUrl = front?.url ?? platform.url;

const fill = (text) => text.replaceAll('{url}', publicUrl).replaceAll('{key}', platform.apiKey).replaceAll('{target}', target.url);
const env = {
  ...process.env,
  BONNIE_BASE_URL: publicUrl,
  BONNIE_API_URL: publicUrl,
  BONNIE_API_KEY: platform.apiKey,
  BONNIE_TEST_TARGET: target.url,
  BONNIE_E2E: '1',
};
for (const pair of extra) {
  const index = pair.indexOf('=');
  if (index > 0) env[pair.slice(0, index)] = fill(pair.slice(index + 1));
}

const status = await new Promise((resolve) => {
  const child = spawn(command, commandArgs.map(fill), { env, stdio: 'inherit' });
  child.on('error', (error) => {
    console.error(`with-platform: ${error.message}`);
    resolve(127);
  });
  child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});

front?.close();
await platform.stop().catch(() => undefined);
await target.close().catch(() => undefined);
try {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
} catch {
  /* a browser process may still hold a file for a moment */
}
process.exit(status);
