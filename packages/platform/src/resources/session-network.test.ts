import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildChromiumArgs } from '../engine/chromium-proc.js';
import { AUTH, HOST, PAGE_SESSION, createHarness, issueCertificate, waitFor, type FakeDriver } from '../testing/harness.js';
import { challengeResolvedSignal, isChallengeFrame } from './captcha.js';
import type { PlatformEvent } from './event-bus.js';
import { AD_HOSTS, adBlockPatterns, cookieBannerScript } from './session-network.js';
import { KEY_DIRECTORY_CONTENT_TYPE, KEY_DIRECTORY_PATH, verifyRequestSignature, type PublicJwk } from './web-bot-auth.js';

const harness = createHarness();
const servers: tls.Server[] = [];
afterEach(async () => {
  await harness.closeAll();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});
afterAll(() => harness.cleanup());

const pageCommands = (driver: FakeDriver, method: string) => driver.sent(method).filter((command) => command.sessionId === PAGE_SESSION);

describe('ad blocking', () => {
  it('builds patterns for each host and its subdomains', () => {
    expect(adBlockPatterns(['ads.example'])).toEqual(['*://ads.example/*', '*://*.ads.example/*']);
    expect(adBlockPatterns()).toHaveLength(AD_HOSTS.length * 2);
    expect(cookieBannerScript(['#banner'])).toContain('#banner{display:none!important');
  });

  it('is applied to the pages of a session unless it is switched off', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create({});
    const blocked = pageCommands(driver, 'Network.setBlockedURLs')[0];
    expect(blocked?.params['urls']).toContain('*://*.doubleclick.net/*');
    expect(String(pageCommands(driver, 'Page.addScriptToEvaluateOnNewDocument')[0]?.params['source'])).toContain('data-bonnie-cookie-banners');
    // Nothing intercepts requests when neither proxy credentials nor signing are in play.
    expect(pageCommands(driver, 'Fetch.enable')).toEqual([]);

    const off = harness.open();
    await off.platform.engine.create({ browser: { adblock: { active: false } } });
    expect(off.driver.sent('Network.setBlockedURLs')).toEqual([]);
    expect(off.driver.sent('Page.addScriptToEvaluateOnNewDocument')).toEqual([]);
  });
});

describe('proxy authentication', () => {
  const proxied = { session: { proxy: { type: 'custom', server: 'http://127.0.0.1:3128', username: 'agent', password: 'proxy-pass' } } };

  it('answers the proxy challenge of its own session with the session credentials', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create(proxied);
    expect(pageCommands(driver, 'Fetch.enable')[0]?.params).toMatchObject({ handleAuthRequests: true });

    driver.emit('Fetch.authRequired', { requestId: 'r1', authChallenge: { source: 'Proxy', origin: 'http://127.0.0.1:3128' } });
    await waitFor(() => driver.sent('Fetch.continueWithAuth').length === 1);
    expect(driver.sent('Fetch.continueWithAuth')[0]?.params).toEqual({
      requestId: 'r1',
      authChallengeResponse: { response: 'ProvideCredentials', username: 'agent', password: 'proxy-pass' },
    });

    // A second challenge for the same request means the proxy rejected them.
    driver.emit('Fetch.authRequired', { requestId: 'r1', authChallenge: { source: 'Proxy' } });
    await waitFor(() => driver.sent('Fetch.continueWithAuth').length === 2);
    expect(driver.sent('Fetch.continueWithAuth')[1]?.params['authChallengeResponse']).toEqual({ response: 'CancelAuth' });
  });

  it('never hands the proxy credentials to a web site', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create(proxied);
    driver.emit('Fetch.authRequired', { requestId: 'r2', authChallenge: { source: 'Server', origin: 'https://site.example' } });
    await waitFor(() => driver.sent('Fetch.continueWithAuth').length === 1);
    expect(driver.sent('Fetch.continueWithAuth')[0]?.params['authChallengeResponse']).toEqual({ response: 'Default' });
  });

  it('lets paused requests continue untouched', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create(proxied);
    driver.emit('Fetch.requestPaused', { requestId: 'r3', request: { url: 'https://site.example/', headers: { Accept: '*/*' } } });
    await waitFor(() => driver.sent('Fetch.continueRequest').length === 1);
    expect(driver.sent('Fetch.continueRequest')[0]?.params).toEqual({ requestId: 'r3' });
  });

  it('keeps the proxy password out of the stored session', async () => {
    const { platform } = harness.open();
    const session = await platform.engine.create(proxied);
    expect(JSON.stringify(platform.store.getSession(session.id))).not.toContain('proxy-pass');
  });
});

