// Share pending requests. Each caller can cancel independently.
export function createDiscoveryRequests({ clock = Date.now, ttlMs = 60_000, capacity = 100 } = {}) {
  const pending = new Map();
  const presentation = new Map();

  return async function request(key, load, signal) {
    signal?.throwIfAborted();
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, waiters: 0 };
      entry.promise = Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        const products = await load(controller.signal);
        controller.signal.throwIfAborted();
        const now = clock();
        const previous = presentation.get(key);
        // Cache image URLs only. Fresh provider results supply all commercial evidence.
        const result = products.map(product => ({ ...product,
          image_url: product.image_url ?? (previous?.expires > now ? previous.images.get(product.product_id) : null) ?? null }));
        const images = new Map(products.filter(product => product.image_url)
          .map(product => [product.product_id, product.image_url]));
        if (images.size) {
          presentation.delete(key);
          presentation.set(key, { images, expires: now + ttlMs });
          if (presentation.size > capacity) presentation.delete(presentation.keys().next().value);
        }
        return result;
      }).finally(() => { if (pending.get(key) === entry) pending.delete(key); });
      pending.set(key, entry);
    }
    entry.waiters++;
    let onAbort;
    try {
      if (!signal) return await entry.promise;
      return await Promise.race([entry.promise, new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (--entry.waiters === 0 && pending.get(key) === entry) {
        pending.delete(key);
        entry.controller.abort();
      }
    }
  };
}
