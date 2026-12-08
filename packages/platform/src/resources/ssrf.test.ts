import { afterEach, describe, expect, it } from 'vitest';
import { startReceiver, type Receiver } from '../testing/harness.js';
import { SsrfError, checkTargetUrl, classifyAddress, resolveTarget, safeRequest, type TargetPolicy } from './ssrf.js';

const strict: TargetPolicy = { allowPrivateTargets: false };
const open: TargetPolicy = { allowPrivateTargets: true };

describe('classifyAddress', () => {
  it('recognises the address classes that must not be reached by default', () => {
    const cases: Array<[string, string]> = [
      ['127.0.0.1', 'loopback'],
      ['127.9.9.9', 'loopback'],
      ['::1', 'loopback'],
      ['10.1.2.3', 'private'],
      ['172.16.0.1', 'private'],
      ['172.31.255.255', 'private'],
      ['192.168.1.1', 'private'],
      ['100.64.0.1', 'private'],
      ['fd12:3456::1', 'private'],
      ['169.254.10.10', 'link_local'],
      ['fe80::1', 'link_local'],
      ['169.254.169.254', 'metadata'],
      ['fd00:ec2::254', 'metadata'],
      ['0.0.0.0', 'reserved'],
      ['::', 'reserved'],
      ['224.0.0.1', 'reserved'],
      ['not-an-address', 'reserved'],
      ['93.184.216.34', 'public'],
      ['172.32.0.1', 'public'],
      ['2606:4700::1111', 'public'],
    ];
    for (const [address, kind] of cases) expect(classifyAddress(address), address).toBe(kind);
  });

  it('looks through IPv6 forms that carry an IPv4 address', () => {
    expect(classifyAddress('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyAddress('::ffff:7f00:1')).toBe('loopback');
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('private');
    expect(classifyAddress('64:ff9b::a9fe:a9fe')).toBe('metadata');
    expect(classifyAddress('2002:c0a8:0101::1')).toBe('private');
    expect(classifyAddress('[::1]')).toBe('loopback');
  });
});

describe('checkTargetUrl', () => {
  it('refuses loopback, private, link-local and metadata targets by default', () => {
    for (const url of [
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://10.0.0.5/hook',
      'https://192.168.0.10:8443/hook',
      'https://169.254.1.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/hook',
      'https://api.localhost/hook',
      'https://printer.local/hook',
      'https://intranet/hook',
      'https://metadata.google.internal/hook',
      // Decimal and hexadecimal spellings of 127.0.0.1 are normalised by the URL parser.
      'https://2130706433/hook',
      'https://0x7f.0.0.1/hook',
    ]) {
      expect(() => checkTargetUrl(url, strict), url).toThrow(SsrfError);
    }
  });

  it('refuses plain http, embedded credentials and other schemes', () => {
    expect(() => checkTargetUrl('http://example.com/hook', strict)).toThrow(/https/);
    expect(() => checkTargetUrl('https://user:pass@example.com/hook', strict)).toThrow(/credentials/);
    expect(() => checkTargetUrl('file:///etc/passwd', strict)).toThrow(SsrfError);
    expect(() => checkTargetUrl('ftp://example.com/', open)).toThrow(SsrfError);
    expect(() => checkTargetUrl('not a url', strict)).toThrow(/not valid/);
  });

  it('accepts public https targets', () => {
    expect(checkTargetUrl('https://example.com/hook', strict).hostname).toBe('example.com');
    expect(checkTargetUrl('https://93.184.216.34/hook', strict).hostname).toBe('93.184.216.34');
  });

  it('keeps link-local and metadata refused even when private targets are allowed', () => {
    expect(checkTargetUrl('http://127.0.0.1:9000/hook', open).port).toBe('9000');
    expect(checkTargetUrl('http://192.168.0.10/hook', open).hostname).toBe('192.168.0.10');
    expect(() => checkTargetUrl('http://169.254.1.1/hook', open)).toThrow(/link-local/);
    expect(() => checkTargetUrl('http://169.254.169.254/hook', open)).toThrow(/metadata/);
    expect(() => checkTargetUrl('http://metadata.google.internal/hook', open)).toThrow(/Metadata/);
  });

  it('lets only the listed hosts through an explicit allow list', () => {
    const listed: TargetPolicy = { allowPrivateTargets: false, allowedHosts: ['127.0.0.1:9000', 'hooks.internal'] };
    expect(checkTargetUrl('http://127.0.0.1:9000/hook', listed).port).toBe('9000');
    expect(checkTargetUrl('https://hooks.internal/hook', listed).hostname).toBe('hooks.internal');
    // Same address, another port: not listed.
    expect(() => checkTargetUrl('http://127.0.0.1:9001/hook', listed)).toThrow(SsrfError);
    expect(() => checkTargetUrl('https://10.0.0.5/hook', listed)).toThrow(SsrfError);
    expect(() => checkTargetUrl('https://other.internal/hook', listed)).toThrow(SsrfError);
    const metadata: TargetPolicy = { allowPrivateTargets: false, allowedHosts: ['169.254.169.254'] };
    expect(() => checkTargetUrl('http://169.254.169.254/', metadata)).toThrow(/metadata/);
  });
});

describe('resolveTarget', () => {
  it('refuses a public name that resolves to a private address', async () => {
    const lookup = async () => [{ address: '10.0.0.7', family: 4 }];
    await expect(resolveTarget(new URL('https://hooks.example.com/'), strict, lookup)).rejects.toThrow(/private address/);
  });

  it('refuses when any of several answers is not allowed', async () => {
    const lookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ];
    await expect(resolveTarget(new URL('https://hooks.example.com/'), strict, lookup)).rejects.toThrow(/loopback/);
  });

  it('returns the checked address to pin the connection to', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await expect(resolveTarget(new URL('https://hooks.example.com/'), strict, lookup)).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
  });

  it('allows a listed name to resolve to a private address', async () => {
    const lookup = async () => [{ address: '10.0.0.7', family: 4 }];
    const policy: TargetPolicy = { allowPrivateTargets: false, allowedHosts: ['hooks.corp.example'] };
    await expect(resolveTarget(new URL('https://hooks.corp.example/'), policy, lookup)).resolves.toMatchObject({ address: '10.0.0.7' });
  });

  it('reports names that do not resolve', async () => {
    const lookup = async (): Promise<never> => {
      throw new Error('ENOTFOUND');
    };
    await expect(resolveTarget(new URL('https://nowhere.example.com/'), strict, lookup)).rejects.toThrow(/Could not resolve/);
  });
});