describe('request signing', () => {
  it('signs the requests of a session that asks for it, verifiable with the published key', async () => {
    const { platform, driver } = harness.open({ resources: { webBotAuth: { signatureAgent: 'https://agent.example/' } } });
    await platform.engine.create({ browser: { web_bot_auth: { active: true } } });
    expect(pageCommands(driver, 'Fetch.enable')[0]?.params).toMatchObject({ handleAuthRequests: false });

    driver.emit('Fetch.requestPaused', {
      requestId: 'r1',
      request: { url: 'https://Shop.Example:8443/cart?x=1', headers: { Accept: 'text/html', Signature: 'forged' } },
    });
    await waitFor(() => driver.sent('Fetch.continueRequest').length === 1);
    const sent = driver.sent('Fetch.continueRequest')[0]?.params['headers'] as Array<{ name: string; value: string }>;
    const headers = Object.fromEntries(sent.map((header) => [header.name, header.value]));
    expect(headers['Accept']).toBe('text/html');
    expect(sent.filter((header) => header.name.toLowerCase() === 'signature')).toHaveLength(1);
    expect(headers['Signature-Agent']).toBe('"https://agent.example"');
    expect(headers['Signature-Input']).toMatch(
      /^sig1=\("@authority" "signature-agent"\);created=\d+;expires=\d+;keyid="[\w-]{43}";alg="ed25519";nonce="[\w-]+";tag="web-bot-auth"$/,
    );

    const directory = await platform.app.inject({ method: 'GET', url: KEY_DIRECTORY_PATH, headers: { host: HOST } });
    expect(directory.statusCode).toBe(200);
    expect(directory.headers['content-type']).toContain(KEY_DIRECTORY_CONTENT_TYPE);
    const { keys } = directory.json() as { keys: PublicJwk[] };
    expect(keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', use: 'sig' });
    expect(JSON.stringify(keys)).not.toContain('"d"');

    expect(verifyRequestSignature({ url: 'https://shop.example:8443/cart', headers, keys })).toBe(true);
    expect(verifyRequestSignature({ url: 'https://other.example/cart', headers, keys })).toBe(false);
    expect(verifyRequestSignature({ url: 'https://shop.example:8443/', headers: { ...headers, 'Signature-Agent': '"https://evil.example"' }, keys })).toBe(false);
    expect(verifyRequestSignature({ url: 'https://shop.example:8443/', headers, keys, now: Math.floor(Date.now() / 1000) + 120 })).toBe(false);
    expect(verifyRequestSignature({ url: 'https://shop.example:8443/', headers, keys: [{ ...(keys[0] as PublicJwk), kid: 'other' }] })).toBe(false);
    const tampered = { ...headers, 'Signature-Input': String(headers['Signature-Input']).replace(/expires=\d+/, 'expires=9999999999') };
    expect(verifyRequestSignature({ url: 'https://shop.example:8443/', headers: tampered, keys })).toBe(false);
    expect(verifyRequestSignature({ url: 'https://shop.example:8443/', headers: {}, keys })).toBe(false);
  });

  it('keeps one key across restarts and leaves other schemes and unsigned sessions alone', async () => {
    const first = harness.open();
    await first.platform.resources.webBotAuth.init();
    const keyId = first.platform.resources.webBotAuth.keyId;
    await first.platform.stop();
    const second = harness.open({ dataDir: first.dataDir });
    await second.platform.engine.create({ browser: { web_bot_auth: { active: true } } });
    expect(second.platform.resources.webBotAuth.keyId).toBe(keyId);

    second.driver.emit('Fetch.requestPaused', { requestId: 'r9', request: { url: 'data:text/plain,hi', headers: {} } });
    await waitFor(() => second.driver.sent('Fetch.continueRequest').length === 1);
    expect(second.driver.sent('Fetch.continueRequest')[0]?.params).toEqual({ requestId: 'r9' });

    const plain = harness.open();
    await plain.platform.engine.create({});
    expect(plain.driver.sent('Fetch.enable')).toEqual([]);
  });

  it('gives every signature a fresh nonce', async () => {
    const { platform } = harness.open();
    const signer = platform.resources.webBotAuth;
    await signer.init();
    const one = signer.signRequest('https://site.example/');
    const two = signer.signRequest('https://site.example/');
    expect(one['Signature-Input']).not.toBe(two['Signature-Input']);
    expect(one.Signature).not.toBe(two.Signature);
  });
});

describe('uploaded certificate authorities', () => {
  it('lets a certificate error through only for a host signed by an uploaded authority', async () => {
    const authority = issueCertificate('Private Root');
    const leaf = issueCertificate('127.0.0.1', { name: 'Private Root', key: authority.key });
    const server = tls.createServer({ key: leaf.keyPem, cert: leaf.pem }, (socket) => socket.end());
    server.on('tlsClientError', () => undefined);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const { platform, driver } = harness.open();
    platform.resources.certificates.create('private-root', Buffer.from(authority.pem));
    await platform.engine.create({});
    expect(pageCommands(driver, 'Security.setOverrideCertificateErrors')[0]?.params).toEqual({ override: true });

    driver.emit('Security.certificateError', { eventId: 1, requestURL: `https://127.0.0.1:${port}/`, errorType: 'net::ERR_CERT_AUTHORITY_INVALID' });
    driver.emit('Security.certificateError', { eventId: 2, requestURL: 'https://127.0.0.1:1/', errorType: 'net::ERR_CERT_AUTHORITY_INVALID' });
    driver.emit('Security.certificateError', { eventId: 3, requestURL: 'not a url', errorType: 'x' });
    await waitFor(() => driver.sent('Security.handleCertificateError').length === 3);
    const verdicts = Object.fromEntries(
      driver.sent('Security.handleCertificateError').map((command) => [command.params['eventId'], command.params['action']]),
    );
    expect(verdicts).toEqual({ 1: 'continue', 2: 'cancel', 3: 'cancel' });
  });

  it('does not touch certificate handling when no authority was uploaded', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create({});
    expect(driver.sent('Security.setOverrideCertificateErrors')).toEqual([]);
  });
});

