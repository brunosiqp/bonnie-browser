// Receives webhook deliveries and rejects any whose signature does not verify.
//
//   BONNIE_WEBHOOK_SECRET=... node webhook-receiver.ts [port]
//   node webhook-receiver.ts --self-test     signs a sample delivery and posts it to itself
//
// The secret is shown once, when the webhook is registered.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WEBHOOK_SIGNATURE_HEADER, signWebhookPayload, verifyWebhookSignature } from '@bonnie/sdk';

const selfTest = process.argv.includes('--self-test');
const secret = process.env.BONNIE_WEBHOOK_SECRET ?? (selfTest ? 'self-test-secret' : '');
if (!secret) {
  console.error('Set BONNIE_WEBHOOK_SECRET to the signing secret of the webhook.');
  process.exit(2);
}
const port = selfTest ? 0 : Number(process.argv[2] ?? 8787);

const server = http.createServer((request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(405).end();
    return;
  }
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    // Verify the bytes exactly as received: parsing and re-encoding JSON would change them.
    const raw = Buffer.concat(chunks);
    const header = request.headers[WEBHOOK_SIGNATURE_HEADER];
    if (!verifyWebhookSignature(secret, raw, Array.isArray(header) ? header[0] : header)) {
      console.warn('Rejected a delivery with a missing, stale or wrong signature.');
      response.writeHead(401).end();
      return;
    }
    let event: { type?: string; event_type?: string };
    try {
      event = JSON.parse(raw.toString('utf8')) as typeof event;
    } catch {
      response.writeHead(400).end();
      return;
    }
    console.log(`Verified event: ${event.type ?? event.event_type ?? 'unknown'}`);
    // Answer quickly; do slow work after responding so the delivery is not retried.
    response.writeHead(204).end();
  });
});

server.listen(port, '127.0.0.1', () => {
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  console.log(`Listening on ${address}`);
  if (selfTest) void runSelfTest(address);
});

async function runSelfTest(address: string): Promise<void> {
  const body = JSON.stringify({ type: 'session.completed', data: { session_id: 'example' } });
  const post = (signature: string): Promise<Response> =>
    fetch(address, { method: 'POST', body, headers: { 'content-type': 'application/json', [WEBHOOK_SIGNATURE_HEADER]: signature } });
  const good = await post(signWebhookPayload(secret, body));
  const bad = await post(signWebhookPayload('another-secret', body));
  console.log(`Signed with the right secret: HTTP ${good.status}. Signed with a wrong one: HTTP ${bad.status}.`);
  server.close();
  process.exitCode = good.status === 204 && bad.status === 401 ? 0 : 1;
}
