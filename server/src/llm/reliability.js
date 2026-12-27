import { setTimeout as sleep } from 'node:timers/promises';

export const MAX_PROVIDER_ATTEMPTS = 2;
export const REQUEST_BUDGET_MS = 30_000;
export const MAX_RETRY_DELAY_MS = 2_000;

export async function runProviders(providers, args, {
  request, signal, delay = (ms, abortSignal) => sleep(ms, undefined, { signal: abortSignal }),
  budgetMs = REQUEST_BUDGET_MS, onFallback = () => {},
} = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  const timer = setTimeout(() => controller.abort(new Error('LLM request timed out')), budgetMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (let index = 0; index < providers.length; index += 1) {
      const provider = providers[index];
      for (let attempt = 0; attempt < MAX_PROVIDER_ATTEMPTS; attempt += 1) {
        controller.signal.throwIfAborted();
        try {
          return { value: await request(provider, { ...args, signal: controller.signal }), provider };
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason;
          if (!error?.retryable) throw error;
          const wait = error.retryAfterMs ?? 300;
          if (attempt + 1 < MAX_PROVIDER_ATTEMPTS && wait <= MAX_RETRY_DELAY_MS) {
            await delay(wait, controller.signal);
            continue;
          }
          if (index + 1 === providers.length) throw error;
          onFallback(provider, providers[index + 1]);
          break;
        }
      }
    }
    throw new Error('No LLM providers configured');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