describe('launch switches', () => {
  it('folds repeated --disable-features switches into one', () => {
    const args = buildChromiumArgs(
      {
        sessionId: 's',
        workDir: 'w',
        userDataDir: 'u',
        headless: true,
        viewport: { width: 800, height: 600 },
        proxy: null,
        popupBlocker: true,
        disableWebSecurity: false,
        fullscreen: false,
        extraArgs: ['--disable-features=DisableLoadExtensionCommandLineSwitch'],
      },
      ['--disable-features=Translate,DisableLoadExtensionCommandLineSwitch'],
    );
    const switches = args.filter((arg) => arg.startsWith('--disable-features='));
    expect(switches).toHaveLength(1);
    const features = (switches[0] as string).slice('--disable-features='.length).split(',');
    expect(features).toEqual(expect.arrayContaining(['Translate', 'DisableLoadExtensionCommandLineSwitch']));
    expect(new Set(features).size).toBe(features.length);
    expect(args.at(-1)).toBe('about:blank');
  });
});

describe('verification challenges', () => {
  it('recognises challenge frames', () => {
    expect(isChallengeFrame('https://www.google.com/recaptcha/api2/anchor?k=x')).toBe(true);
    expect(isChallengeFrame('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile')).toBe(true);
    expect(isChallengeFrame('https://example.com/recaptcha-article')).toBe(false);
    expect(isChallengeFrame('about:blank')).toBe(false);
  });

  it('flags the session for a person and solves nothing itself', async () => {
    const { platform, driver } = harness.open();
    const events: PlatformEvent[] = [];
    platform.events.subscribe((event) => events.push(event));
    const session = await platform.engine.create({ browser: { captcha_solver: { active: true } } });
    const before = driver.commands.length;

    driver.emit('Page.frameNavigated', { frame: { id: 'f1', url: 'https://shop.example/checkout' } });
    expect(platform.resources.captcha.pending(session.id)).toBeUndefined();
    driver.emit('Page.frameNavigated', { frame: { id: 'f2', parentId: 'f1', url: 'https://www.google.com/recaptcha/api2/bframe?k=x' } });
    driver.emit('Page.frameNavigated', { frame: { id: 'f3', parentId: 'f1', url: 'https://www.google.com/recaptcha/api2/anchor?k=x' } });

    expect(platform.resources.captcha.pending(session.id)).toMatchObject({ sessionId: session.id, kind: 'captcha' });
    const requested = events.filter((event) => event.type === 'intervention.requested');
    expect(requested).toHaveLength(1);
    expect(requested[0]?.data).toMatchObject({ session_id: session.id, kind: 'captcha', resolved_signal: challengeResolvedSignal(session.id) });
    // Detection is passive: no command reaches the browser because of the challenge.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(driver.commands.slice(before)).toEqual([]);

    // Automation waits on the signal until a person reports the challenge done.
    const waiting = platform.app.inject({
      method: 'POST',
      url: `/v1/events/${challengeResolvedSignal(session.id)}/wait`,
      headers: AUTH,
      payload: { timeoutMs: 3000 },
    });
    await waitFor(() => platform.events.waiting(challengeResolvedSignal(session.id)) === 1);
    expect(platform.resources.captcha.resolve(session.id)).toBe(true);
    expect((await waiting).json()).toEqual({ data: { session_id: session.id, reason: 'resolved' } });
    expect(platform.resources.captcha.pending(session.id)).toBeUndefined();
    expect(events.some((event) => event.type === 'intervention.resolved')).toBe(true);
    expect(platform.resources.captcha.resolve(session.id)).toBe(false);
  });

  it('clears the flag when the page moves on or the session ends', async () => {
    const { platform, driver } = harness.open();
    const session = await platform.engine.create({});
    const challenge = { frame: { id: 'f2', parentId: 'f1', url: 'https://challenges.cloudflare.com/turnstile/v0/b/x' } };
    driver.emit('Page.frameNavigated', challenge);
    expect(platform.resources.captcha.list()).toHaveLength(1);
    driver.emit('Page.frameNavigated', { frame: { id: 'f1', url: 'https://shop.example/done' } });
    expect(platform.resources.captcha.list()).toEqual([]);

    driver.emit('Page.frameNavigated', challenge);
    expect(platform.resources.captcha.list()).toHaveLength(1);
    await platform.engine.terminate(session.id);
    expect(platform.resources.captcha.list()).toEqual([]);
  });
});