describe('safeRequest', () => {
  const receivers: Receiver[] = [];
  afterEach(async () => {
    for (const receiver of receivers.splice(0)) await receiver.close();
  });

  const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', timeoutMs: 2000 };

  it('connects to the address that was checked, not to a later DNS answer', async () => {
    const receiver = await startReceiver();
    receivers.push(receiver);
    let lookups = 0;
    const lookup = async () => {
      lookups += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const response = await safeRequest(`http://hooks.test:${receiver.port}/in`, { ...options, policy: open, lookup });
    expect(response.status).toBe(200);
    expect(lookups).toBe(1);
    expect(receiver.requests[0]?.headers.host).toBe(`hooks.test:${receiver.port}`);
  });

  it('follows a redirect only through the same checks', async () => {
    const target = await startReceiver();
    const redirector = await startReceiver(() => ({ status: 307, headers: { Location: `${target.url}/final` } }));
    receivers.push(target, redirector);

    const followed = await safeRequest(`${redirector.url}/start`, { ...options, policy: open });
    expect(followed.status).toBe(200);
    expect(target.requests[0]?.url).toBe('/final');

    // Only the first hop is listed: the redirect to another loopback port is refused.
    const policy: TargetPolicy = { allowPrivateTargets: false, allowedHosts: [`127.0.0.1:${redirector.port}`] };
    await expect(safeRequest(`${redirector.url}/start`, { ...options, policy })).rejects.toThrow(/Redirect refused/);
    expect(target.requests).toHaveLength(1);
  });

  it('gives up on redirect loops', async () => {
    const loop = await startReceiver(() => ({ status: 308, headers: { Location: '/again' } }));
    receivers.push(loop);
    await expect(safeRequest(`${loop.url}/start`, { ...options, policy: open })).rejects.toThrow(/Too many redirects/);
  });

  it('never sends anything to a refused target', async () => {
    const receiver = await startReceiver();
    receivers.push(receiver);
    await expect(safeRequest(`${receiver.url}/in`, { ...options, policy: strict })).rejects.toThrow(SsrfError);
    expect(receiver.requests).toHaveLength(0);
  });
});
