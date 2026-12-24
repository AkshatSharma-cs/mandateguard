// server/src/index.js
import express from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import mandatesRouter, { asyncHandler } from './routes/mandates.js';
import agentRouter, { catalogueRouter } from './routes/agent.js';
import paymentsRouter from './routes/payments.js';
import auditRouter from './routes/audit.js';
import companionRouter from './routes/companion.js';
import v1Router from './routes/v1.js';
import { getStatus } from './status.js';
import testsRouter from './routes/tests.js';
import { getProduct } from './catalogue/index.js';
import { createAuthService, createSessionMiddleware, requireAuth, requireCsrf, sessionCookies, clearSessionCookies, AuthError } from './auth.js';
import { db } from './db.js';
import { merchantSlug } from './catalogue/productUrl.js';

export { asyncHandler };

const app = express();
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

app.use(express.json({ limit: '100kb' }));
app.use((req, _res, next) => {
  req.cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((item) => item.trim()).filter(Boolean)
    .map((item) => { const index = item.indexOf('='); let value = item.slice(index + 1); try { value = decodeURIComponent(value); } catch { value = ''; } return [item.slice(0, index), value]; }));
  next();
});
const auth = createAuthService({ database: db });
app.use(createSessionMiddleware(auth));
const authLimiter = (req, res, next) => {
  const key = `auth:${req.ip}:${req.path}`;
  const result = db.prepare(`INSERT INTO rate_limit_buckets(bucket_key,window_start,count,expires_at) VALUES (?, ?, 1, ?)
    ON CONFLICT(bucket_key) DO UPDATE SET count=CASE WHEN excluded.window_start >= rate_limit_buckets.window_start + 900000 THEN 1 ELSE count + 1 END,
    window_start=CASE WHEN excluded.window_start >= rate_limit_buckets.window_start + 900000 THEN excluded.window_start ELSE rate_limit_buckets.window_start END,
    expires_at=excluded.expires_at RETURNING count`).get(key, Date.now(), Date.now() + 900000);
  if (result.count > 10) return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } });
  next();
};
app.post('/api/auth/register', authLimiter, asyncHandler(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254), password: z.string().min(12).max(256) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: { code: 'INVALID_REGISTRATION', message: 'Enter a valid email and a password with at least 12 characters.' } });
  try { const session = await auth.register({ email: parsed.data.email.toLowerCase(), password: parsed.data.password });
    res.setHeader('Set-Cookie', sessionCookies(session)); return res.status(201).json({ user: session.user });
  } catch (error) { if (error instanceof AuthError) return res.status(error.status).json({ error: { code: error.code, message: error.message } }); throw error; }
}));
app.post('/api/auth/login', authLimiter, asyncHandler(async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(256) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' } });
  try { const session = await auth.login({ email: parsed.data.email, password: parsed.data.password });
    res.setHeader('Set-Cookie', sessionCookies(session)); return res.json({ user: session.user });
  } catch (error) { if (error instanceof AuthError) return res.status(error.status).json({ error: { code: error.code, message: error.message } }); throw error; }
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
app.get('/api/auth/me', (req, res) => req.auth ? res.json({ user: { user_id: req.auth.user_id, email: req.auth.email, workspace_id: req.auth.workspace_id, role: req.auth.role } })
  : res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } }));
app.post('/api/auth/logout', requireAuth, requireCsrf, (req, res) => { auth.revoke(req.sessionToken); res.setHeader('Set-Cookie', clearSessionCookies()); res.status(204).end(); });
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
  if (product && merchantSlug(product.merchant_id) !== req.params.merchant) return res.status(404).type('text/plain').send('Demo listing not found.');
  if (!product) return res.status(404).type('text/plain').send('Demo listing not found.');
  return renderDemoProduct(res, product);
});
app.get('/demo-store/:id.html', (req, res) => {
  const product = getProduct(req.params.id);
  if (!product) return res.status(404).type('text/plain').send('Demo listing not found.');
  return renderDemoProduct(res, product);
});
function renderDemoProduct(res, product) {
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(product.title)} — Demo Store</title></head>
<body><main><p>MandateGuard demo store</p><h1>${escapeHtml(product.title)}</h1><p>${escapeHtml(product.description)}</p><p>Price: $${(product.price_cents / 100).toFixed(2)} ${escapeHtml(product.currency)}</p><p>This sample listing is for demonstrating MandateGuard with PayPal Sandbox. It is not a live retailer listing.</p><p><a href="/app/#/console">Return to MandateGuard</a></p></main></body></html>`);
}
app.get('/api/health', asyncHandler(async (_req, res) => {
  const result = db.pragma('quick_check');
  const healthy = result.length === 1 && result[0].quick_check === 'ok';
  return res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', database: healthy ? 'ok' : 'unavailable' });
}));
app.get('/api/status', asyncHandler(async (_req, res) => res.json(await getStatus())));
app.use('/v1', (req, res, next) => requireAuth(req, res, () => requireCsrf(req, res, next)));
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/status' || req.path.startsWith('/auth/')) return next();
  return requireAuth(req, res, () => requireCsrf(req, res, next));
});
app.use('/api/tests', testsRouter);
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
  app.listen(config.PORT, config.HOST, () => console.log(`MandateGuard listening at http://${config.HOST}:${config.PORT}`));
}
