import http from 'node:http';

const endpoint = '/api/paypal/webhook';
const limit = 100 * 1024;
const headerNames = ['content-type', 'paypal-auth-algo', 'paypal-cert-url',
  'paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time'];
let active = 0;

function respond(res, status) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'cache-control': 'no-store', 'content-length': '0' });
  res.end();
}

const server = http.createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 8192 },
  async (req, res) => {
    if (req.url !== endpoint) { req.resume(); return respond(res, 404); }
    if (req.method !== 'POST') {
      req.resume();
      res.setHeader('allow', 'POST');
      return respond(res, 405);
    }
    if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
      req.resume();
      return respond(res, 415);
    }
    if (Number(req.headers['content-length']) > limit) { req.resume(); return respond(res, 413); }
    if (active >= 12) { req.resume(); return respond(res, 503); }

    const headers = {};
    for (const name of headerNames) {
      const values = req.headersDistinct[name] ?? [];
      if (values.length > 1) { req.resume(); return respond(res, 400); }
      if (values.length === 1) headers[name] = values[0];
    }
    active++;
    const abort = new AbortController();
    const inputTimeout = setTimeout(() => req.destroy(), 10000);
    res.once('close', () => abort.abort());
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > limit) {
          respond(res, 413);
          req.resume();
          return;
        }
        chunks.push(chunk);
      }
      clearTimeout(inputTimeout);
      const upstream = await fetch('http://127.0.0.1:3000' + endpoint, {
        method: 'POST', headers, body: Buffer.concat(chunks, bytes), redirect: 'manual',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(35000)]),
      });
      respond(res, upstream.status);
      await upstream.body?.cancel();
    } catch {
      respond(res, req.complete ? 502 : 400);
    } finally {
      clearTimeout(inputTimeout);
      active--;
    }
  });

server.keepAliveTimeout = 3000;
server.maxConnections = 64;
server.listen(4389, '127.0.0.1');
