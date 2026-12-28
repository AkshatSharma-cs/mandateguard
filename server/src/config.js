// server/src/config.js
import 'dotenv/config';
import { checkOrigin } from './paypal/sandbox.js';
import { z } from 'zod';
import { defaultRetailers, parseRetailers } from './catalogue/retailers.js';
import { shopifyProfile } from './catalogue/providers/shopify.js';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEMO_MODE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().trim().min(1).default(process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  DATABASE_URL: z.string().trim().min(1).optional(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  PG_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
  PG_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(10000),
  PGSSLMODE: z.enum(['disable', 'require', 'verify-full']).default('verify-full'),
  LLM_MODE: z.enum(['live', 'record', 'replay']).default('replay'),
  LLM_PROVIDER: z.enum(['gemini', 'anthropic', 'groq', 'openai']).default('gemini'),
  LLM_API_KEY: z.string().optional(),
  // Empty values in an existing .env file should not produce a malformed provider URL.
  LLM_MODEL: z.string().trim().default('gemini-3.8-flash').transform((value) => value || 'gemini-3.8-flash'),
  LLM_FALLBACK_PROVIDER: z.enum(['gemini', 'anthropic', 'groq', 'openai']).optional(),
  LLM_FALLBACK_API_KEY: z.string().optional(),
  LLM_FALLBACK_MODEL: z.string().trim().optional(),
  PAYPAL_WEBHOOK_ID: z.string().default(''),
  PAYPAL_SANDBOX_ENABLED: z.enum(['false','true']).default('false'),
  PAYPAL_CLIENT_ID: z.string().default(''),
  PAYPAL_CLIENT_SECRET: z.string().default(''),
  PAYPAL_BASE_URL: z.string().url().default('https://api-m.sandbox.paypal.com'),
  PAYPAL_BUSINESS_EMAIL: z.string().default(''),
  APP_BASE_URL: z.string().url().default(process.env.RENDER_EXTERNAL_URL ?? 'http://localhost:3000'),
  CHANNEL3_API_KEY: z.string().default(''),
  CHANNEL3_API_URL: z.string().url().default('https://api.trychannel3.com'),
  CHANNEL3_DISCOVERY_RETAILERS: z.string().default(defaultRetailers).transform(parseRetailers),
  CHANNEL3_REGION: z.string().min(2).max(8).default('US'),
  SHOPIFY_DISCOVERY_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SHOPIFY_CLIENT_ID: z.string().trim().default(''),
  SHOPIFY_CLIENT_SECRET: z.string().default(''),
  SHOPIFY_UCP_PROFILE_URL: z.string().trim().optional(),
  SHOPIFY_ENRICHMENT_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  SHOPIFY_DETAIL_LIMIT: z.coerce.number().int().min(0).max(3).default(3),
  SHOPIFY_DETAIL_CONCURRENCY: z.coerce.number().int().min(1).max(2).default(2),
  SHOPIFY_DETAIL_BUDGET_MS: z.coerce.number().int().min(1).max(2000).default(2000),
  INCLUDE_DEMO_LISTINGS: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  MAX_LLM_CALLS_PER_RUN: z.coerce.number().int().min(1).max(100).default(20),
  APPROVAL_HMAC_SECRET: z.string().optional(),
  APPROVAL_HMAC_KEY_ID: z.string().trim().min(1).max(64).default('v1'),
  APPROVAL_HMAC_PREVIOUS_SECRETS: z.string().optional(),
  APPROVAL_TTL_SECONDS: z.coerce.number().int().min(30).max(86400).default(900),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join('.'));
  throw new Error(`Invalid environment configuration: ${[...new Set(missing)].join(', ')}`);
}
if (parsed.data.NODE_ENV === 'production' && !parsed.data.DATABASE_URL) {
  throw new Error('Production startup requires DATABASE_URL for PostgreSQL; SQLite fallback is disabled.');
}
if (parsed.data.NODE_ENV === 'production' && parsed.data.PGSSLMODE !== 'verify-full') {
  throw new Error('Production startup requires verified PostgreSQL TLS; set PGSSLMODE=verify-full.');
}
if (parsed.data.NODE_ENV === 'production' && (!parsed.data.APPROVAL_HMAC_SECRET || parsed.data.APPROVAL_HMAC_SECRET.length < 32)) {
  throw new Error('Production startup requires APPROVAL_HMAC_SECRET (at least 32 characters) for purchase approval integrity.');
}
checkOrigin(parsed.data);
if (parsed.data.NODE_ENV === 'production' && ['localhost', '127.0.0.1', '::1'].includes(new URL(parsed.data.APP_BASE_URL).hostname)) {
  throw new Error('Production startup requires APP_BASE_URL to use the deployed public application origin.');
}
if (parsed.data.LLM_MODE !== 'replay' && !parsed.data.LLM_API_KEY?.trim()) {
  throw new Error('Invalid environment configuration: LLM_API_KEY is required when LLM_MODE is live or record');
}
if (parsed.data.LLM_MODE !== 'replay' && parsed.data.LLM_PROVIDER !== 'gemini' && !process.env.LLM_MODEL?.trim()) {
  throw new Error('Invalid environment configuration: set LLM_MODEL for the selected provider');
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
if (configValue.SHOPIFY_DISCOVERY_ENABLED) configValue.SHOPIFY_UCP_PROFILE_URL = shopifyProfile(configValue);
// Preserve lookup of recordings made with the historical Gemini fallback.
if (configValue.LLM_MODE === 'replay' && configValue.LLM_PROVIDER === 'gemini' && !configValue.LLM_FALLBACK_PROVIDER) {
  configValue.LLM_FALLBACK_PROVIDER = 'gemini';
  configValue.LLM_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
}
if (!configValue.LLM_FALLBACK_API_KEY && configValue.LLM_FALLBACK_PROVIDER === configValue.LLM_PROVIDER) {
  configValue.LLM_FALLBACK_API_KEY = configValue.LLM_API_KEY;
}
export const config = Object.freeze(configValue);
export default config;
