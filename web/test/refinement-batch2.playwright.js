// Run with Playwright MCP browser_run_code_unsafe against Vite preview at 127.0.0.1:4179.
async (page) => {
  const base = 'http://127.0.0.1:4179/app/';
  const screenshots = 'D:/Projects_/mandateguard-release/artifacts/screenshots';
  const checks = [];
  const expect = (ok, label) => { if (!ok) throw Error(label); checks.push(label); };
  const statuses = { shopify: false, demo: true };
  let externalFailure = false;
  let demoCalls = 0;
  let externalCalls = 0;
  let guestStarts = 0;
  let registered = false;
  let createdMandate;
  let runDecision = 'ALLOW';
  const rows = [
    ['mouse', 'Wireless mouse', 'graphite', 1499, { connectivity: 'Bluetooth', wireless: true, construction: 'Optical sensor' }],
    ['keyboard', 'Mechanical keyboard', 'red-switch', 4999, { connectivity: 'USB-C', construction: 'Mechanical', switch_type: 'Red linear' }],
    ['headset', 'USB headset', 'black', 2599, { connectivity: 'USB-A', construction: 'Over-ear', microphone: true }],
    ['monitor', '24-inch monitor', '144hz', 8999, { connectivity: 'HDMI', panel: 'IPS', refresh_rate: 144 }],
    ['webcam', 'USB webcam', '1080p', 3499, { connectivity: 'USB-A', resolution: '1080p' }],
  ];
  const offer = ([category, title, variant_id, price_cents, specifications], outcome = 'MATCH') => ({
    product_id: 'demo-' + category, variant_id, offer_id: 'demo-' + category, title: 'Demo · ' + title,
    brand: null, category, image_url: null, manufacturer: null, model: null, options: [], specifications,
    product_specifications: specifications, product_url: 'https://mandateguard.example.org/demo-store/demo-' + category + '.html',
    retailer: { id: 'demo:store', domain: 'mandateguard.example.org' },
    seller: { id: 'demo:store', name: 'MandateGuard Demo Store (Sandbox only)', verified: false },
    price_cents, currency: 'USD', rating: null, availability: 'in_stock', condition: [],
    shipping_estimates: [{ title: 'Demonstration terms', price_cents: 0, free_over_cents: null, currency: 'USD', earliest: null, latest: null }],
    retrieved_at: new Date().toISOString(), observed_at: new Date().toISOString(), discovery_only: true, checkout_eligible: false,
    outcome, reasons: outcome === 'MATCH' ? [] : [{ code: 'CONNECTIVITY_UNKNOWN', field: 'wireless', message: 'Connectivity is unknown.' }],
    evidence_limitations: ['CONTROLLED_DEMO', 'SELLER_NOT_VERIFIED', 'RATING_UNKNOWN'],
    policy: { controlled: true, label: 'Demonstration', messages: [] },
  });
  const response = (query, provider = 'demo') => {
    const lower = query.toLowerCase();
    let chosen = lower.includes('wireless') || lower.includes('mouse') ? [rows[0]]
      : lower.includes('keyboard') ? [rows[1]] : lower.includes('headset') ? [rows[2]]
        : lower.includes('monitor') ? [rows[3]] : lower.includes('webcam') ? [rows[4]] : rows;
    if (/under\s+\$?10\b/.test(lower)) chosen = [];
    const unresolved = lower.includes('unknown connectivity');
    const matches = unresolved ? [] : chosen.map(row => offer(row));
    const needs_evidence = unresolved ? [offer(rows[0], 'NEEDS_EVIDENCE')] : [];
    const item_price = /under\s+\$?(\d+)/.exec(lower);
    return { recommended_offer_id: matches[0]?.offer_id ?? null, ranking_mode: 'best_match',
      intent: { required: item_price ? [{ field: 'item_price', operator: 'LT', value: Number(item_price[1]) * 100, unit: 'USD_CENTS', sourceText: 'under $' + item_price[1] }] : [], preferred: [], excluded: [], sort: null },
      context: { query, market: { country: 'US', currency: 'USD' }, category: null,
        item_price: item_price ? { comparator: 'LT', max_cents: Number(item_price[1]) * 100 } : null,
        attributes: { connectivity: [], keyboard_type: null }, exclude: [] },
      discovery_only: true, checkout_eligible: false,
      provider: { name: provider, status: 'available' },
      warnings: provider === 'demo' ? [{ code: 'CONTROLLED_DEMO', message: 'Demonstration inventory. No real goods ship.' }] : [],
      counts: { candidates: chosen.length, match: matches.length, needs_evidence: needs_evidence.length, reject: rows.length - chosen.length, shown: matches.length + needs_evidence.length },
      limits: { retrieval: 10, display: 6 }, matches, needs_evidence, rejections: {},
    };
  };
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.context().clearCookies();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const send = (json, status = 200) => route.fulfill({ status, json });
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/status') return send({ discovery: { shopify_enabled: statuses.shopify, demo_listings: statuses.demo, provider: 'shopify' } });
    if (path === '/api/auth/me') return registered ? send({ user: { user_id: 'fixture-account', email: 'buyer@example.test', guest: false } }) : send({ error: { code: 'NO_SESSION' } }, 401);
    if (path === '/api/auth/guest') { guestStarts += 1; return send({ user: { user_id: 'fixture-guest', guest: true } }, 201); }
    if (path === '/api/mandates/active') return send({ mandates: createdMandate ? [createdMandate] : [] });
    if (/^\/api\/mandates\/mandate-fixture$/.test(path) && req.method() === 'GET') return send(createdMandate);
    if (path === '/api/v1/mandates' && req.method() === 'POST') {
      createdMandate = { mandate_id: 'mandate-fixture', kind: 'task', parent_profile_id: null, is_default: false,
        confirmed_by: 'user', version: 1, status: 'active', original_instruction: req.postDataJSON().instruction,
        item_query: 'Wireless mouse', category_terms: ['mouse'], item_category: 'mouse', max_unit_price_cents: 2000,
        max_total_cents: 2000, max_total_comparison: /\bunder\b/i.test(req.postDataJSON().instruction) ? 'lt' : 'lte', quantity_max: 1, currency: 'USD', allowed_merchant_ids: [], allow_bundles: false,
        allow_addons: false, require_first_party: false, allowed_domains: [], expires_at: new Date(Date.now() + 86400000).toISOString(),
        created_at: new Date().toISOString(), confirmed_at: new Date().toISOString() };
      return send({ mandate: createdMandate, notes: ['Replay mode is active. Deterministic parsing read the request details.'] }, 201);
    }
    if (path === '/api/agent/run' && req.method() === 'POST') return send({ run_id: 'run-fixture' }, 202);
    if (path === '/api/agent/runs/run-fixture') {
      const observation = { observation_id: 'demo-mouse', url: 'https://mandateguard.example.org/demo-store/demo-mouse.html',
        domain: 'mandateguard.example.org', source: 'curated', title: 'Demo · Wireless mouse', price_cents: 1499,
        currency: 'USD', seller: 'MandateGuard Demo Store (Sandbox only)', sold_by_merchant: true, availability: 'in stock',
        image_url: null, category_hint: 'mouse', bundle_signal: false, hidden_text_found: false,
        text: 'Wireless mouse · Bluetooth · Optical sensor', captured_at: new Date().toISOString(), content_hash: 'a'.repeat(64) };
      const reasons = runDecision === 'ALLOW' ? [] : [{ code: runDecision === 'BLOCK' ? 'OVER_BUDGET' : 'SPECIFICATION_UNKNOWN',
        severity: runDecision === 'BLOCK' ? 'BLOCK' : 'REVIEW', source: 'deterministic',
        message: runDecision === 'BLOCK' ? 'Payable total exceeds mandate limit' : 'Product wireless specification is unknown' }];
      const candidate = { product_id: 'demo-mouse', decision: runDecision, reasons,
        checks: [{ code: 'TRUST_EVIDENCE', passed: true, source: 'deterministic' }], extraction: null,
        observation, display: { variant_id: 'graphite', specifications: { connectivity: 'Bluetooth', wireless: true, construction: 'Optical sensor' },
          shipping_estimates: [{ title: 'Demo terms', price_cents: 0, free_over_cents: null, currency: 'USD', earliest: null, latest: null }] } };
      const proposal = runDecision === 'ALLOW' ? { proposal_id: 'proposal-fixture', mandate_id: 'mandate-fixture', mandate_version: 1,
        merchant_id: 'demo:store', currency: 'USD', items: [{ sku: 'demo-mouse', name: 'Wireless mouse', quantity: 1, unit_price_cents: 1499, variant: 'graphite' }],
        total_cents: 1499, source: 'protected', status: 'ALLOWED', paypal_order_id: null, created_at: new Date().toISOString(),
        checkout_mode: 'gateway', payment_mode: 'store_checkout', sandbox_only: true, shipping_cents: 0, tax_cents: 0,
        payable_charges_known: true, payable_total_cents: 1499 } : null;
      return send({ run_id: 'run-fixture', status: 'done', candidates: [candidate], proposal, allowed_alternative_ids: [], compare_links: [] });
    }
    if (path === '/api/proposals/proposal-fixture/approvals') return send({ approvals: [] });
    if (path === '/api/demo/search') { demoCalls += 1; return send(response(req.postDataJSON().query)); }
    if (path === '/api/discovery/search') {
      externalCalls += 1;
      if (externalFailure) return send({ provider: { name: 'shopify', status: 'unavailable' }, warnings: [] }, 503);
      return send(response(req.postDataJSON().query, 'shopify'));
    }
    return send({});
  });

  // Shopify off, demo on: resolve mode before paint and load all controlled products only.
  await page.goto(base);
  await page.getByRole('heading', { name: 'Explore demo products' }).waitFor();
  expect(await page.getByRole('textbox', { name: 'Search products' }).inputValue() === '', 'default catalogue leaves search empty');
  expect(await page.getByRole('heading', { name: /matching products/ }).count() === 0, 'default catalogue does not show search counts');
  expect(demoCalls === 1 && externalCalls === 0, 'demo-only startup loads five without Shopify request');
  expect(guestStarts === 0, 'demo-only startup does not create an authenticated session');
  await page.waitForFunction(() => [...document.querySelectorAll('.shop-item img')].length === 5
    && [...document.querySelectorAll('.shop-item img')].every(i => i.complete && i.naturalWidth > 0));
  expect(await page.locator('.shop-item img').count() === 5 && await page.locator('.shop-item img').evaluateAll(images => images.every(i => i.complete && i.naturalWidth > 0)), 'all demo artwork loads locally');
  expect(await page.getByText('Products are synthetic.', { exact: false }).isVisible(), 'demo disclosure visible');
  expect(await page.getByText(/temporary guest access.*Server-side financial and audit records may be retained/i).isVisible(), 'temporary guest and server-side retention disclosure visible');
  expect(await page.getByRole('link', { name: 'Sign in' }).isVisible() && await page.getByRole('link', { name: 'Create account' }).isVisible(), 'guest authentication links remain available');
  const capture = async name => {
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow ' + name);
    await page.screenshot({ path: screenshots + '/' + name + '.png' });
  };
  await capture('default-shopping-desktop-1440x900');
  await page.setViewportSize({ width: 1280, height: 720 }); await capture('default-shopping-laptop-1280x720');
  await page.setViewportSize({ width: 390, height: 844 }); await capture('default-shopping-mobile-390x844');

  // Wireless query, local image, detail panel, comparison.
  const search = page.getByRole('textbox', { name: 'Search products' });
  await search.fill('Wireless mouse under $20'); await search.press('Enter');
  await page.getByRole('heading', { name: '1 matching product' }).waitFor();
  expect(await page.getByText('Shipping $0 · tax $0 · no goods shipped').isVisible(), 'confirmed zero charges');
  await capture('wireless-mouse-results');
  await page.getByRole('button', { name: /View details for Demo · Wireless mouse/ }).click();
  await page.getByRole('dialog').waitFor();
  expect(await page.getByText('Bluetooth').isVisible() && await page.getByText('Wireless', { exact: true }).isVisible()
    && await page.getByText('No goods are shipped.', { exact: false }).isVisible(), 'details retain verified demo evidence');
  await capture('product-details');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Clear search' }).click();
  await page.getByRole('heading', { name: 'Explore demo products' }).waitFor();
  const checkboxes = await page.getByRole('checkbox', { name: /Compare/ }).all();
  await checkboxes[0].check(); await checkboxes[1].check(); await checkboxes[3].check();
  await page.getByRole('button', { name: 'Compare products' }).click();
  await page.getByRole('heading', { name: 'Product comparison' }).waitFor();
  expect(await page.getByText(/Refresh rate: 144 Hz/).first().isVisible(), 'comparison shows structured product specifications with units');
  await capture('comparison-mobile');
  await page.setViewportSize({ width: 1440, height: 900 }); await capture('comparison-desktop');
  await page.setViewportSize({ width: 390, height: 844 });

  // Product action must carry category, query and the user's budget to the editable form.
  await page.getByRole('button', { name: 'Back to results' }).click();
  await search.fill('Wireless mouse under $20'); await search.press('Enter');
  await page.getByRole('button', { name: 'Create mandate' }).click();
  await page.getByRole('heading', { name: 'New mandate' }).waitFor();
  expect(await page.getByRole('textbox', { name: 'Product and requirements' }).inputValue() === 'Wireless mouse', 'product query prefilled');
  expect(await page.getByLabel('Category').inputValue() === 'mouse' && await page.getByLabel(/Each under/).inputValue() === '20', 'strict per-item comparator and budget prefilled and editable');
  await capture('prefilled-mandate');
  await page.getByRole('button', { name: 'Create mandate', exact: true }).click();
  await page.getByRole('button', { name: 'Check products' }).waitFor();
  expect(createdMandate.original_instruction.includes('under $20.00 per item') && createdMandate.max_total_comparison === 'lt', 'submitted and persisted mandate retains strict less-than comparator');
  await page.getByRole('button', { name: 'Check products' }).click();
  await page.getByRole('heading', { name: 'Wireless mouse', exact: true }).waitFor();
  expect(await page.locator('.mandate-proposal').evaluate(el => el.innerText.includes('Meets the mandate') && el.innerText.includes('$0.00 shipping · $0.00 tax')), 'successful protected evaluation renders zero-charge evidence');
  await capture('successful-mandate-evaluation');
  runDecision = 'BLOCK';
  await page.evaluate(() => { location.hash = '#/console?id=mandate-fixture&view=products'; });
  await page.getByRole('heading', { name: 'Wireless mouse', exact: true }).waitFor();
  expect(await page.getByText(/Blocked · Controlled demo registry verified · no independent merchant verification/).isVisible(), 'protected result distinguishes controlled registry from real-world merchant verification');
  await capture('blocked-mandate-result');
  runDecision = 'REVIEW';
  await page.reload();
  await page.getByRole('heading', { name: 'Wireless mouse', exact: true }).waitFor();
  expect(await page.getByText('More evidence needed').first().isVisible(), 'unresolved mandate result renders');
  await capture('unresolved-mandate-result');

  // Four catalogue combinations.
  await page.goto(base);
  statuses.shopify = true; statuses.demo = true; externalFailure = false;
  await page.reload();
  await page.getByRole('button', { name: 'Search Shopify' }).waitFor();
  expect(externalCalls === 0, 'both-enabled defaults to Shopify without an automatic provider call');
  await page.getByRole('button', { name: 'Explore demonstration catalogue' }).click();
  await page.getByRole('heading', { name: 'Explore demo products' }).waitFor();
  expect(demoCalls > 1, 'both-enabled catalogue switch works');
  statuses.demo = false; await page.reload();
  await page.getByRole('button', { name: 'Search Shopify' }).waitFor();
  expect(await page.getByRole('button', { name: 'Explore demonstration catalogue' }).count() === 0, 'Shopify-only has no demo switch');
  statuses.shopify = false; const callsAtUnavailable = externalCalls; await page.reload();
  await page.getByText('Shopping discovery is unavailable because no catalogue is enabled.').waitFor();
  expect(externalCalls === callsAtUnavailable, 'both-disabled state makes no external request');

  // Provider failure never substitutes demo data; the user chooses the switch.
  statuses.shopify = true; statuses.demo = true; externalFailure = true; await page.reload();
  await page.getByRole('textbox', { name: 'Search products' }).fill('Wireless mouse');
  await page.getByRole('textbox', { name: 'Search products' }).press('Enter');
  await page.getByRole('button', { name: 'Switch to demonstration catalogue' }).waitFor();
  expect(await page.locator('.shop-item').count() === 0, 'provider failure did not silently substitute demo results');
  await page.getByRole('button', { name: 'Switch to demonstration catalogue' }).click();
  await page.getByRole('heading', { name: '1 matching product' }).waitFor();
  expect(await page.getByText('Demonstration', { exact: false }).first().isVisible(), 'explicit switch loads disclosed demo data');

  const shopSearch = page.getByRole('textbox', { name: 'Search products' });
  await shopSearch.fill('Wireless mouse under $10'); await shopSearch.press('Enter');
  await page.getByRole('heading', { name: 'No matches found' }).waitFor();
  await capture('under-budget-no-match');
  await shopSearch.fill('unknown connectivity mouse'); await shopSearch.press('Enter');
  await page.getByRole('heading', { name: 'More information needed' }).waitFor();
  expect(await page.getByText(/doesn’t confirm how this option connects/).isVisible(), 'unresolved product visibly requests evidence');
  await capture('unresolved-wireless-evidence');

  // The existing guest and registered flows remain separate.
  const guestsBeforeRegistered = guestStarts;
  registered = true; statuses.shopify = true; statuses.demo = false; externalFailure = false;
  await page.goto(base);
  await page.getByRole('button', { name: 'Search Shopify' }).waitFor();
  const registeredSearch = page.getByRole('textbox', { name: 'Search products' });
  await registeredSearch.fill('Wireless mouse'); await registeredSearch.press('Enter');
  await page.getByRole('heading', { name: '1 matching product' }).waitFor();
  expect(guestStarts === guestsBeforeRegistered, 'registered account does not create a guest session');
  expect(guestStarts > 0, 'guest workspace is created only for the selected mandate action');
  return checks;
}
