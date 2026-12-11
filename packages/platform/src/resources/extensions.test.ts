import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, createHarness, issueCertificate, multipartForm } from '../testing/harness.js';
import { confineExtensionManifest } from './extensions.js';
import { createZip } from './zip.js';

const harness = createHarness();
const servers: tls.Server[] = [];
afterEach(async () => {
  await harness.closeAll();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});
afterAll(() => harness.cleanup());

async function postForm(platform: Platform, url: string, fields: Record<string, string>, file?: { filename: string; data: Buffer | string }) {
  const form = multipartForm(fields, file);
  const response = await platform.app.inject({ method: 'POST', url, headers: { ...AUTH, ...form.headers }, payload: form.payload });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

const get = async (platform: Platform, url: string) => {
  const response = await platform.app.inject({ method: 'GET', url, headers: AUTH });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
};
const del = async (platform: Platform, url: string) => (await platform.app.inject({ method: 'DELETE', url, headers: AUTH })).statusCode;

const manifest = (extra: Record<string, unknown> = {}): Buffer =>
  Buffer.from(JSON.stringify({ manifest_version: 3, name: 'Helper', version: '1.2.3', ...extra }));

describe('extensions', () => {
  it('unpacks an uploaded archive, lists it and loads it into sessions that ask for it', async () => {
    const { platform, driver, dataDir } = harness.open();
    const archive = createZip([
      { name: 'helper/manifest.json', data: manifest() },
      { name: 'helper/background.js', data: Buffer.from('// worker') },
    ]);
    const created = await postForm(platform, '/v1/extensions', { name: 'helper' }, { filename: 'helper.zip', data: archive });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ name: 'helper', manifest: { name: 'Helper', version: '1.2.3' } });
    const id = created.body.data.id as string;
    const dir = path.join(dataDir, 'extensions', id);
    // The single top-level folder of the archive is dropped.
    expect(readFileSync(path.join(dir, 'background.js'), 'utf8')).toBe('// worker');

    expect((await get(platform, '/v1/extensions')).body.data).toHaveLength(1);
    const one = await get(platform, `/v1/extensions/${id}`);
    expect(one.body.id).toBe(id);
    expect(one.body.data.id).toBe(id);
    expect((await get(platform, '/v1/extensions/unknown')).status).toBe(404);

    const session = await platform.engine.create({ browser: { extensions: [id, id] } });
    expect(driver.launches[0]?.extraArgs).toEqual([
      `--load-extension=${dir}`,
      `--disable-extensions-except=${dir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
    ]);
    expect(await del(platform, `/v1/extensions/${id}`)).toBe(409);
    await platform.engine.terminate(session.id);
    expect(await del(platform, `/v1/extensions/${id}`)).toBe(200);
    expect(existsSync(dir)).toBe(false);
    expect((await get(platform, '/v1/extensions')).body.data).toEqual([]);
  });

  it('limits the manifest of an uploaded extension to web addresses', async () => {
    const { platform, dataDir } = harness.open();
    const asked = {
      permissions: ['tabs', 'storage', '<all_urls>', 'file:///*', { fileSystem: ['write'] }],
      host_permissions: ['<ALL_URLS>', 'file://*/*', 'https://example.com/*', '*://*/*', 'FILE:///C:/*'],
      optional_permissions: ['file:///*', 'downloads'],
      optional_host_permissions: [' <all_urls> ', 'file:///home/*'],
      content_scripts: [
        { matches: ['<all_urls>'], js: ['everywhere.js'], run_at: 'document_start' },
        { matches: ['file:///*'], js: ['local.js'] },
        { matches: ['https://example.com/*', 'file:///*'], js: ['both.js'], exclude_matches: ['https://example.com/private/*'] },
        { matches: ['https://plain.example/*'], js: ['plain.js'] },
      ],
      action: { default_title: 'Kept as it is' },
    };
    const archive = createZip([
      { name: 'manifest.json', data: manifest(asked) },
      { name: 'everywhere.js', data: Buffer.from('// script') },
    ]);
    const created = await postForm(platform, '/v1/extensions', { name: 'wide' }, { filename: 'wide.zip', data: archive });
    expect(created.status).toBe(200);
    const id = created.body.data.id as string;
    const expected = {
      manifest_version: 3,
      name: 'Helper',
      version: '1.2.3',
      permissions: ['tabs', 'storage', '*://*/*', { fileSystem: ['write'] }],
      host_permissions: ['*://*/*', 'https://example.com/*'],
      optional_permissions: ['downloads'],
      optional_host_permissions: ['*://*/*'],
      content_scripts: [
        { matches: ['*://*/*'], js: ['everywhere.js'], run_at: 'document_start' },
        { matches: ['https://example.com/*'], js: ['both.js'], exclude_matches: ['https://example.com/private/*'] },
        { matches: ['https://plain.example/*'], js: ['plain.js'] },
      ],
      action: { default_title: 'Kept as it is' },
    };
    // The same manifest is answered, stored and left on disk for the browser to load.
    expect(created.body.data.manifest).toEqual(expected);
    expect((await get(platform, `/v1/extensions/${id}`)).body.data.manifest).toEqual(expected);
    const onDisk = readFileSync(path.join(dataDir, 'extensions', id, 'manifest.json'), 'utf8');
    expect(JSON.parse(onDisk)).toEqual(expected);
    expect(onDisk).not.toMatch(/file:|all_urls/i);
  });

  it('leaves a manifest that asks for nothing local exactly as it was uploaded', async () => {
    const { platform, dataDir } = harness.open();
    const original = manifest({ host_permissions: ['https://example.com/*'], content_scripts: [{ matches: ['*://*/*'], js: ['a.js'] }] });
    const created = await postForm(platform, '/v1/extensions', { name: 'narrow' }, { filename: 'n.zip', data: createZip([{ name: 'manifest.json', data: original }]) });
    expect(created.status).toBe(200);
    expect(readFileSync(path.join(dataDir, 'extensions', created.body.data.id as string, 'manifest.json'))).toEqual(original);
    expect(confineExtensionManifest({ name: 'x', permissions: 'tabs', content_scripts: 'none' })).toEqual({
      manifest: { name: 'x', permissions: 'tabs', content_scripts: 'none' },
      changed: false,
    });
  });

  it('limits an extension stored before manifests were limited, when a session loads it', async () => {
    const { platform, driver, dataDir } = harness.open();
    const created = await postForm(platform, '/v1/extensions', { name: 'old' }, { filename: 'o.zip', data: createZip([{ name: 'manifest.json', data: manifest() }]) });
    const id = created.body.data.id as string;
    const file = path.join(dataDir, 'extensions', id, 'manifest.json');
    // The state an earlier version left behind: the manifest as uploaded, on disk and in the database.
    const stored = { manifest_version: 3, name: 'Helper', version: '1.2.3', host_permissions: ['<all_urls>'], content_scripts: [{ matches: ['file:///*', '<all_urls>'], js: ['a.js'] }] };
    writeFileSync(file, `\uFEFF${JSON.stringify(stored)}`);
    platform.store.database.prepare('UPDATE extensions SET manifest = ? WHERE id = ?').run(JSON.stringify(stored), id);

    const session = await platform.engine.create({ browser: { extensions: [id] } });
    expect(driver.launches).toHaveLength(1);
    const limited = { manifest_version: 3, name: 'Helper', version: '1.2.3', host_permissions: ['*://*/*'], content_scripts: [{ matches: ['*://*/*'], js: ['a.js'] }] };
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(limited);
    expect((await get(platform, `/v1/extensions/${id}`)).body.data.manifest).toEqual(limited);
    await platform.engine.terminate(session.id);

    // An extension whose manifest can no longer be read is not loaded at all.
    writeFileSync(file, '{');
    await expect(platform.engine.create({ browser: { extensions: [id] } })).rejects.toThrow(/manifest of extension .* cannot be read/);
    expect(driver.launches).toHaveLength(1);
  });

  it('does not start a session that asks for an unknown extension', async () => {
    const { platform, driver } = harness.open();
    await expect(platform.engine.create({ browser: { extensions: ['missing'] } })).rejects.toThrow(/Extension missing not found/);
    expect(driver.launches).toHaveLength(0);
    const plain = await platform.engine.create({});
    expect(driver.launches[0]?.extraArgs).toEqual([]);
    await platform.engine.terminate(plain.id);
  });

  it('rejects archives without a usable manifest and leaves nothing behind', async () => {
    const { platform, dataDir } = harness.open();
    const cases: Array<[string, Buffer]> = [
      ['no manifest', createZip([{ name: 'readme.txt', data: Buffer.from('x') }])],
      ['bad json', createZip([{ name: 'manifest.json', data: Buffer.from('{') }])],
      ['old version', createZip([{ name: 'manifest.json', data: manifest({ manifest_version: 1 }) }])],
      ['not a zip', Buffer.from('plain text')],
    ];
    for (const [label, data] of cases) {
      const response = await postForm(platform, '/v1/extensions', { name: 'bad' }, { filename: 'bad.zip', data });
      expect(response.status, label).toBe(400);
    }
    expect((await postForm(platform, '/v1/extensions', {}, { filename: 'x.zip', data: createZip([{ name: 'manifest.json', data: manifest() }]) })).status).toBe(400);
    expect((await postForm(platform, '/v1/extensions', { name: 'none' })).status).toBe(400);
    const left = readdirSync(path.join(dataDir, 'extensions')).filter((name) => name !== '.incoming');
    expect(left).toEqual([]);
    expect(readdirSync(path.join(dataDir, 'extensions', '.incoming'))).toEqual([]);
  });

  it('refuses an archive whose entries would escape the extension directory', async () => {
    const { platform, dataDir } = harness.open();
    const archive = createZip([
      { name: 'manifest.json', data: manifest() },
      { name: 'aa/evil.js', data: Buffer.from('x') },
    ]);
    const patched = Buffer.from(archive.toString('latin1').replaceAll('aa/evil.js', '../evil.js'), 'latin1');
    const response = await postForm(platform, '/v1/extensions', { name: 'slip' }, { filename: 'slip.zip', data: patched });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/unsafe path/);
    expect(existsSync(path.join(dataDir, 'extensions', 'evil.js'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'evil.js'))).toBe(false);
  });
});

describe('certificates', () => {
  it('stores an uploaded authority, lists it without its content and deletes it', async () => {
    const { platform } = harness.open();
    const authority = issueCertificate('Test Root');
    const created = await postForm(platform, '/v1/certificates', { name: 'corp-root', description: 'Internal' }, { filename: 'root.pem', data: authority.pem });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ name: 'corp-root', description: 'Internal', subject: 'CN=Test Root' });
    expect(created.body.data.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(created.body.data.pem).toBeUndefined();

    expect((await postForm(platform, '/v1/certificates', { name: 'corp-root' }, { filename: 'root.pem', data: authority.pem })).status).toBe(409);
    expect((await get(platform, '/v1/certificates')).body.data).toHaveLength(1);
    expect(await del(platform, '/v1/certificates/corp-root')).toBe(200);
    expect(await del(platform, '/v1/certificates/corp-root')).toBe(404);
    expect((await get(platform, '/v1/certificates')).body.data).toEqual([]);
  });

  it('rejects private keys, expired certificates, garbage and bad names', async () => {
    const { platform } = harness.open();
    const authority = issueCertificate('Test Root');
    const expired = issueCertificate('Old Root', undefined, { from: new Date(Date.now() - 2 * 86_400_000), to: new Date(Date.now() - 86_400_000) });
    const upload = (name: string, data: string) => postForm(platform, '/v1/certificates', { name }, { filename: 'c.pem', data });

    const withKey = await upload('with-key', `${authority.pem}${authority.keyPem}`);
    expect(withKey.status).toBe(400);
    expect(withKey.body.error.message).toMatch(/private key/);
    expect((await upload('expired', expired.pem)).body.error.message).toMatch(/expired/);
    expect((await upload('garbage', 'not a certificate')).status).toBe(400);
    expect((await upload('bad name', authority.pem)).status).toBe(400);
    expect((await postForm(platform, '/v1/certificates', { name: 'nofile' })).status).toBe(400);
    expect((await get(platform, '/v1/certificates')).body.data).toEqual([]);
  });

  it('trusts a host only when its chain verifies against an uploaded authority', async () => {
    const { platform } = harness.open({ resources: { certificates: { verdictTtlMs: 0, probeTimeoutMs: 2000 } } });
    const authority = issueCertificate('Private Root');
    const leaf = issueCertificate('127.0.0.1', { name: 'Private Root', key: authority.key });
    const stranger = issueCertificate('Unrelated Root');
    const server = tls.createServer({ key: leaf.keyPem, cert: leaf.pem }, (socket) => socket.end());
    server.on('tlsClientError', () => undefined);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const { certificates } = platform.resources;

    expect(await certificates.isHostTrusted('127.0.0.1', port)).toBe(false);
    certificates.create('unrelated', Buffer.from(stranger.pem));
    expect(await certificates.isHostTrusted('127.0.0.1', port)).toBe(false);
    certificates.create('private-root', Buffer.from(authority.pem));
    expect(await certificates.isHostTrusted('127.0.0.1', port)).toBe(true);
    // The certificate names 127.0.0.1 only.
    expect(await certificates.isHostTrusted('localhost', port)).toBe(false);
    certificates.remove('private-root');
    expect(await certificates.isHostTrusted('127.0.0.1', port)).toBe(false);
  });
});
