// server/src/index.js
import express from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import mandatesRouter, { asyncHandler } from './routes/mandates.js';
import agentRouter, { catalogueRouter } from './routes/agent.js';
import paymentsRouter, { paypalWebhook } from './routes/payments.js';
import auditRouter from './routes/audit.js';
import companionRouter from './routes/companion.js';
import discoveryRouter, { demoDiscovery } from './routes/discovery.js';
import v1Router from './routes/v1.js';
import { getStatus } from './status.js';
import testsRouter from './routes/tests.js';
import { getMerchants, getProduct } from './catalogue/index.js';
import { createAuthService, createSessionMiddleware, requireAuth, requireCsrf, sessionCookies, clearSessionCookies, AuthError } from './auth.js';
import { db, pool, consumeRateLimit } from './db.js';
import { migrate } from './migratePostgres.js';
import { merchantSlug } from './catalogue/productUrl.js';

export { asyncHandler };

const app = express();
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

app.use(express.json({ limit: '100kb' }));
app.post('/api/demo/search', demoDiscovery);
app.post(/^\/api\/paypal\/webhook$/, paypalWebhook);
app.use((req, _res, next) => {
  req.cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((item) => item.trim()).filter(Boolean)
    .map((item) => { const index = item.indexOf('='); let value = item.slice(index + 1); try { value = decodeURIComponent(value); } catch { value = ''; } return [item.slice(0, index), value]; }));
  next();
});
const auth = createAuthService({ database: db });
app.use(createSessionMiddleware(auth));
const authLimiter = asyncHandler(async (req, res, next) => {
  const key = `auth:${req.ip}:${req.path}`;
  const result = await consumeRateLimit(key, { limit: 10, windowMs: 900000 });
  if (!result.allowed) return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } });
  next();
});
app.post('/api/auth/register', authLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254), password: z.string().min(12).max(256), preserve_guest: z.boolean().optional() }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: { code: 'INVALID_REGISTRATION', message: 'Enter a valid email and a password with at least 12 characters.' } });
  if (parsed.data.preserve_guest && !req.auth?.guest) {
    return res.status(409).json({ error: { code: 'GUEST_REQUIRED', message: 'The guest workspace is no longer available.' } });
  }
  try { const session = await auth.register({ email: parsed.data.email.toLowerCase(), password: parsed.data.password,
    guestSession: parsed.data.preserve_guest ? req.auth : undefined,
    oldSession: req.auth?.guest ? req.sessionToken : undefined });
    res.setHeader('Set-Cookie', sessionCookies(session)); return res.status(201).json({ user: session.user });
  } catch (error) { if (error instanceof AuthError) return res.status(error.status).json({ error: { code: error.code, message: error.message } }); throw error; }
}));
app.post('/api/auth/login', authLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(256) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' } });
  try { const session = await auth.login({ email: parsed.data.email, password: parsed.data.password,
    oldSession: req.auth?.guest ? req.sessionToken : undefined });
    res.setHeader('Set-Cookie', sessionCookies(session)); return res.json({ user: session.user });
  } catch (error) { if (error instanceof AuthError) return res.status(error.status).json({ error: { code: error.code, message: error.message } }); throw error; }
}));
app.post('/api/auth/guest', authLimiter, asyncHandler(async (req, res) => {
  if (req.get('origin') !== new URL(config.APP_BASE_URL).origin) {
    return res.status(403).json({ error: { code: 'ORIGIN_REJECTED', message: 'Open MandateGuard directly to start a guest workspace.' } });
  }
  if (req.auth) {
    const { user_id, workspace_id, role, guest, email } = req.auth;
    return res.json({ user: { user_id, workspace_id, role, guest, ...(!guest && { email }) } });
  }
  const input = z.object({ restart: z.boolean().optional() }).strict().safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid guest session request.' } });
  try {
    const session = await auth.startGuest(req.cookies.mg_session, input.data.restart);
    res.setHeader('Set-Cookie', sessionCookies(session));
    return res.status(201).json({ user: session.user });
  } catch (error) {
    if (error instanceof AuthError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    throw error;
  }
}));
app.post('/api/auth/demo', authLimiter, asyncHandler(async (req, res) => {
  if (!config.DEMO_MODE) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  if (req.auth) return res.json({ user: { user_id: req.auth.user_id, workspace_id: req.auth.workspace_id, role: req.auth.role } });
  const origin = req.get('origin');
  if (origin && origin !== new URL(config.APP_BASE_URL).origin) {
    return res.status(403).json({ error: { code: 'ORIGIN_REJECTED', message: 'Open MandateGuard directly to start a demo workspace.' } });
  }
  const session = await auth.register({
    email: `visitor-${randomBytes(16).toString('hex')}@demo.invalid`,
    password: randomBytes(32).toString('base64url'),
  });
  res.setHeader('Set-Cookie', sessionCookies(session));
  return res.status(201).json({ user: { user_id: session.user.user_id, workspace_id: session.user.workspace_id, role: session.user.role } });
}));
app.get('/api/auth/me', (req, res) => req.auth ? res.json({ user: { user_id: req.auth.user_id, guest: req.auth.guest, ...(!req.auth.guest && { email: req.auth.email }), workspace_id: req.auth.workspace_id, role: req.auth.role } })
  : res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } }));
