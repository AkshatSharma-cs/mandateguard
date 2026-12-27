export const providerNames = ['gemini', 'anthropic', 'groq', 'openai'];

export class ProviderError extends Error {
  constructor(message, { status, code = 'PROVIDER_RESPONSE', retryable = false, retryAfterMs } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseObject(text) {
  if (typeof text !== 'string') throw new ProviderError('Provider returned no text');
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let value;
  try { value = JSON.parse(cleaned); } catch { throw new ProviderError('Provider returned invalid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('Provider returned no JSON object');
  return value;
}

export { parseObject };

function retryAfter(value) {
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export async function requestProvider(name, { system, user, temperature, model, apiKey, signal, onMetrics }, fetchImpl = fetch) {
  if (!providerNames.includes(name)) throw new ProviderError('Unsupported LLM provider', { code: 'PROVIDER_CONFIG' });
  if (!model?.trim() || !apiKey?.trim()) throw new ProviderError('LLM model and API key are required', { code: 'PROVIDER_CONFIG' });
  let url, headers, payload;
  if (name === 'gemini') {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers = { 'content-type': 'application/json', 'x-goog-api-key': apiKey };
    payload = { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { temperature, responseMimeType: 'application/json' } };
  } else if (name === 'anthropic') {
    url = 'https://api.anthropic.com/v1/messages';
    headers = { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    payload = { model, max_tokens: 2048, temperature, system: `${system}\n\nReturn only one valid JSON object.`, messages: [{ role: 'user', content: user }] };
  } else {
    url = name === 'groq' ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
    headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
    payload = { model, temperature, messages: [{ role: 'system', content: `${system}\n\nReturn only one valid JSON object.` }, { role: 'user', content: user }], response_format: { type: 'json_object' } };
  }
  const started = performance.now();
  let response;
  try {
    response = await fetchImpl(url, { method: 'POST', signal, headers, body: JSON.stringify(payload) });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw new ProviderError(`${name} network request failed`, { code: 'PROVIDER_NETWORK', retryable: true });
  }
  if (!response.ok) throw new ProviderError(`${name} request failed with HTTP ${response.status}`, {
    status: response.status, code: 'PROVIDER_HTTP', retryable: [408, 429, 500, 502, 503, 504].includes(response.status),
    retryAfterMs: retryAfter(response.headers?.get?.('retry-after')),
  });
  let body;
  try { body = await response.json(); } catch { throw new ProviderError(`${name} returned an invalid response`); }
  if (!body || typeof body !== 'object') throw new ProviderError(`${name} returned an invalid response`);
  let text;
  if (name === 'gemini') {
    const parts = body.candidates?.[0]?.content?.parts;
    text = Array.isArray(parts) ? parts.map((part) => part?.text ?? '').join('') : undefined;
  } else if (name === 'anthropic') {
    text = Array.isArray(body.content) ? body.content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : undefined;
  }
  else text = body.choices?.[0]?.message?.content;
  const usage = name === 'gemini' ? body.usageMetadata : body.usage;
  const input = name === 'gemini' ? usage?.promptTokenCount : name === 'anthropic' ? usage?.input_tokens : usage?.prompt_tokens;
  const output = name === 'gemini' ? usage?.candidatesTokenCount : name === 'anthropic' ? usage?.output_tokens : usage?.completion_tokens;
  onMetrics?.({ provider: name, latencyMs: Math.round(performance.now() - started),
    inputTokens: Number.isSafeInteger(input) && input >= 0 ? input : null,
    outputTokens: Number.isSafeInteger(output) && output >= 0 ? output : null });
  return parseObject(text);
}
