import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CdpTransport, DriverLaunchOptions, DriverSession, SessionDriver } from '../engine/driver.js';
import { createPlatform, type Platform, type PlatformOptions } from '../platform.js';

/** Test helpers shared by the resource module tests. Never part of the build. */

export const PAGE_SESSION = 'page-session-1';

export interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** A driver without a browser: it records protocol commands and lets a test emit events. */
export class FakeDriver implements SessionDriver {
  readonly name = 'fake';
  readonly capabilities = { newContexts: false, profiles: false, headless: true };
  readonly launches: DriverLaunchOptions[] = [];
  readonly commands: RecordedCommand[] = [];
  /** Number of upcoming launches that fail. */
  failLaunches = 0;
  closed = 0;
  private readonly sinks = new Set<(message: string) => void>();

  /** Delivers a protocol event to every open connection. */
  emit(method: string, params: Record<string, unknown>, sessionId: string | null = PAGE_SESSION): void {
    const message = JSON.stringify(sessionId ? { method, params, sessionId } : { method, params });
    for (const sink of this.sinks) sink(message);
  }

  sent(method: string): RecordedCommand[] {
    return this.commands.filter((command) => command.method === method);
  }

  async launch(options: DriverLaunchOptions): Promise<DriverSession> {
    this.launches.push(options);
    if (this.failLaunches > 0) {
      this.failLaunches -= 1;
      throw new Error('the fake browser refused to start');
    }
    const connect = async (): Promise<CdpTransport> => {
      const listeners: Array<(message: string) => void> = [];
      const closers: Array<() => void> = [];
      const sink = (message: string): void => {
        for (const listener of listeners) listener(message);
      };
      this.sinks.add(sink);
      return {
        send: (raw) => {
          const message = JSON.parse(raw) as { id: number } & RecordedCommand;
          this.commands.push({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId });
          let result: unknown = {};
          if (message.method === 'Target.getTargets') {
            result = { targetInfos: [{ targetId: 'page-1', type: 'page', url: 'about:blank', title: 'Blank' }] };
          } else if (message.method === 'Target.attachToTarget') {
            result = { sessionId: PAGE_SESSION };
          } else if (message.method === 'DOM.getDocument') {
            result = { root: { nodeId: 1 } };
          } else if (message.method === 'DOM.querySelector') {
            result = { nodeId: message.params?.['selector'] === '#missing' ? 0 : 7 };
          }
          queueMicrotask(() => sink(JSON.stringify({ id: message.id, result })));
        },
        onMessage: (listener) => void listeners.push(listener),
        onClose: (listener) => void closers.push(listener),
        close: () => {
          this.sinks.delete(sink);
          for (const closer of closers) closer();
        },
      };
    };
    return {
      pid: null,
      connect,
      version: async () => ({ Browser: 'Fake/1.0', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/abc' }),
      targets: async () => [],
      onExit: () => undefined,
      close: async () => {
        this.closed += 1;
      },
    };
  }
}

export const HOST = '127.0.0.1:4780';
export const AUTH = { host: HOST, 'bonnie-api-key': 'test-key' };

export interface Harness {
  open(options?: Partial<PlatformOptions>): { platform: Platform; driver: FakeDriver; dataDir: string };
  /** Stops every platform opened so far. */
  closeAll(): Promise<void>;
  /** Removes the temporary data directories. */
  cleanup(): void;
}

export function createHarness(): Harness {
  const dirs: string[] = [];
  const platforms: Platform[] = [];
  return {
    open(options = {}) {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-res-'));
      dirs.push(dataDir);
      const driver = new FakeDriver();
      const platform = createPlatform({ dataDir, apiKeys: ['test-key'], defaultDriver: 'fake', ...options });
      platform.engine.registerDriver('fake', driver);
      platforms.push(platform);
      return { platform, driver, dataDir };
    },
    async closeAll() {
      for (const platform of platforms.splice(0)) await platform.stop();
    },
    cleanup() {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export async function waitFor<T>(
  probe: () => Promise<T> | T,
  timeoutMs = 5000,
  label = 'condition',
): Promise<Exclude<T, null | undefined | false>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value as Exclude<T, null | undefined | false>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface ReceivedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Receiver {
  url: string;
  port: number;
  requests: ReceivedRequest[];
  close(): Promise<void>;
}

/** A loopback HTTP server that records what it receives. */
export async function startReceiver(
  respond: (request: ReceivedRequest, index: number) => { status: number; headers?: Record<string, string> } = () => ({ status: 200 }),
): Promise<Receiver> {
  const requests: ReceivedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const received: ReceivedRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(received);
      const answer = respond(received, requests.length - 1);
      response.writeHead(answer.status, answer.headers ?? {});
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Encodes a `multipart/form-data` body with text fields and at most one file. */
export function multipartForm(
  fields: Record<string, string>,
  file?: { field?: string; filename: string; data: Buffer | string; type?: string },
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----bonnie${randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.filename}"\r\n` +
          `Content-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`,
      ),
      Buffer.from(file.data),
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

// ------------------------------------------------------------ certificates

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const length =
    body.length < 128
      ? Buffer.from([body.length])
      : body.length < 256
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...content: Buffer[]): Buffer => der(0x30, ...content);
const oid = (...bytes: number[]): Buffer => der(0x06, Buffer.from(bytes));
const integer = (bytes: Buffer): Buffer => der(0x02, (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const utcTime = (date: Date): Buffer => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const commonName = (value: string): Buffer => sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(value)))));
const ECDSA_SHA256 = sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));

export interface TestCertificate {
  pem: string;
  key: KeyObject;
  /** PKCS#8 PEM of the private key, generated for this run only. */
  keyPem: string;
}

/**
 * Issues a throwaway X.509 certificate with a fresh P-256 key. Without an
 * issuer it is a self-signed authority; with one it is a server certificate
 * for the IP address 127.0.0.1.
 */
export function issueCertificate(
  name: string,
  issuer?: { name: string; key: KeyObject },
  validity: { from?: Date; to?: Date } = {},
): TestCertificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const from = validity.from ?? new Date(Date.now() - 3600_000);
  const to = validity.to ?? new Date(Date.now() + 24 * 3600_000);
  const extension = issuer
    ? // subjectAltName: iPAddress 127.0.0.1
      sequence(oid(0x55, 0x1d, 0x11), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])))))
    : // basicConstraints, critical: cA TRUE
      sequence(oid(0x55, 0x1d, 0x13), der(0x01, Buffer.from([0xff])), der(0x04, sequence(der(0x01, Buffer.from([0xff])))));
  const tbs = sequence(
    der(0xa0, integer(Buffer.from([2]))),
    // A leading zero byte would not be a minimal DER integer.
    integer(Buffer.concat([Buffer.from([1 + (randomBytes(1)[0] ?? 0) % 0x7f]), randomBytes(7)])),
    ECDSA_SHA256,
    commonName(issuer?.name ?? name),
    sequence(utcTime(from), utcTime(to)),
    commonName(name),
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(extension)),
  );
  const signature = createSign('SHA256')
    .update(tbs)
    .sign(issuer?.key ?? privateKey);
  const certificate = sequence(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
  const base64 = certificate.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  return {
    pem: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    key: privateKey,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
