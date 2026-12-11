import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ManagedSession } from '../engine/engine.js';
import type { Platform, PlatformOptions } from '../platform.js';
import { HOST, createHarness } from '../testing/harness.js';

/**
 * Uploads for the agent of a session: real `multipart/form-data` bodies, built
 * by hand for `inject` and by `FormData` over a listening socket.
 */

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

const AUTH = { host: HOST, 'bonnie-api-key': 'test-key' };

interface Part {
  name: string;
  /** Present on file parts. */
  filename?: string;
  type?: string;
  data: Buffer | string;
}

/** Encodes a multipart body with any number of fields and files, in the order given. */
function encodeForm(parts: Part[], boundary = `----bonnie${randomBytes(8).toString('hex')}`): { payload: Buffer; headers: Record<string, string> } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `form-data; name="${part.name}"`
        : `form-data; name="${part.name}"; filename="${part.filename}"`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n`));
    if (part.filename !== undefined) chunks.push(Buffer.from(`Content-Type: ${part.type ?? 'application/octet-stream'}\r\n`));
    chunks.push(Buffer.from('\r\n'), Buffer.from(part.data), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    return statSync(full).isDirectory() ? filesUnder(full, relative) : [relative];
  });
}

async function open(options: Partial<PlatformOptions> = {}): Promise<{
  platform: Platform;
  session: ManagedSession;
  url: string;
  agentDir: string;
  upload(parts: Part[], query?: string): Promise<{ status: number; body: Record<string, any> }>;
}> {
  const { platform } = harness.open(options);
  const session = await platform.engine.create({});
  const url = `/v1/sessions/${session.id}/agent/files`;
  return {
    platform,
    session,
    url,
    agentDir: path.join(session.workDir, 'agent-files'),
    async upload(parts, query = '') {
      const form = encodeForm(parts);
      const response = await platform.app.inject({ method: 'POST', url: `${url}${query}`, headers: { ...AUTH, ...form.headers }, payload: form.payload });
      return { status: response.statusCode, body: response.json() as Record<string, any> };
    },
  };
}

describe('agent file uploads (multipart/form-data)', () => {
  it('stores one file byte for byte and lists it', async () => {
    const { platform, url, agentDir, upload } = await open();
    const data = Buffer.from('first line\r\nsecond line\n');
    const response = await upload([{ name: 'file', filename: 'notes.txt', type: 'text/plain', data }]);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ data: { status: 'success', files: ['notes.txt'] } });
    expect(readFileSync(path.join(agentDir, 'notes.txt')).equals(data)).toBe(true);

    const listed = await platform.app.inject({ method: 'GET', url, headers: AUTH });
    expect(listed.json().data).toMatchObject({ count: 1, files: [{ name: 'notes.txt', size: data.length, type: 'text/plain' }] });
  });

  it('stores several files of one request, whatever their field names and bytes', async () => {
    const { session, agentDir, upload } = await open();
    // Binary content with line breaks and something that looks like a boundary inside.
    const binary = Buffer.concat([randomBytes(70_000), Buffer.from('\r\n------bonnie0000\r\n'), randomBytes(70_000)]);
    const empty = Buffer.alloc(0);
    const response = await upload([
      { name: 'file', filename: 'a.txt', data: 'alpha' },
      { name: 'files', filename: 'b.bin', data: binary },
      { name: 'attachment', filename: 'c.csv', type: 'text/csv', data: 'x,y\n1,2\n' },
      { name: 'file', filename: 'empty.dat', data: empty },
    ]);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.files).toEqual(['a.txt', 'b.bin', 'c.csv', 'empty.dat']);
    expect(readFileSync(path.join(agentDir, 'a.txt'), 'utf8')).toBe('alpha');
    expect(readFileSync(path.join(agentDir, 'b.bin')).equals(binary)).toBe(true);
    expect(readFileSync(path.join(agentDir, 'c.csv'), 'utf8')).toBe('x,y\n1,2\n');
    expect(statSync(path.join(agentDir, 'empty.dat')).size).toBe(0);
    // Nothing is left behind where the request was received.
    expect(filesUnder(path.join(session.workDir, 'incoming'))).toEqual([]);
  });

  it('accepts text fields around the files and stores only the files', async () => {
    const { agentDir, upload } = await open();
    const response = await upload([
      { name: 'description', data: 'Quarterly report' },
      { name: 'file', filename: 'report.pdf', type: 'application/pdf', data: '%PDF-1.7 synthetic' },
      { name: 'tags', data: 'a,b' },
      { name: 'file', filename: 'appendix.txt', data: 'more' },
      { name: 'note', data: '' },
    ]);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.files).toEqual(['report.pdf', 'appendix.txt']);
    expect(filesUnder(agentDir).sort()).toEqual(['appendix.txt', 'report.pdf']);
  });

  it('answers 400 to a form without any file', async () => {
    const { agentDir, upload } = await open();
    const response = await upload([{ name: 'description', data: 'no file here' }]);
    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('The request carries no file.');
    expect(filesUnder(agentDir)).toEqual([]);
  });

  it('answers 413 to an oversized file and stores nothing of that request', async () => {
    const { session, agentDir, upload, platform, url } = await open({ resources: { sessionFiles: { maxUploadBytes: 4096 } } });
    const refused = await upload([
      { name: 'file', filename: 'small.txt', data: 'fits' },
      { name: 'file', filename: 'big.bin', data: randomBytes(4097) },
      { name: 'file', filename: 'after.txt', data: 'never read' },
    ]);
    expect(refused.status, JSON.stringify(refused.body)).toBe(413);
    expect(refused.body.error).toEqual({ code: 413, message: 'The file is larger than the limit of 4096 bytes.' });
    expect(filesUnder(agentDir)).toEqual([]);
    expect(filesUnder(path.join(session.workDir, 'incoming'))).toEqual([]);

    // Exactly at the limit is fine, and the route keeps working after a refusal.
    const accepted = await upload([{ name: 'file', filename: 'edge.bin', data: randomBytes(4096) }]);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(statSync(path.join(agentDir, 'edge.bin')).size).toBe(4096);

    // The single-file form of the route has the same limit.
    const raw = await platform.app.inject({
      method: 'POST',
      url: `${url}?filename=raw.bin`,
      headers: { ...AUTH, 'content-type': 'application/octet-stream' },
      payload: randomBytes(4097),
    });
    expect(raw.statusCode).toBe(413);
    expect(filesUnder(agentDir)).toEqual(['edge.bin']);
  });

  it('answers 413 to more files than one request may carry', async () => {
    const { agentDir, upload } = await open();
    const parts = Array.from({ length: 51 }, (_, index) => ({ name: 'file', filename: `f${index}.txt`, data: String(index) }));
    const refused = await upload(parts);
    expect(refused.status, JSON.stringify(refused.body)).toBe(413);
    expect(refused.body.error.message).toBe('The form carries more than 50 files.');
    expect(filesUnder(agentDir)).toEqual([]);
    const accepted = await upload(parts.slice(0, 50));
    expect(accepted.status).toBe(200);
    expect(filesUnder(agentDir)).toHaveLength(50);
  });

  it('never writes outside the folder of the session, whatever the file name says', async () => {
    const { platform, session, agentDir, upload, url } = await open();
    const dataRoot = platform.store.paths.root;
    const before = filesUnder(dataRoot).filter((name) => !name.includes('agent-files'));

    const hostile: Array<[string, string]> = [
      ['..\\\\..\\\\x.txt', 'x.txt'],
      ['/etc/passwd', 'passwd'],
      ['../../evil.txt', 'evil.txt'],
      ['..\\\\..\\\\..\\\\Windows\\\\win.ini', 'win.ini'],
      ['C:\\\\Users\\\\Public\\\\drive.txt', 'drive.txt'],
      ['nested/dir/inner.txt', 'inner.txt'],
      ['....//....//dots.txt', 'dots.txt'],
    ];
    for (const [filename, stored] of hostile) {
      const response = await upload([{ name: 'file', filename, data: `payload of ${stored}` }]);
      expect(response.status, `${filename}: ${JSON.stringify(response.body)}`).toBe(200);
      expect(response.body.data.files, filename).toEqual([stored]);
      expect(readFileSync(path.join(agentDir, stored), 'utf8')).toBe(`payload of ${stored}`);
    }
    // Names that are nothing but a way up are refused, or stored under a harmless name.
    for (const filename of ['..', '.', '../..']) {
      const response = await upload([{ name: 'file', filename, data: 'nothing' }]);
      expect([200, 400], `${filename}: ${JSON.stringify(response.body)}`).toContain(response.status);
    }
    // The same holds for the name given in the query of a single-file upload.
    for (const [filename, stored] of [
      ['..\\..\\query.txt', 'query.txt'],
      ['/etc/shadow', 'shadow'],
      ['../../../up.txt', 'up.txt'],
    ]) {
      const response = await platform.app.inject({
        method: 'POST',
        url: `${url}?filename=${encodeURIComponent(filename as string)}`,
        headers: { ...AUTH, 'content-type': 'application/octet-stream' },
        payload: Buffer.from('raw'),
      });
      expect(response.statusCode, `${filename}: ${response.body}`).toBe(200);
      expect(response.json().data.files).toEqual([stored]);
    }

    // Every file is directly inside the agent folder of this session, and nothing else in the data directory changed.
    for (const name of filesUnder(agentDir)) expect(name).not.toMatch(/[\\/]|^\.\.?$/);
    expect(filesUnder(dataRoot).filter((name) => !name.includes('agent-files'))).toEqual(before);
    expect(existsSync(path.join(session.workDir, 'x.txt'))).toBe(false);
    expect(existsSync(path.join(session.workDir, '..', 'x.txt'))).toBe(false);
    expect(existsSync(path.join(session.workDir, '..', '..', 'x.txt'))).toBe(false);
    expect(existsSync(path.join(session.workDir, '..', '..', 'evil.txt'))).toBe(false);
  });

  it('answers 400 to a body that is neither a form nor a raw file', async () => {
    const { platform, url, agentDir } = await open();
    const post = (headers: Record<string, string>, payload: string | Buffer) =>
      platform.app.inject({ method: 'POST', url, headers: { ...AUTH, ...headers }, payload });

    const json = await post({ 'content-type': 'application/json' }, JSON.stringify({ file: 'aGVsbG8=' }));
    expect(json.statusCode).toBe(400);
    expect(json.json().error.message).toBe('Send the files as multipart/form-data, or one file as application/octet-stream.');

    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'image/png']) {
      const response = await post({ 'content-type': type }, 'file=hello');
      expect(response.statusCode, type).toBe(400);
      expect(response.json().error.code).toBe(400);
    }
    const none = await platform.app.inject({ method: 'POST', url, headers: AUTH });
    expect(none.statusCode).toBe(400);

    // A form that is announced but broken is a 400 too, not a hang and not a 500.
    const form = encodeForm([{ name: 'file', filename: 'a.txt', data: 'alpha' }]);
    const noBoundary = await post({ 'content-type': 'multipart/form-data' }, form.payload);
    expect(noBoundary.statusCode).toBe(400);
    const wrongBoundary = await post({ 'content-type': 'multipart/form-data; boundary=somethingelse' }, form.payload);
    expect(wrongBoundary.statusCode).toBe(400);
    const truncated = await post(form.headers, form.payload.subarray(0, form.payload.length - 20));
    expect(truncated.statusCode).toBe(400);
    const emptyRaw = await post({ 'content-type': 'application/octet-stream' }, Buffer.alloc(0));
    expect(emptyRaw.statusCode).toBe(400);

    expect(filesUnder(agentDir)).toEqual([]);
  });

  it('takes one raw file as application/octet-stream', async () => {
    const { platform, url, agentDir } = await open();
    const data = randomBytes(2048);
    const named = await platform.app.inject({
      method: 'POST',
      url: `${url}?filename=blob.bin`,
      headers: { ...AUTH, 'content-type': 'application/octet-stream' },
      payload: data,
    });
    expect(named.statusCode, named.body).toBe(200);
    expect(named.json().data.files).toEqual(['blob.bin']);
    expect(readFileSync(path.join(agentDir, 'blob.bin')).equals(data)).toBe(true);
    const unnamed = await platform.app.inject({ method: 'POST', url, headers: { ...AUTH, 'content-type': 'application/octet-stream' }, payload: data });
    expect(unnamed.json().data.files).toEqual(['upload.bin']);
  });

  it('needs a session that is running, and the scopes of the agent and of the session', async () => {
    const { platform, upload, url, agentDir } = await open({
      apiKeys: ['test-key', { key: 'agent-only', scopes: ['agent:use'] }, { key: 'agent-and-session', scopes: ['agent:use', 'sessions:interact'] }],
    });
    const form = encodeForm([{ name: 'file', filename: 'a.txt', data: 'alpha' }]);
    const as = (key: string, target = url) =>
      platform.app.inject({ method: 'POST', url: target, headers: { host: HOST, 'bonnie-api-key': key, ...form.headers }, payload: form.payload });

    expect((await as('agent-only')).statusCode).toBe(403);
    expect((await platform.app.inject({ method: 'POST', url, headers: { host: HOST, ...form.headers }, payload: form.payload })).statusCode).toBe(401);
    expect(filesUnder(agentDir)).toEqual([]);
    expect((await as('agent-and-session', '/v1/sessions/missing/agent/files')).statusCode).toBe(404);
    expect((await as('agent-and-session')).statusCode).toBe(200);
    expect((await upload([{ name: 'file', filename: 'b.txt', data: 'beta' }])).status).toBe(200);
    expect(filesUnder(agentDir).sort()).toEqual(['a.txt', 'b.txt']);
  });
});

describe('agent file uploads over a listening socket', () => {
  it('receives a FormData body sent with fetch', async () => {
    const { platform } = harness.open({ port: 0, scheduler: false, resources: { sessionFiles: { maxUploadBytes: 64 * 1024 } } });
    await platform.start();
    const session = await platform.engine.create({});
    const agentDir = path.join(session.workDir, 'agent-files');
    const url = `${platform.url}/v1/sessions/${session.id}/agent/files`;
    const headers = { 'bonnie-api-key': 'test-key' };

    const binary = randomBytes(40_000);
    const form = new FormData();
    form.append('description', 'sent by a real client');
    form.append('file', new Blob(['hello over the wire'], { type: 'text/plain' }), 'hello.txt');
    form.append('file', new Blob([binary]), 'data.bin');
    form.append('file', new Blob(['x']), '..\\..\\escape.txt');
    form.append('file', new Blob(['y']), '/etc/passwd');
    const response = await fetch(url, { method: 'POST', headers, body: form });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: 'success', files: ['hello.txt', 'data.bin', 'escape.txt', 'passwd'] } });
    expect(readFileSync(path.join(agentDir, 'hello.txt'), 'utf8')).toBe('hello over the wire');
    expect(readFileSync(path.join(agentDir, 'data.bin')).equals(binary)).toBe(true);
    expect(filesUnder(agentDir).sort()).toEqual(['data.bin', 'escape.txt', 'hello.txt', 'passwd']);
    expect(existsSync(path.join(session.workDir, '..', 'escape.txt'))).toBe(false);

    const listed = await fetch(url, { headers });
    expect(((await listed.json()) as { data: { count: number } }).data.count).toBe(4);

    // Too large: a clean 413 on the same connection pool, and the next request still works.
    const tooLarge = new FormData();
    tooLarge.append('file', new Blob([randomBytes(64 * 1024 + 1)]), 'large.bin');
    const refused = await fetch(url, { method: 'POST', headers, body: tooLarge });
    expect(refused.status).toBe(413);
    expect(((await refused.json()) as { error: { code: number } }).error.code).toBe(413);
    expect(filesUnder(agentDir)).not.toContain('large.bin');

    const wrongType = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"file":"x"}' });
    expect(wrongType.status).toBe(400);
    const raw = await fetch(`${url}?filename=raw.bin`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(randomBytes(512)),
    });
    expect(raw.status).toBe(200);
    const again = new FormData();
    again.append('file', new Blob(['still fine']), 'again.txt');
    expect((await fetch(url, { method: 'POST', headers, body: again })).status).toBe(200);
    expect(filesUnder(agentDir).sort()).toEqual(['again.txt', 'data.bin', 'escape.txt', 'hello.txt', 'passwd', 'raw.bin']);
  });
});
