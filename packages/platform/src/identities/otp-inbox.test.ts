import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpOtpInbox, checkInboxUrl } from './otp-inbox.js';

interface Inbox {
  url: string;
  hits: string[];
  close(): Promise<void>;
}

async function startInbox(answer: (response: http.ServerResponse) => void): Promise<Inbox> {
  const hits: string[] = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url ?? '');
    answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const json = (body: unknown) => (response: http.ServerResponse) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
};

describe('HTTP one-time code inbox', () => {
  const inboxes: Inbox[] = [];
  afterEach(async () => {
    for (const inbox of inboxes.splice(0)) await inbox.close();
  });

  const request = { account: 'demo@acme.test', since: new Date(Date.now() - 1000), timeoutMs: 1500 };
  const local = { allowPrivateTargets: true };

  it('reads the code from an allowed inbox', async () => {
    const inbox = await startInbox(json({ messages: [{ received_at: new Date().toISOString(), body: 'Your code is 481516.' }] }));
    inboxes.push(inbox);
    const code = await new HttpOtpInbox({ url: `${inbox.url}/mail/{account}`, policy: local, pollIntervalMs: 20 }).fetchCode(request);
    expect(code).toBe('481516');
    expect(inbox.hits[0]).toBe('/mail/demo%40acme.test');
  });

  it('never contacts a loopback inbox unless the operator allowed it', async () => {
    const inbox = await startInbox(json({ messages: [{ body: '481516' }] }));
    inboxes.push(inbox);
    const started = Date.now();
    await expect(new HttpOtpInbox({ url: `${inbox.url}/mail` }).fetchCode(request)).rejects.toThrow(/inbox address was refused/);
    // A refusal is final; the poll does not wait for the deadline.
    expect(Date.now() - started).toBeLessThan(1000);
    expect(inbox.hits).toHaveLength(0);
  });

  it('refuses metadata addresses whatever the policy', async () => {
    await expect(new HttpOtpInbox({ url: 'http://169.254.169.254/latest/meta-data', policy: local }).fetchCode(request)).rejects.toThrow(/metadata/);
    expect(() => checkInboxUrl('http://169.254.169.254/{account}', local)).toThrow(/metadata/);
    expect(() => checkInboxUrl('https://mail.example.test/{account}')).not.toThrow();
  });

  it('refuses a name that resolves to a private address', async () => {
    let fetched = 0;
    const inbox = new HttpOtpInbox({
      url: 'https://mail.example.test/inbox',
      lookup: async () => [{ address: '10.0.0.8', family: 4 }],
      fetch: (async () => {
        fetched += 1;
        return new Response('481516');
      }) as typeof fetch,
    });
    await expect(inbox.fetchCode(request)).rejects.toThrow(/private address/);
    expect(fetched).toBe(0);
  });

  it('does not follow a redirect', async () => {
    const target = await startInbox(json({ messages: [{ body: '481516' }] }));
    const redirector = await startInbox((response) => {
      response.writeHead(307, { Location: `${target.url}/mail` });
      response.end();
    });
    inboxes.push(target, redirector);
    await expect(new HttpOtpInbox({ url: `${redirector.url}/mail`, policy: local, pollIntervalMs: 20 }).fetchCode(request)).rejects.toThrow(/refused/);
    expect(target.hits).toHaveLength(0);

    // Other redirect codes are plain failed answers; they are not followed either.
    const moved = await startInbox((response) => {
      response.writeHead(302, { Location: `${target.url}/mail` });
      response.end();
    });
    inboxes.push(moved);
    await expect(new HttpOtpInbox({ url: `${moved.url}/mail`, policy: local, pollIntervalMs: 20 }).fetchCode({ ...request, timeoutMs: 100 })).rejects.toThrow(/answered 302/);
    expect(target.hits).toHaveLength(0);
  });
});