app.post('/api/auth/logout', requireAuth, requireCsrf, asyncHandler(async (req, res) => { await auth.revoke(req.sessionToken); res.setHeader('Set-Cookie', clearSessionCookies()); res.status(204).end(); }));
app.use((req, res, next) => {
  const origin = req.get('origin') ?? '';
  if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  return next();
});
app.get('/', (_req, res) => res.redirect('/app/'));
app.use(express.static(publicDirectory));
app.get('/demo-store/:merchant/:id.html', (req, res) => {
  const product = getProduct(req.params.id);
  if (!product || merchantSlug(product.merchant_id) !== req.params.merchant) return renderDemoNotFound(res);
  return renderDemoProduct(res, product);
});
app.get('/demo-store/:id.html', (req, res) => {
  const product = getProduct(req.params.id);
  if (!product) return renderDemoNotFound(res);
  return renderDemoProduct(res, product);
});
const demoStoreStylesheet = (() => {
  try {
    const html = readFileSync(path.join(publicDirectory, 'app', 'index.html'), 'utf8');
    return /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/.exec(html)?.[1] ?? null;
  } catch { return null; }
})();
function renderDemoNotFound(res) {
  res.status(404).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Listing not found — MandateGuard Demo Store</title>${demoStoreStylesheet ? `<link rel="stylesheet" href="${demoStoreStylesheet}">` : ''}<style>${demoStoreCss}</style></head><body class="demo-store-page"><main class="demo-store-shell"><section class="demo-store-card demo-store-not-found"><span class="tag tag-neutral">Demo Store</span><h1 class="text-h2">Listing not found</h1><p>This demo product link is invalid or no longer available.</p><a class="button button-primary" href="/app/#/console">Return to MandateGuard</a></section></main></body></html>`);
}
function renderDemoProduct(res, product) {
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  const merchant = getMerchants().find((entry) => entry.merchant_id === product.merchant_id);
  const merchantName = escapeHtml(merchant?.name ?? product.merchant_id);
  const category = escapeHtml(product.category ?? 'Not recorded');
  const attributes = product.attributes && typeof product.attributes === 'object' ? Object.entries(product.attributes) : [];
  const specifications = attributes.length
    ? attributes.map(([name, value]) => `<li><span>${escapeHtml(name.replaceAll('_', ' '))}</span><strong>${escapeHtml(typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value)}</strong></li>`).join('')
    : '<li><span>Structured specifications</span><strong>Not recorded in catalogue</strong></li>';
  const bundleLabel = product.is_bundle === true ? 'Bundle' : product.is_bundle === false ? 'Single item' : 'Bundle status unverified';
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#FFFFFF"><title>${escapeHtml(product.title)} — Demo Store</title>${demoStoreStylesheet ? `<link rel="stylesheet" href="${escapeHtml(demoStoreStylesheet)}">` : ''}<style>${demoStoreCss}</style></head>
<body class="demo-store-page"><header class="demo-store-header"><a class="demo-store-brand" href="/app/" aria-label="MandateGuard home">MandateGuard <span class="tag tag-sandbox">Synthetic Demo Store</span></a><span class="demo-store-header-note">Example product listing</span></header>
<main class="demo-store-shell"><a class="button button-outline button-sm demo-store-back" href="/app/#/console">← Return to MandateGuard</a><section class="demo-store-card" aria-labelledby="product-title"><div class="demo-store-copy"><p class="demo-store-eyebrow">Synthetic demo product</p><h1 id="product-title" class="text-h2">${escapeHtml(product.title)}</h1><div class="demo-store-tags"><span class="tag tag-brand">${category}</span><span class="tag ${product.is_bundle === true ? 'status-block' : product.is_bundle === null ? 'status-review' : 'tag-neutral'}">${escapeHtml(bundleLabel)}</span></div><p class="demo-store-disclosure">This is a synthetic MandateGuard demo listing, not a real retailer offer.</p><h2 class="demo-store-section-title">Specifications</h2><ul class="demo-store-specs">${specifications}</ul><h2 class="demo-store-section-title">Product description</h2><p class="demo-store-description">${escapeHtml(product.description)}</p></div><aside class="demo-store-summary" aria-label="Product purchase details"><p class="demo-store-eyebrow">Listed demo price</p><p class="demo-store-price">$${(product.price_cents / 100).toFixed(2)} <span>${escapeHtml(product.currency)}</span></p><dl class="demo-store-meta"><div><dt>Merchant</dt><dd>${merchantName}</dd></div><div><dt>Category</dt><dd>${category}</dd></div><div><dt>Product ID</dt><dd><code>${escapeHtml(product.product_id)}</code></dd></div></dl><p class="demo-store-disclosure">No purchase is made on this page.</p></aside></section></main></body></html>`);
}
const demoStoreCss = `
.demo-store-page{min-width:320px;min-height:100vh;background:var(--color-mist,#f5f7fa);color:var(--color-ink,#000);font-family:var(--font-sans,"Helvetica Neue",Arial,sans-serif)}
.demo-store-header{min-height:72px;padding:12px max(16px,calc((100% - 1200px)/2));display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid var(--color-line,#dadddd);background:var(--color-paper,#fff)}
.demo-store-brand{display:flex;align-items:center;gap:14px;color:var(--color-brand-dark,#002994);font-weight:600}.demo-store-header-note{color:var(--color-ink-2,#4a5568);font-size:14px}
.demo-store-shell{width:min(1200px,calc(100% - 32px));margin:0 auto;padding:32px 0 72px}.demo-store-back{margin-bottom:20px}
.demo-store-card{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,320px);gap:clamp(24px,5vw,64px);padding:clamp(24px,5vw,56px);border:1px solid var(--color-line,#dadddd);border-radius:var(--radius-lg,24px);background:var(--color-paper,#fff);box-shadow:0 12px 40px #0029940a}
.demo-store-copy{min-width:0}.demo-store-eyebrow{margin:0 0 8px;color:var(--color-ink-2,#4a5568);font:500 13px/18px var(--font-mono,monospace);letter-spacing:.04em;text-transform:uppercase}
.demo-store-card h1{margin:0 0 18px}.demo-store-tags{display:flex;flex-wrap:wrap;gap:8px}.demo-store-disclosure{margin:20px 0;padding:12px 14px;border-left:3px solid var(--color-brand-dark,#002994);border-radius:4px;background:var(--color-tint,#e8eefb);font-size:15px;line-height:22px}
.demo-store-section-title{margin:28px 0 10px;font-size:20px;line-height:28px;font-weight:500}.demo-store-specs{margin:0;padding:0;list-style:none;border-top:1px solid var(--color-line,#dadddd)}.demo-store-specs li{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--color-line,#dadddd)}.demo-store-specs li span{color:var(--color-ink-2,#4a5568);text-transform:capitalize}.demo-store-specs li strong{text-align:right}.demo-store-description{margin:0;color:var(--color-ink-2,#4a5568);white-space:pre-wrap;overflow-wrap:anywhere}
.demo-store-summary{align-self:start;padding:24px;border:1px solid var(--color-line,#dadddd);border-radius:var(--radius-md,16px);background:var(--color-mist,#f5f7fa)}.demo-store-price{margin:0 0 20px;font:500 32px/40px var(--font-mono,monospace);font-variant-numeric:tabular-nums}.demo-store-price span{font-size:14px;color:var(--color-ink-2,#4a5568)}.demo-store-meta{margin:0}.demo-store-meta div{padding:12px 0;border-top:1px solid var(--color-line,#dadddd)}.demo-store-meta dt{color:var(--color-ink-2,#4a5568);font-size:14px}.demo-store-meta dd{margin:3px 0 0;overflow-wrap:anywhere}.demo-store-meta code{font-size:13px}.demo-store-summary .demo-store-disclosure{margin-bottom:0;background:var(--color-paper,#fff)}.demo-store-not-found{display:block;max-width:720px;margin-inline:auto}.demo-store-not-found .button{margin-top:12px}
@media(max-width:760px){.demo-store-header{align-items:flex-start;flex-direction:column;gap:8px;padding-inline:16px}.demo-store-card{grid-template-columns:1fr;padding:24px 18px}.demo-store-summary{order:-1}.demo-store-header-note{font-size:13px}.demo-store-shell{padding-top:20px}}
`;
app.get('/api/health', asyncHandler(async (_req, res) => {
  try { await db.query('SELECT 1'); return res.json({ status: 'ok', database: 'ok' }); }
  catch { return res.status(503).json({ status: 'degraded', database: 'unavailable' }); }
}));
app.get('/api/status', asyncHandler(async (_req, res) => res.json(await getStatus())));
app.use('/v1', (req, res, next) => requireAuth(req, res, () => requireCsrf(req, res, next)));
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/status' || req.path.startsWith('/auth/')) return next();
  return requireAuth(req, res, () => requireCsrf(req, res, next));
});
app.use('/api/tests', testsRouter);
app.use('/api/discovery', discoveryRouter);
app.use('/api/v1', v1Router);
app.use('/api/v1', paymentsRouter);
app.use('/api/mandates', mandatesRouter);
app.use('/api/agent', agentRouter);
app.use('/api/catalogue', catalogueRouter);
app.use('/api', paymentsRouter);
app.use('/api/audit', auditRouter);
app.use('/api/companion', companionRouter);
app.use('/v1', v1Router);
app.use('/v1', paymentsRouter);
// Public v1 gateway aliases are mounted after the legacy /api routers so existing API paths keep their handlers.
app.use('/api', v1Router);
app.use('/', (req, res, next) => {
  if (['/config/public', '/catalogue'].includes(req.path)) return next();
  return requireAuth(req, res, () => requireCsrf(req, res, next));
});
app.use('/', v1Router);
app.use((_req, _res, next) => {
  const error = new Error('Not found');
  error.status = 404;
  error.code = 'NOT_FOUND';
  next(error);
});
const safePublicErrorCodes = new Set(['LLM_UNAVAILABLE']);
app.use((error, _req, res, _next) => {
  const paypalIssues = error?.name === 'PayPalError' && error.body && typeof error.body === 'object'
    ? [error.body.name, ...(Array.isArray(error.body.details) ? error.body.details.map((detail) => detail?.issue) : [])]
    : [];
  if (paypalIssues.includes('UNSUPPORTED_PAYEE_CURRENCY')) {
    const currency = typeof error.paypalCurrency === 'string' ? error.paypalCurrency : 'the requested currency';
    return res.status(409).json({ error: {
      code: 'PAYPAL_UNSUPPORTED_CURRENCY',
      message: `The PayPal Sandbox business account cannot accept ${currency}. Enable that currency in the seller account, or use a Sandbox business account that accepts it, then create a new order.`,
    } });
  }
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  const code = typeof error.code === 'string' ? error.code : (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');
  const message = status >= 500 && !safePublicErrorCodes.has(code)
    ? 'An unexpected error occurred'
    : (typeof error.message === 'string' ? error.message : 'The request could not be completed.');
  res.status(status).json({ error: { code, message } });
});

export { app };
export default app;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!config.DATABASE_URL) throw new Error('DATABASE_URL is required to start MandateGuard; PostgreSQL is the only runtime database.');
  if (config.NODE_ENV === 'production' || process.env.MIGRATE_ON_START === 'false') await pool.query('SELECT 1 FROM registry_runtime LIMIT 0');
  else await migrate(pool);
  const server = app.listen(config.PORT, config.HOST, () => console.log(`MandateGuard listening at http://${config.HOST}:${config.PORT}`));
  const shutdown = () => server.close(async () => { await db.close(); process.exit(0); });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
