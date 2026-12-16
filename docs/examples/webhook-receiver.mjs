/**
 * A sample Dodona webhook receiver with no dependencies, for suppliers to copy. It reads the raw body, checks the
 * Dodona-Signature header (t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body"> under your endpoint's whsec_ secret) with a
 * five-minute tolerance, and answers 200 only to a verified event. Retries reuse the event id, so act on each id once.
 *
 * Run it with   DODONA_WEBHOOK_SECRET=whsec_... PORT=4242 node docs/examples/webhook-receiver.mjs
 */
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const TOLERANCE_SECONDS = 5 * 60;
const MAX_BODY_BYTES = 64 * 1024;

/** True when `header` signs `body` (the raw text) under `secret` and its timestamp is within the tolerance of `nowMs`. */
export function verify(header, body, secret, nowMs = Date.now()) {
  if (typeof header !== 'string' || !secret) return false;
  const fields = header.split(',').map(part => part.trim().split('='));
  const t = fields.find(([name]) => name === 't')?.[1];
  const signatures = fields.filter(([name, value]) => name === 'v1' && /^[0-9a-f]{64}$/.test(value || '')).map(([, value]) => value);
  if (!/^\d{1,12}$/.test(t || '') || !signatures.length) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
  return signatures.some(value => timingSafeEqual(Buffer.from(value), expected));
}

/** A request handler that verifies each delivery and hands the parsed event to onEvent once per event id. */
export function webhookHandler({ secret, onEvent = () => {}, now = Date.now }) {
  const seen = new Set();
  return async (request, response) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        response.writeHead(413);
        return response.end();
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if (request.method !== 'POST' || !verify(request.headers['dodona-signature'], body, secret, now())) {
      response.writeHead(400, { 'Content-Type': 'text/plain' });
      return response.end('signature not verified');
    }
    const event = JSON.parse(body);
    if (!seen.has(event.id)) {
      seen.add(event.id);
      await onEvent(event);
    }
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('ok');
  };
}

/** An HTTP server around webhookHandler. */
export const createReceiver = options => createServer(webhookHandler(options));

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const secret = process.env.DODONA_WEBHOOK_SECRET;
  if (!secret) {
    process.stderr.write('Set DODONA_WEBHOOK_SECRET to the whsec_ secret shown when you created the endpoint.\n');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 4242);
  createReceiver({ secret, onEvent: event => process.stdout.write(`${event.type} ${event.id}\n`) })
    .listen(port, () => process.stdout.write(`Listening for Dodona webhooks on port ${port}\n`));
}
