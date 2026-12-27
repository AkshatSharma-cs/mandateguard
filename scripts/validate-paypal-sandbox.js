import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { getAccessToken } from '../server/src/paypal/client.js';
import { origin } from '../server/src/paypal/sandbox.js';

try {
  const config = parse(readFileSync(new URL('../.env', import.meta.url)));
  const names = ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_BUSINESS_EMAIL', 'PAYPAL_WEBHOOK_ID'];
  for (const name of names) console.log(name, config[name]?.trim() ? 'present' : 'missing');
  if (config.PAYPAL_BASE_URL && config.PAYPAL_BASE_URL !== origin) throw Error('Unexpected Sandbox origin');
  process.env.PAYPAL_BASE_URL = origin;
  process.env.PAYPAL_CLIENT_ID = config.PAYPAL_CLIENT_ID ?? '';
  process.env.PAYPAL_CLIENT_SECRET = config.PAYPAL_CLIENT_SECRET ?? '';

  // This isolated process can reach only the OAuth endpoint, even if the adapter changes.
  const fetchToken = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (url !== origin + '/v1/oauth2/token' || options?.method !== 'POST' ||
        new Headers(options.headers).get('authorization') !== ('Basic ' + Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_CLIENT_SECRET).toString('base64')) ||
        options.redirect !== 'error' || options.body !== 'grant_type=client_credentials') {
      throw Error('Only Sandbox OAuth is authorized');
    }
    return fetchToken(url, options);
  };
  process.env.PAYPAL_SANDBOX_ENABLED = 'true';
  await getAccessToken();
  console.log('Sandbox OAuth succeeded.');
} catch (error) {
  const http = Number.isInteger(error?.status) ? ' (HTTP ' + error.status + ')' : '';
  const descriptions = {
    invalid_client: 'Client authentication failed',
    invalid_request: 'Invalid OAuth request',
    unsupported_grant_type: 'Grant type unsupported',
    unauthorized_client: 'Client unauthorized for this grant',
    invalid_grant: 'Invalid grant',
    server_error: 'Provider server error',
    temporarily_unavailable: 'Provider temporarily unavailable',
  };
  const code = error?.body?.error;
  const description = Object.hasOwn(descriptions, code) ? code + ' — ' + descriptions[code] : 'No recognized OAuth error';
  console.error('Sandbox OAuth failed' + http + '. ' + description + '.');
  process.exitCode = 1;
}
