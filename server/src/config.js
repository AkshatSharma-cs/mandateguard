// server/src/config.js
import 'dotenv/config';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEMO_MODE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  ALLOW_EPHEMERAL_SQLITE_DEMO: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().trim().min(1).default(process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  DB_PATH: z.string().min(1).default('./mandateguard.db'),
  LLM_MODE: z.enum(['live', 'record', 'replay']).default('replay'),
  LLM_PROVIDER: z.enum(['gemini', 'anthropic']).default('gemini'),
  LLM_API_KEY: z.string().optional(),
  // Empty values in an existing .env file should not produce a malformed provider URL.
  LLM_MODEL: z.string().trim().default('gemini-3.8-flash').transform((value) => value || 'gemini-3.8-flash'),
  LLM_FALLBACK_PROVIDER: z.enum(['gemini', 'anthropic']).optional(),
  LLM_FALLBACK_API_KEY: z.string().optional(),
  LLM_FALLBACK_MODEL: z.string().trim().optional(),
  PAYPAL_CLIENT_ID: z.string().default(''),
  PAYPAL_CLIENT_SECRET: z.string().default(''),
  PAYPAL_BASE_URL: z.string().url().default('https://api-m.sandbox.paypal.com'),
  PAYPAL_BUSINESS_EMAIL: z.string().default(''),
  APP_BASE_URL: z.string().url().default(process.env.RENDER_EXTERNAL_URL ?? 'http://localhost:3000'),
  CHANNEL3_API_KEY: z.string().default(''),
  CHANNEL3_API_URL: z.string().url().default('https://api.trychannel3.com'),
  CHANNEL3_REGION: z.string().min(2).max(8).default('US'),
  INCLUDE_DEMO_LISTINGS: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  MAX_LLM_CALLS_PER_RUN: z.coerce.number().int().min(1).max(100).default(20),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join('.'));
  throw new Error(`Invalid environment configuration: ${[...new Set(missing)].join(', ')}`);
}
if (parsed.data.DEMO_MODE !== parsed.data.ALLOW_EPHEMERAL_SQLITE_DEMO) {
  throw new Error('Invalid demo configuration: DEMO_MODE and ALLOW_EPHEMERAL_SQLITE_DEMO must both be true or both be false.');
}
if (parsed.data.NODE_ENV === 'production' && !parsed.data.DEMO_MODE) {
  throw new Error('Production startup is blocked: PostgreSQL runtime persistence is not implemented; refusing to start with SQLite.');
}
if (parsed.data.NODE_ENV === 'production' && ['localhost', '127.0.0.1', '::1'].includes(new URL(parsed.data.APP_BASE_URL).hostname)) {
  throw new Error('Production startup requires APP_BASE_URL to use the deployed public application origin.');
}
if (parsed.data.DEMO_MODE && new URL(parsed.data.PAYPAL_BASE_URL).hostname !== 'api-m.sandbox.paypal.com') {
  throw new Error('Demo mode requires PayPal Sandbox; PAYPAL_BASE_URL must use api-m.sandbox.paypal.com.');
}
if (parsed.data.NODE_ENV === 'production' && parsed.data.DEMO_MODE
  && (!process.env.DB_PATH || !isAbsolute(process.env.DB_PATH))) {
  throw new Error('Production demo mode requires an explicit absolute DB_PATH isolated from local development data.');
}
if (parsed.data.LLM_MODE !== 'replay' && !parsed.data.LLM_API_KEY?.trim()) {
  throw new Error('Invalid environment configuration: LLM_API_KEY is required when LLM_MODE is live or record');
}
const fallbackProviderConfigured = Boolean(parsed.data.LLM_FALLBACK_PROVIDER);
const fallbackModelConfigured = Boolean(parsed.data.LLM_FALLBACK_MODEL?.trim());
const fallbackKeyConfigured = Boolean(parsed.data.LLM_FALLBACK_API_KEY?.trim());
if (fallbackProviderConfigured !== fallbackModelConfigured || (fallbackKeyConfigured && !fallbackProviderConfigured)
  || (parsed.data.LLM_MODE !== 'replay' && fallbackProviderConfigured
    && parsed.data.LLM_FALLBACK_PROVIDER !== parsed.data.LLM_PROVIDER && !fallbackKeyConfigured)) {
  throw new Error('Invalid environment configuration: set fallback provider and model together; a different fallback provider also needs LLM_FALLBACK_API_KEY');
}

const configValue = { ...parsed.data };
const fallbackExplicitlyConfigured = Boolean(configValue.LLM_FALLBACK_PROVIDER || configValue.LLM_FALLBACK_MODEL || configValue.LLM_FALLBACK_API_KEY);
if (!fallbackExplicitlyConfigured && configValue.LLM_PROVIDER === 'gemini') {
  configValue.LLM_FALLBACK_PROVIDER = 'gemini';
  configValue.LLM_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
}
if (!configValue.LLM_FALLBACK_API_KEY && configValue.LLM_FALLBACK_PROVIDER === configValue.LLM_PROVIDER) {
  configValue.LLM_FALLBACK_API_KEY = configValue.LLM_API_KEY;
}
export const config = Object.freeze(configValue);
export default config;
