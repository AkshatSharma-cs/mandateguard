// Fixture-only retailer filter checks. Run against Vite on port 4191.
async page => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const base = 'http://127.0.0.1:4191';
  const requests = [];
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/auth/me') return route.fulfill({ json: { user: { email: 'fixture@example.com' } } });
    if (url.pathname !== '/api/discovery/search') return route.continue();
    const { query, retailers = [] } = request.postDataJSON();
    requests.push(retailers);
    const available = ['amazon.com', 'walmart.com', 'target.com'];
    const offers = ['amazon.com', 'walmart.com'].filter(domain => !retailers.length || retailers.includes(domain))
      .map((domain, index) => ({
        title: domain === 'amazon.com' ? 'Wireless Mouse A' : 'Wireless Mouse B', category: 'mouse',
        product_id: domain, offer_id: domain, variant_id: 'black', outcome: 'MATCH',
        retailer: { domain }, seller: { name: 'Fixture Seller ' + index, verified: false },
        price_cents: 1499, currency: 'USD', availability: 'in_stock',
        image_url: base + '/app/demo-products/mouse.svg',
        product_url: domain === 'amazon.com' ? 'https://www.buy.trychannel3.com/fixture' : 'https://www.walmart.com/item/fixture',
        specifications: { connectivity: 'Bluetooth' }, options: [], reasons: [], shipping_estimates: [],
        evidence_limitations: ['SELLER_NOT_VERIFIED'],
      }));
    return route.fulfill({ json: {
      context: { query, market: { country: 'US', currency: 'USD' } }, matches: offers, needs_evidence: [],
      retailers: { available, selected: retailers }, warnings: offers.length ? [] : [
        { code: 'NO_SELECTED_RETAILER_OFFERS', message: 'No offers match this search at the selected retailers.' },
      ],
    } });
  });
  const check = (value, message) => { if (!value) throw Error(message); };
  const capture = async name => {
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Page overflows viewport');
    await page.screenshot({ path: 'D:/Projects_/mandateguard-release/artifacts/screenshots/batch-3b/fixture-' + name + '.png', fullPage: true });
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base + '/app/');
  const field = page.getByRole('textbox', { name: 'Search products' });
  await field.fill('Wireless mouse');
  check(requests.length === 0, 'No requests on load or typing');
  await field.press('Enter');
  await page.getByRole('heading', { name: '2 matching products' }).waitFor();
  await page.getByText('Retailers (unrestricted)', { exact: true }).click();
  await page.getByLabel('amazon.com', { exact: true }).check();
  await page.getByLabel('walmart.com', { exact: true }).check();
  check(requests.length === 1, 'Toggling filters is local');
  await capture('desktop');
  await page.getByRole('button', { name: 'Apply retailers' }).click();
  await page.getByText('Retailers (2 selected)', { exact: true }).waitFor();
  check(requests.at(-1).join(',') === 'amazon.com,walmart.com', 'Both retailers are submitted together');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText('Retailers (2 selected)', { exact: true }).click();
  await capture('mobile');
  await page.getByLabel('amazon.com', { exact: true }).uncheck();
  await page.getByLabel('walmart.com', { exact: true }).uncheck();
  await page.getByLabel('target.com', { exact: true }).check();
  await page.getByRole('button', { name: 'Apply retailers' }).click();
  await page.getByText('No offers match this search at the selected retailers.').waitFor();
  check(requests.length === 3 && requests.at(-1)[0] === 'target.com', 'Empty selection never broadens');
  await page.getByText('Retailers (1 selected)', { exact: true }).click();
  await capture('mobile-empty');
  await page.getByRole('button', { name: 'Clear retailers' }).click();
  await page.getByRole('heading', { name: '2 matching products' }).waitFor();
  await page.getByRole('checkbox', { name: /Compare/ }).first().check();
  await page.getByRole('checkbox', { name: /Compare/ }).last().check();
  await page.getByRole('button', { name: 'Compare products' }).click();
  await page.getByRole('heading', { name: 'Product comparison' }).waitFor();
  check(requests.length === 4, 'Comparison does not call discovery');
  await capture('mobile-comparison');
  return 'Desktop and mobile retailer selection, empty results, clearing and local comparison passed';
}
