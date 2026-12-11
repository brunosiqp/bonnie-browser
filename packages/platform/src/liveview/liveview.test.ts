import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { PlatformOptions } from '../platform.js';
import { AUTH, HOST, createHarness } from '../testing/harness.js';
import { defaultFrameAncestors, sanitizeFrameAncestors } from './liveview.js';
import { renderLiveViewPage } from './page.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

/** The `frame-ancestors` sources of the live view page served by a platform with these options. */
async function ancestorsWith(options: Partial<PlatformOptions>): Promise<{ sources: string[]; headers: Record<string, unknown> }> {
  const { platform } = harness.open(options);
  const session = await platform.engine.create({});
  const token = platform.tokens.mint(session.id, 'live_view_read_only').secret;
  const response = await platform.app.inject({ method: 'GET', url: `/live/${session.id}?token=${token}`, headers: { host: HOST } });
  expect(response.statusCode).toBe(200);
  const directive = String(response.headers['content-security-policy'])
    .split('; ')
    .filter((entry) => entry.startsWith('frame-ancestors '));
  expect(directive).toHaveLength(1);
  return { sources: (directive[0] as string).split(' ').slice(1), headers: response.headers };
}

describe('live view: who may embed the page', () => {
  it('is the platform itself when nothing is configured', async () => {
    const { sources, headers } = await ancestorsWith({});
    expect(sources).toEqual(["'self'"]);
    expect(String(headers['content-security-policy'])).not.toContain('*');
  });

  it('includes the origins the platform already accepts requests from', async () => {
    const { sources } = await ancestorsWith({ allowedOrigins: ['https://console.example.com', 'http://localhost:5173/'] });
    expect(sources).toEqual(["'self'", 'https://console.example.com', 'http://localhost:5173']);
  });

  it('is exactly what the option says when the option is set', async () => {
    expect((await ancestorsWith({ liveView: { frameAncestors: ['https://app.example.com'] }, allowedOrigins: ['https://console.example.com'] })).sources).toEqual([
      'https://app.example.com',
    ]);
    // Embedding anywhere is a choice the operator can still make, explicitly.
    expect((await ancestorsWith({ liveView: { frameAncestors: ['*'] } })).sources).toEqual(['*']);
    expect((await ancestorsWith({ liveView: { frameAncestors: [] } })).sources).toEqual(["'none'"]);
  });

  it('keeps only well-formed sources, so a value can never add a directive or a header', () => {
    expect(defaultFrameAncestors()).toEqual(["'self'"]);
    expect(defaultFrameAncestors(['https://a.example', 'https://a.example/'])).toEqual(["'self'", 'https://a.example']);
    expect(
      sanitizeFrameAncestors([
        ' https://ok.example ',
        "https://x.example; script-src 'unsafe-inline'",
        'https://x.example, https://y.example',
        'https://x.example\r\nSet-Cookie: a=b',
        'https://x.example https://y.example',
        '',
        '; default-src *',
        'https://*.example.com',
        "'self'",
      ]),
    ).toEqual(['https://ok.example', 'https://*.example.com', "'self'"]);
    const page = renderLiveViewPage('bm9uY2U=', HOST);
    expect(page.headers['Content-Security-Policy'] ?? page.headers['content-security-policy']).toContain("frame-ancestors 'self'");
  });
});

describe('addresses the REST routes accept', () => {
  it('sends a session to web addresses only, through every route that takes one', async () => {
    const { platform, driver } = harness.open();
    const session = await platform.engine.create({});
    const goto = async (url: string) =>
      platform.app.inject({ method: 'POST', url: `/v1/sessions/${session.id}/goto`, headers: AUTH, payload: { url } });

    expect((await goto('https://example.com/')).statusCode).toBe(200);
    const refused = ['file:///C:/Windows/win.ini', 'chrome://version', 'about:version', 'view-source:https://example.com/', 'javascript:alert(1)', 'devtools://devtools/x', 'ms-settings:privacy'];
    for (const url of refused) expect((await goto(url)).statusCode, url).toBe(400);

    // The controller holds the same line for callers that do not come through that route.
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'about:flags']) {
      await expect(session.controller.navigate(session.controller.requireActivePage(), url)).rejects.toMatchObject({ status: 400 });
      await expect(session.controller.createPage(url)).rejects.toMatchObject({ status: 400 });
    }
    const opened = [...driver.sent('Page.navigate'), ...driver.sent('Target.createTarget')].map((command) => String(command.params['url']));
    expect(opened).toEqual(['https://example.com/']);

    // A session cannot be created on such an address either.
    const created = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: AUTH, payload: { session: { initial_url: 'file:///etc/passwd' } } });
    expect(created.statusCode, created.body).toBe(400);
    expect(driver.launches).toHaveLength(1);
    expect(driver.sent('Page.navigate').map((command) => String(command.params['url']))).toEqual(['https://example.com/']);
  });
});
