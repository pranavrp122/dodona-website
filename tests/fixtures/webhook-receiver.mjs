// Test-only webhook receiver: a local HTTP server that records each delivery and checks its Dodona-Signature the way a
// supplier would, with verifySignature over the raw body. It answers with queued statuses, a redirect, or never.
import { createServer } from 'node:http';
import { verifySignature } from '../../lib/provider-api/webhooks.mjs';

/**
 * Options: `statuses` answered in turn (200 once they run out), `redirectTo` to answer every request with a 302 there,
 * and `hang` to never answer. setSecret(whsec) turns on signature checks for later deliveries.
 */
export async function startReceiver({ statuses = [], redirectTo = null, hang = false } = {}) {
  const received = [];
  const queue = [...statuses];
  let secret = null;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    received.push({ path: request.url, headers: request.headers, body, verified: secret ? verifySignature(request.headers['dodona-signature'], body, secret) : null });
    if (hang) return;
    if (redirectTo) { response.writeHead(302, { Location: redirectTo }); return response.end(); }
    response.writeHead(queue.length ? queue.shift() : 200, { 'Content-Type': 'text/plain' });
    response.end('this body is ignored by the sender');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hooks`;
  return {
    url, received,
    setSecret(value) { secret = value; },
    async waitFor(count, ms = 3000) {
      const until = Date.now() + ms;
      while (received.length < count && Date.now() < until) await new Promise(r => setTimeout(r, 20));
      return received.length >= count;
    },
    close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}
