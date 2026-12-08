import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, HOST, createHarness, multipartForm } from '../testing/harness.js';
import { normalizeRelativePath, safeFileName } from './safe-path.js';
import { UrlSigner } from './signed-urls.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

function api(platform: Platform) {
  return async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = AUTH) => {
    const response = await platform.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
    let body: Record<string, any> = {};
    try {
      body = response.json() as Record<string, any>;
    } catch {
      // Not every answer is JSON.
    }
    return { status: response.statusCode, body, raw: response };
  };
}

async function upload(platform: Platform, id: string, fields: Record<string, string>, filename: string, data: string | Buffer) {
  const form = multipartForm(fields, { filename, data });
  const response = await platform.app.inject({
    method: 'POST',
    url: `/v1/volumes/${id}/files`,
    headers: { ...AUTH, ...form.headers },
    payload: form.payload,
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

describe('relative paths', () => {
  it('normalises separators and refuses anything that could leave the root', () => {
    expect(normalizeRelativePath('a\\b//c.txt')).toBe('a/b/c.txt');
    expect(normalizeRelativePath('./a/./b')).toBe('a/b');
    for (const bad of ['../x', 'a/../../x', 'C:/Windows/x', 'a/con/b', 'nul.txt', 'a/b.', 'a/b ', 'a\u0000b', 'a|b', '']) {
      expect(() => normalizeRelativePath(bad), JSON.stringify(bad)).toThrow();
    }
    expect(normalizeRelativePath('', { allowEmpty: true })).toBe('');
  });

  it('reduces an untrusted file name to one safe segment', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
    expect(safeFileName('a<b>c?.txt')).toBe('a_b_c_.txt');
    expect(safeFileName('..')).toBe('file');
    expect(safeFileName('CON')).toBe('file');
    expect(safeFileName(undefined, 'upload')).toBe('upload');
  });
});

describe('UrlSigner', () => {
  it('accepts its own tokens until they expire, and consumed ones only once', () => {
    let now = 1_000_000;
    const signer = new UrlSigner(() => now);
    const token = signer.sign({ use: 'x' }, 60);
    expect(signer.verify(token)).toMatchObject({ use: 'x' });
    expect(signer.verify(`${token}x`)).toBeNull();
    expect(signer.verify(token.replace(/^./, 'A'))).toBeNull();
    expect(new UrlSigner(() => now).verify(token)).toBeNull();
    expect(signer.verify(token, { consume: true })).not.toBeNull();
    expect(signer.verify(token)).toBeNull();
    const later = signer.sign({ use: 'y' }, 60);
    now += 61_000;
    expect(signer.verify(later)).toBeNull();
    expect(signer.verify(null)).toBeNull();
  });
});

describe('volumes', () => {
  it('creates, finds, lists and deletes volumes', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const created = await call('POST', '/v1/volumes', { name: 'reports' });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ name: 'reports', state: 'ready', deleted_at: null });
    const id = created.body.data.id as string;

    expect((await call('POST', '/v1/volumes', { name: 'reports' })).status).toBe(409);
    expect((await call('POST', '/v1/volumes', { name: 'bad name!' })).status).toBe(400);
    expect((await call('GET', `/v1/volumes/${id}`)).body.data.id).toBe(id);
    expect((await call('GET', '/v1/volumes/by-name/reports')).body.data.id).toBe(id);
    expect((await call('GET', '/v1/volumes/by-name/unknown')).status).toBe(404);
    expect((await call('GET', '/v1/volumes')).body.data).toMatchObject({ count: 1 });

    expect((await call('DELETE', `/v1/volumes/${id}`)).body.data).toEqual({ id, status: 'deleted' });
    expect((await call('GET', `/v1/volumes/${id}`)).status).toBe(404);
    expect((await call('GET', '/v1/volumes')).body.data.count).toBe(0);
    const withDeleted = await call('GET', '/v1/volumes?include_deleted=true');
    expect(withDeleted.body.data.items[0]).toMatchObject({ id, state: 'deleted' });
    expect(existsSync(platform.resources.volumes.dir(id))).toBe(false);
    // The name is free again.
    expect((await call('POST', '/v1/volumes', { name: 'reports' })).status).toBe(200);
  });

  it('stores uploaded files and lists, stats and deletes them', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'data' })).body.data.id as string;

    const first = await upload(platform, id, { path: 'in/a.txt' }, 'ignored.txt', 'alpha');
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ path: 'in/a.txt', size: 5, content_type: 'text/plain' });
    expect((await upload(platform, id, {}, 'b.json', '{}')).body.data.path).toBe('b.json');
    expect((await upload(platform, id, { path: 'in/a.txt' }, 'a.txt', 'again')).status).toBe(409);
    expect((await upload(platform, id, { path: 'in/a.txt', overwrite: 'true' }, 'a.txt', 'again!')).body.data.size).toBe(6);
    expect(readFileSync(path.join(platform.resources.volumes.dir(id), 'in', 'a.txt'), 'utf8')).toBe('again!');

    expect((await call('POST', `/v1/volumes/${id}/directories`, { path: 'out/deep' })).body.data).toEqual({ path: 'out/deep', type: 'directory' });
    const top = await call('GET', `/v1/volumes/${id}/files`);
    expect(top.body.data.items.map((item: { path: string; type: string }) => `${item.type}:${item.path}`)).toEqual([
      'file:b.json',
      'directory:in',
      'directory:out',
    ]);
    const all = await call('GET', `/v1/volumes/${id}/files?recursive=true&limit=2`);
    expect(all.body.data.items).toHaveLength(2);
    const next = await call('GET', `/v1/volumes/${id}/files?recursive=true&limit=10&cursor=${all.body.data.next_cursor}`);
    expect(next.body.data.items.map((item: { path: string }) => item.path)).toEqual(['in/a.txt', 'out', 'out/deep']);
    expect(next.body.data.next_cursor).toBeNull();
    expect((await call('GET', `/v1/volumes/${id}/paths?prefix=in`)).body.data.items).toEqual(['in/', 'in/a.txt']);

    expect((await call('GET', `/v1/volumes/${id}/files/stat?path=in/a.txt`)).body.data).toMatchObject({ path: 'in/a.txt', size: 6 });
    expect((await call('GET', `/v1/volumes/${id}/files/stat?path=in/missing.txt`)).status).toBe(404);

    expect((await call('DELETE', `/v1/volumes/${id}/files?path=b.json`)).body.data).toEqual({ status: 'success', deleted_count: 1 });
    expect((await call('DELETE', `/v1/volumes/${id}/files?prefix=in`)).status).toBe(400);
    expect((await call('DELETE', `/v1/volumes/${id}/files?prefix=in&recursive=true`)).body.data.deleted_count).toBe(1);
    expect((await call('GET', `/v1/volumes/${id}/paths`)).body.data.items).toEqual(['out/', 'out/deep/']);
  });

  it('refuses paths that would leave the volume', async () => {
    const { platform, dataDir } = harness.open();
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'jail' })).body.data.id as string;
    writeFileSync(path.join(dataDir, 'outside.txt'), 'secret');

    for (const target of ['../outside.txt', '..\\outside.txt', 'a/../../outside.txt', 'C:/outside.txt', '/../outside.txt']) {
      expect((await upload(platform, id, { path: target }, 'x.txt', 'x')).status, target).toBe(400);
      expect((await call('GET', `/v1/volumes/${id}/files/stat?path=${encodeURIComponent(target)}`)).status, target).toBe(400);
      expect((await call('GET', `/v1/volumes/${id}/files/download?path=${encodeURIComponent(target)}`)).status, target).toBe(400);
      expect((await call('DELETE', `/v1/volumes/${id}/files?path=${encodeURIComponent(target)}`)).status, target).toBe(400);
      expect((await call('POST', `/v1/volumes/${id}/directories`, { path: target })).status, target).toBe(400);
    }
    expect(readFileSync(path.join(dataDir, 'outside.txt'), 'utf8')).toBe('secret');
    // Directories in the file name of the form part are dropped: the file stays inside.
    expect((await upload(platform, id, {}, '../escape.txt', 'x')).body.data.path).toBe('escape.txt');
    expect(existsSync(path.join(platform.resources.volumes.dir(id), '..', 'escape.txt'))).toBe(false);
  });

  it('does not follow a link that points outside the volume', async () => {
    const { platform, dataDir } = harness.open();
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'links' })).body.data.id as string;
    const outside = path.join(dataDir, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    try {
      symlinkSync(outside, path.join(platform.resources.volumes.dir(id), 'link'), 'junction');
    } catch {
      return; // The file system does not allow links here.
    }
    expect((await call('GET', `/v1/volumes/${id}/files/stat?path=link/secret.txt`)).status).toBe(400);
    expect((await upload(platform, id, { path: 'link/new.txt' }, 'new.txt', 'x')).status).toBe(400);
    expect(existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect((await call('GET', `/v1/volumes/${id}/paths`)).body.data.items).toEqual([]);
  });

  it('enforces the upload size limit', async () => {
    const { platform } = harness.open({ resources: { volumes: { maxUploadBytes: 64 } } });
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'small' })).body.data.id as string;
    expect((await upload(platform, id, {}, 'big.bin', Buffer.alloc(200, 1))).status).toBe(413);
    expect((await call('GET', `/v1/volumes/${id}/paths`)).body.data.items).toEqual([]);
    expect((await upload(platform, id, {}, 'ok.bin', Buffer.alloc(64, 1))).status).toBe(200);
  });

  it('uploads and downloads through signed URLs without an API key', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'signed' })).body.data.id as string;
    const bare = { host: HOST };

    const ticket = await call('POST', `/v1/volumes/${id}/files/upload-url`, { path: 'big/video.bin', content_type: 'video/mp4', size: 6 });
    expect(ticket.body.data).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, expires_in: 300 });
    const uploadPath = new URL(ticket.body.data.signed_url).pathname + new URL(ticket.body.data.signed_url).search;

    const tooBig = await platform.app.inject({ method: 'PUT', url: uploadPath, headers: { ...bare, 'content-type': 'video/mp4' }, payload: Buffer.alloc(7, 1) });
    expect(tooBig.statusCode).toBe(413);
    // The URL was consumed by the failed attempt.
    const again = await platform.app.inject({ method: 'PUT', url: uploadPath, headers: { ...bare, 'content-type': 'video/mp4' }, payload: Buffer.from('abcdef') });
    expect(again.statusCode).toBe(403);

    const second = await call('POST', `/v1/volumes/${id}/files/upload-url`, { path: 'big/video.bin' });
    const secondUrl = new URL(second.body.data.signed_url);
    const stored = await platform.app.inject({
      method: 'PUT',
      url: secondUrl.pathname + secondUrl.search,
      headers: { ...bare, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('abcdef'),
    });
    expect(stored.statusCode).toBe(200);
    expect(stored.json().data).toMatchObject({ path: 'big/video.bin', size: 6 });

    const forged = await platform.app.inject({ method: 'PUT', url: `/v1/volumes/${id}/files/signed-upload?token=forged.token`, headers: bare, payload: 'x' });
    expect(forged.statusCode).toBe(403);
    const missing = await platform.app.inject({ method: 'PUT', url: `/v1/volumes/${id}/files/signed-upload`, headers: bare, payload: 'x' });
    expect(missing.statusCode).toBe(403);

    const link = await call('GET', `/v1/volumes/${id}/files/download?path=big/video.bin`);
    expect(link.body.data).toMatchObject({ size: 6, expires_in: 300 });
    const downloadUrl = new URL(link.body.data.signed_url);
    const downloaded = await platform.app.inject({ method: 'GET', url: downloadUrl.pathname + downloadUrl.search, headers: bare });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.body).toBe('abcdef');
    expect(downloaded.headers['content-disposition']).toContain('filename="video.bin"');

    // A token for one volume does not open another, and an upload token does not download.
    const other = (await call('POST', '/v1/volumes', { name: 'other' })).body.data.id as string;
    const crossed = await platform.app.inject({ method: 'GET', url: `/v1/volumes/${other}/files/signed-download${downloadUrl.search}`, headers: bare });
    expect(crossed.statusCode).toBe(403);
    const third = new URL((await call('POST', `/v1/volumes/${id}/files/upload-url`, { path: 'x.bin' })).body.data.signed_url);
    const misused = await platform.app.inject({ method: 'GET', url: `/v1/volumes/${id}/files/signed-download${third.search}`, headers: bare });
    expect(misused.statusCode).toBe(403);

    const redirect = await call('GET', `/v1/volumes/${id}/files/download?path=big/video.bin&redirect=true`);
    expect(redirect.status).toBe(302);
    expect(String(redirect.raw.headers.location)).toContain('/files/signed-download?token=');
  });

  it('keeps a mounted volume from being deleted and refuses an unknown one at launch', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const id = (await call('POST', '/v1/volumes', { name: 'mounted' })).body.data.id as string;
    const session = await platform.engine.create({ browser: { volume: { id, read_only: true } } });
    expect(platform.resources.volumes.mountOf(session.id)).toMatchObject({ volumeId: id, readOnly: true });
    expect((await call('DELETE', `/v1/volumes/${id}`)).status).toBe(409);
    expect((await call('GET', `/v1/volumes/${id}`)).body.data.last_used_at).not.toBeNull();
    await platform.engine.terminate(session.id);
    expect((await call('DELETE', `/v1/volumes/${id}`)).status).toBe(200);

    await expect(platform.engine.create({ browser: { volume: { id: 'missing' } } })).rejects.toThrow(/Volume not found/);
    expect(platform.engine.list()).toHaveLength(0);
  });

  it('requires an API key with the volume scopes', async () => {
    const { platform } = harness.open({ apiKeys: ['test-key', { key: 'reader', scopes: ['volumes:read'] }] });
    const call = api(platform);
    const reader = { host: HOST, 'bonnie-api-key': 'reader' };
    expect((await call('GET', '/v1/volumes', undefined, reader)).status).toBe(200);
    expect((await call('POST', '/v1/volumes', { name: 'nope' }, reader)).status).toBe(403);
    expect((await call('GET', '/v1/volumes', undefined, { host: HOST })).status).toBe(401);
  });
});
