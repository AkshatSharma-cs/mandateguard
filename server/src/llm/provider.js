// server/src/llm/provider.js
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../config.js';
import { requestProvider, parseObject } from './adapters.js';
import { runProviders } from './reliability.js';

const fixtureDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/llm');

export class ReplayMiss extends Error {
  constructor(sampleId) {
    super(`No recorded LLM response for sample ${sampleId || '(default)'}`);
    this.name = 'ReplayMiss';
    this.code = 'REPLAY_MISS';
  }
}

function fixtureId(provider, model, system, user, temperature, sample_id) {
  return createHash('sha256').update([provider, model, system, user, String(temperature), sample_id].join('')).digest('hex');
}

export async function llmJson({ system, user, temperature = 0, sample_id = '', signal, onMetrics, onSelection }) {
  const providers = [{ name: config.LLM_PROVIDER, model: config.LLM_MODEL, apiKey: config.LLM_API_KEY }];
  if (config.LLM_FALLBACK_PROVIDER && config.LLM_FALLBACK_MODEL
    && (config.LLM_MODE === 'replay' || config.LLM_FALLBACK_API_KEY)) {
    providers.push({ name: config.LLM_FALLBACK_PROVIDER, model: config.LLM_FALLBACK_MODEL, apiKey: config.LLM_FALLBACK_API_KEY });
  }
  if (config.LLM_MODE === 'replay') {
    for (const provider of providers) {
      const fixture = path.join(fixtureDirectory, `${fixtureId(provider.name, provider.model, system, user, temperature, sample_id)}.json`);
      try {
        const value = parseObject(await readFile(fixture, 'utf8'));
        onSelection?.({ provider: provider.name, model: provider.model, mode: 'replay' });
        return value;
      }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    throw new ReplayMiss(sample_id);
  }

  const { value: result, provider: selectedProvider } = await runProviders(providers,
    { system, user, temperature, onMetrics }, {
      signal,
      request: (provider, args) => requestProvider(provider.name, { ...args, model: provider.model, apiKey: provider.apiKey }),
      onFallback: (from, to) => console.warn(`[llm] ${from.name} unavailable; trying configured ${to.name} fallback`),
    });
  if (config.LLM_MODE === 'record') {
    const fixture = path.join(fixtureDirectory, `${fixtureId(selectedProvider.name, selectedProvider.model, system, user, temperature, sample_id)}.json`);
    await mkdir(fixtureDirectory, { recursive: true });
    await writeFile(fixture, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' }).catch(async (error) => {
      if (error.code !== 'EEXIST') throw error;
      // Keep an existing deterministic recording unchanged.
    });
  }
  onSelection?.({ provider: selectedProvider.name, model: selectedProvider.model, mode: config.LLM_MODE });
  return result;
}

let pingCache = { at: 0, value: null, promise: null };
export async function pingLLM() {
  if (config.LLM_MODE === 'replay') return null;
  if (pingCache.value !== null && Date.now() - pingCache.at < 60_000) return pingCache.value;
  if (pingCache.promise) return pingCache.promise;
  pingCache.promise = llmJson({ system: 'Return only JSON: {"ok":true}.', user: 'ping', temperature: 0, sample_id: 'status-ping' })
    .then((value) => value?.ok === true)
    .catch(() => false)
    .then((value) => { pingCache = { at: Date.now(), value, promise: null }; return value; });
  return pingCache.promise;
}
