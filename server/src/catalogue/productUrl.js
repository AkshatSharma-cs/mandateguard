import config from '../config.js';

export function merchantSlug(merchantId) {
  return String(merchantId ?? 'catalogue').toLowerCase().replace(/^m_/, '').replace(/[^a-z0-9-]/g, '') || 'catalogue';
}

export function demoProductUrl(product, baseUrl = config.APP_BASE_URL) {
  const base = String(baseUrl).replace(/\/+$/, '');
  return `${base}/demo-store/${encodeURIComponent(merchantSlug(product.merchant_id))}/${encodeURIComponent(product.product_id)}.html`;
}
