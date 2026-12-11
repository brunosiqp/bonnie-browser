import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resolveSessionFile } from '../gateway/cdp-policy.js';
import type { Platform } from '../platform.js';
import { AUTH, createHarness, multipartForm, waitFor } from '../testing/harness.js';
import type { PlatformEvent } from './event-bus.js';
import { ZipError, createZip, extractZip, readZip } from './zip.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

async function upload(platform: Platform, sessionId: string, fields: Record<string, string>, file?: { filename: string; data: string | Buffer }) {
  const form = multipartForm(fields, file);
  const response = await platform.app.inject({
    method: 'POST',
    url: `/v1/sessions/${sessionId}/uploads`,
    headers: { ...AUTH, ...form.headers },
    payload: form.payload,
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

describe('zip archives', () => {
  it('round-trips files through the writer and the reader', () => {
    const big = Buffer.alloc(5000, 'a');
    const archive = createZip([
      { name: 'notes/readme.txt', data: Buffer.from('hello') },
      { name: 'big.bin', data: big },
      { name: 'empty', data: Buffer.alloc(0) },
    ]);
    expect(archive.length).toBeLessThan(big.length);
    const entries = readZip(archive);
    expect(entries.map((entry) => entry.name)).toEqual(['notes/readme.txt', 'big.bin', 'empty']);
    expect(entries[0]?.read().toString()).toBe('hello');
    expect(entries[1]?.read().equals(big)).toBe(true);
    expect(entries[2]?.read()).toHaveLength(0);
  });

  it('refuses entries that would be written outside the target', async () => {
    expect(() => createZip([{ name: '../evil.txt', data: Buffer.from('x') }])).toThrow(ZipError);
    // An archive produced elsewhere with a traversing name: patch a valid one.
    const archive = createZip([{ name: 'aa/evil.txt', data: Buffer.from('x') }]);
    const patched = Buffer.from(archive.toString('latin1').replaceAll('aa/evil.txt', '../evil.txt'), 'latin1');
    expect(() => readZip(patched)).toThrow(/unsafe path/);
    const { dataDir } = harness.open();
    await expect(extractZip(patched, path.join(dataDir, 'unpacked'))).rejects.toThrow(ZipError);
    expect(existsSync(path.join(dataDir, 'evil.txt'))).toBe(false);
  });

  it('refuses corrupt data and declared sizes that do not match', () => {
    expect(() => readZip(Buffer.from('not a zip'))).toThrow(/not a ZIP/);
    const archive = createZip([{ name: 'a.txt', data: Buffer.alloc(4000, 'b') }]);
    const broken = Buffer.from(archive);
    broken[40] = (broken[40] ?? 0) ^ 0xff;
    expect(() => readZip(broken)[0]?.read()).toThrow(ZipError);
    expect(() => readZip(archive, { maxEntryBytes: 100 })).toThrow(/too large/);
  });
});

describe('session uploads', () => {
  it('stores an uploaded file in the session and attaches it to a file input', async () => {
    const { platform, driver, dataDir } = harness.open();
    const session = await platform.engine.create({});

    const plain = await upload(platform, session.id, {}, { filename: 'report.pdf', data: 'PDF' });
    expect(plain.status).toBe(200);
    expect(plain.body.data).toMatchObject({ status: 'success', file_name: 'report.pdf', size: 3, attached: false });
    // The reply names the file relative to the session; no location on the host leaves the platform.
    expect(plain.body.data.file_path).toBe('uploads/report.pdf');
    expect(JSON.stringify(plain.body)).not.toContain(dataDir);
    expect(JSON.stringify(plain.body)).not.toContain(JSON.stringify(dataDir).slice(1, -1));
    expect(readFileSync(path.join(session.workDir, 'uploads', 'report.pdf'), 'utf8')).toBe('PDF');

    const attached = await upload(platform, session.id, { selector: '#resume' }, { filename: 'report.pdf', data: 'PDF2' });
    expect(attached.body.data).toMatchObject({ file_name: 'report-1.pdf', file_path: 'uploads/report-1.pdf', attached: true });
    const command = driver.sent('DOM.setFileInputFiles')[0];
    expect(command?.params).toEqual({ nodeId: 7, files: [path.join(session.workDir, 'uploads', 'report-1.pdf')] });
    // The relative path is what a protocol client hands to the gateway for the same file.
    expect(resolveSessionFile(attached.body.data.file_path, platform.resources.files.directories(session).fileRoots)).toBe(
      realpathSync.native(path.join(session.workDir, 'uploads', 'report-1.pdf')),
    );

    expect((await upload(platform, session.id, { selector: '#missing' }, { filename: 'x.txt', data: 'x' })).status).toBe(404);
    expect((await upload(platform, session.id, {})).status).toBe(400);
  });

  it('never lets the file name choose the directory', async () => {
    const { platform } = harness.open();
    const session = await platform.engine.create({});
    for (const filename of ['..\\..\\evil.txt', '../../evil.txt', 'C:\\evil.txt']) {
      const response = await upload(platform, session.id, {}, { filename, data: 'x' });
      expect(response.status, filename).toBe(200);
      expect(response.body.data.file_path).toBe(`uploads/${response.body.data.file_name}`);
      expect(response.body.data.file_name).toMatch(/^evil(-\d+)?\.txt$/);
      expect(existsSync(path.join(session.workDir, 'uploads', response.body.data.file_name))).toBe(true);
    }
  });

  it('attaches a file of the mounted volume and stays inside it', async () => {
    const { platform, driver, dataDir } = harness.open();
    const volume = await platform.resources.volumes.create('inputs');
    writeFileSync(path.join(platform.resources.volumes.dir(volume.id), 'cv.pdf'), 'cv');
    writeFileSync(path.join(dataDir, 'outside.txt'), 'secret');
    const session = await platform.engine.create({ browser: { volume: { id: volume.id, read_only: true } } });

    const attached = await upload(platform, session.id, { volume_path: 'cv.pdf', selector: 'input[type=file]' });
    expect(attached.body.data).toMatchObject({ file_name: 'cv.pdf', file_path: 'volume/cv.pdf', attached: true });
    expect(resolveSessionFile('volume/cv.pdf', platform.resources.files.directories(session).fileRoots)).toBe(
      realpathSync.native(path.join(platform.resources.volumes.dir(volume.id), 'cv.pdf')),
    );
    expect(driver.sent('DOM.setFileInputFiles')[0]?.params['files']).toEqual([path.join(platform.resources.volumes.dir(volume.id), 'cv.pdf')]);
    expect((await upload(platform, session.id, { volume_path: '../../outside.txt' })).status).toBe(400);
    expect((await upload(platform, session.id, { volume_path: 'missing.pdf' })).status).toBe(404);

    const bare = await platform.engine.create({});
    expect((await upload(platform, bare.id, { volume_path: 'cv.pdf' })).status).toBe(400);
  });

  it('answers 404 for an unknown session and enforces the size limit', async () => {
    const { platform } = harness.open({ resources: { sessionFiles: { maxUploadBytes: 32 } } });
    expect((await upload(platform, 'unknown', {}, { filename: 'a.txt', data: 'a' })).status).toBe(404);
    const session = await platform.engine.create({});
    expect((await upload(platform, session.id, {}, { filename: 'big.bin', data: Buffer.alloc(100, 1) })).status).toBe(413);
  });
});

describe('session downloads', () => {
  it('points the browser at a directory of the session and archives what lands there', async () => {
    const { platform, driver } = harness.open();
    const events: PlatformEvent[] = [];
    platform.events.subscribe((event) => events.push(event));
    const session = await platform.engine.create({});
    const behavior = driver.sent('Browser.setDownloadBehavior')[0];
    const dir = String(behavior?.params['downloadPath']);
    expect(behavior?.params).toMatchObject({ behavior: 'allow', eventsEnabled: true });
    expect(dir).toBe(path.join(platform.store.paths.downloads, session.id));

    writeFileSync(path.join(dir, 'invoice.csv'), 'a,b\n1,2\n');
    writeFileSync(path.join(dir, 'partial.zip.crdownload'), 'unfinished');
    driver.emit('Browser.downloadWillBegin', { guid: 'g1', suggestedFilename: 'invoice.csv' }, null);
    driver.emit('Browser.downloadProgress', { guid: 'g1', state: 'completed' }, null);
    await waitFor(() => events.some((event) => event.type === 'session.download.ready'));
    expect(events.find((event) => event.type === 'session.download.ready')?.data).toEqual({ session_id: session.id, file_name: 'invoice.csv' });

    const fetchArchive = async () => platform.app.inject({ method: 'GET', url: `/v1/sessions/${session.id}/downloads`, headers: AUTH });
    const response = await fetchArchive();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['x-file-count']).toBe('1');
    const entries = readZip(response.rawPayload);
    expect(entries.map((entry) => entry.name)).toEqual(['invoice.csv']);
    expect(entries[0]?.read().toString()).toBe('a,b\n1,2\n');

    // The files outlive the session.
    await platform.engine.terminate(session.id);
    expect(readZip((await fetchArchive()).rawPayload)).toHaveLength(1);
  });

  it('downloads into a volume mounted read-write and archives only what the session downloaded', async () => {
    const { platform, driver } = harness.open();
    const volume = await platform.resources.volumes.create('shared');
    const dir = platform.resources.volumes.dir(volume.id);
    writeFileSync(path.join(dir, 'older.txt'), 'from another session');
    const session = await platform.engine.create({ browser: { volume: { id: volume.id } } });
    expect(driver.sent('Browser.setDownloadBehavior')[0]?.params['downloadPath']).toBe(dir);

    writeFileSync(path.join(dir, 'fresh.txt'), 'new');
    driver.emit('Browser.downloadWillBegin', { guid: 'g2', suggestedFilename: 'fresh.txt' }, null);
    const response = await waitFor(async () => {
      const answer = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${session.id}/downloads`, headers: AUTH });
      return answer.headers['x-file-count'] === '1' ? answer : null;
    });
    expect(readZip(response.rawPayload).map((entry) => entry.name)).toEqual(['fresh.txt']);
  });

  it('hands the downloaded files to keys that may see the session, not to keys that may only list sessions', async () => {
    const { platform } = harness.open({
      apiKeys: ['test-key', { key: 'lister', scopes: ['sessions:read', 'sessions:write'] }, { key: 'viewer', scopes: ['sessions:view'] }],
    });
    const session = await platform.engine.create({});
    const as = (key: string) =>
      platform.app.inject({ method: 'GET', url: `/v1/sessions/${session.id}/downloads`, headers: { ...AUTH, 'bonnie-api-key': key } });
    const refused = await as('lister');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.message).toBe('The API key does not grant sessions:view.');
    expect((await as('viewer')).statusCode).toBe(200);
  });

  it('answers an empty archive, 404 for unknown sessions and 413 past the size limit', async () => {
    const { platform, driver } = harness.open({ resources: { sessionFiles: { maxArchiveBytes: 10 } } });
    const session = await platform.engine.create({});
    const empty = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${session.id}/downloads`, headers: AUTH });
    expect(empty.statusCode).toBe(200);
    expect(readZip(empty.rawPayload)).toEqual([]);

    for (const id of ['unknown', '..%2F..%2Fprofiles']) {
      const missing = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/downloads`, headers: AUTH });
      expect(missing.statusCode, id).toBe(404);
    }
    writeFileSync(path.join(String(driver.sent('Browser.setDownloadBehavior')[0]?.params['downloadPath']), 'big.bin'), Buffer.alloc(11));
    const tooBig = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${session.id}/downloads`, headers: AUTH });
    expect(tooBig.statusCode).toBe(413);
  });
});
