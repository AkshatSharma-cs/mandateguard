export const origin = 'https://api-m.sandbox.paypal.com';

export function checkOrigin(env) {
  if ((env.PAYPAL_BASE_URL ?? origin) !== origin) throw new Error('MandateGuard requires PayPal Sandbox at the official API origin.');
  return origin;
}

export function ready(env) {
  if (env.PAYPAL_SANDBOX_ENABLED !== 'true' || checkOrigin(env) !== origin) return false;
  try {
    const app = new URL(env.APP_BASE_URL);
    return app.origin === env.APP_BASE_URL && (app.protocol === 'https:' ||
      (app.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(app.hostname)))
      && [env.PAYPAL_CLIENT_ID, env.PAYPAL_CLIENT_SECRET, env.PAYPAL_WEBHOOK_ID].every(v => typeof v === 'string' && /^\S+$/.test(v))
      && /^\S+@[^\s@]+\.\S+$/.test(env.PAYPAL_BUSINESS_EMAIL)
      && typeof env.APPROVAL_HMAC_SECRET === 'string' && env.APPROVAL_HMAC_SECRET.trim().length >= 32;
  } catch { return false; }
}

export function buyerLink(order) {
  const link = order.links?.find(l => ['payer-action','approve'].includes(l.rel));
  if (!link) return null;
  const url = new URL(link.href);
  if (url.origin !== 'https://www.sandbox.paypal.com' || url.username || url.password ||
      url.pathname !== '/checkoutnow' || url.searchParams.getAll('token').length !== 1 ||
      url.searchParams.get('token') !== order.id) throw new Error('Invalid Sandbox buyer link');
  return url.href;
}
