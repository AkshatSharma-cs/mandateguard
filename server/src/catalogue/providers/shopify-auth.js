const authError = () => Object.assign(new Error('Shopify Agent Identity authentication unavailable'), { code: 'SHOPIFY_AUTH' });

// Tokens are process-local. JWT expiry is scheduling metadata only, never trust evidence.
export function createShopifyAuth({ fetchImpl, settings, timeoutMs, clock }) {
  let cached; let pending;
  async function acquire(signal) {
    const response = await fetchImpl('https://api.shopify.com/auth/access_token', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: settings.SHOPIFY_CLIENT_ID, client_secret: settings.SHOPIFY_CLIENT_SECRET, grant_type: 'client_credentials' }),
    });
    if (!response.ok) throw authError();
    const body = await response.json(); signal.throwIfAborted();
    if (typeof body.access_token !== 'string' || !body.access_token || /\s/.test(body.access_token)) throw authError();
    let expiresAt;
    if (Number.isFinite(body.expires_in) && body.expires_in > 0) expiresAt = clock() + body.expires_in * 1000;
    else {
      try { expiresAt = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url').toString()).exp * 1000; } catch { throw authError(); }
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= clock() + 1000) throw authError();
    cached = { value: body.access_token, expiresAt };
    return cached.value;
  }
  async function token(signal, rejectedToken) {
    signal?.throwIfAborted();
    const hasId = Boolean(settings.SHOPIFY_CLIENT_ID); const hasSecret = Boolean(settings.SHOPIFY_CLIENT_SECRET);
    if (!hasId || !hasSecret) {
      if (hasId || hasSecret || settings.NODE_ENV === 'production') throw authError();
      return null; // Explicitly isolated test/development anonymous compatibility.
    }
    if (rejectedToken && cached?.value === rejectedToken) cached = undefined;
    if (cached && cached.expiresAt > clock() + 30000) return cached.value;
    if (!pending) {
      const controller = new AbortController();
      const task = { controller, users: 0 };
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      task.promise = acquire(controller.signal).catch(() => { throw authError(); }).finally(() => { clearTimeout(timer); if (pending === task) pending = undefined; });
      pending = task;
    }
    const task = pending; task.users++;
    let abort;
    try {
      return await Promise.race([task.promise, new Promise((_, reject) => {
        abort = () => reject(signal.reason); signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      })]);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (--task.users === 0 && pending === task) { task.controller.abort(); pending = undefined; }
    }
  }
  return { token };
}
