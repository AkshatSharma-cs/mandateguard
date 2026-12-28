import { getDomain } from 'tldts';

export const defaultRetailers = 'amazon.com,walmart.com,bestbuy.com,target.com,newegg.com,logitech.com,dell.com,hp.com,samsung.com,apple.com';

export function parseRetailers(value) {
  const domains = [...new Set(value.split(',').map(domain => domain.trim().toLowerCase()).filter(Boolean))];
  if (!domains.length || domains.length > 30 || domains.some(domain =>
    !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) || getDomain(domain) !== domain)) {
    throw new Error('CHANNEL3_DISCOVERY_RETAILERS must contain 1–30 retailer domains.');
  }
  return domains;
}

export const matchesRetailer = (host, retailer) => typeof host === 'string'
  && (host === retailer || host.endsWith('.' + retailer));
