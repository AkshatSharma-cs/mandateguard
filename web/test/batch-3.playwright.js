// Batch 3 supersedes the Batch 2 demo-first landing assertions. All responses are fixtures.
// Run with Playwright MCP browser_run_code_unsafe in an isolated profile.
// Serve the built web app on 127.0.0.1:4179 with Vite preview.
async (page) => {
    const screenshots = undefined;
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const capture = async name => { await page.screenshot({ path: "D:/Projects_/mandateguard-release/artifacts/screenshots/batch-3/fixture-" + name + ".png", fullPage: true }); };
    const base = 'http://127.0.0.1:4179/app/';
    const checks = [];
    const expect = (ok, label) => { if (!ok)
        throw Error(label); checks.push(label); };
    page.setDefaultTimeout(4500);
    const link = 'https://example.org/products/mouse?variant=55&attribution=source%2B1';
    const requests = [];
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().addCookies([{ name: 'mg_csrf', value: 'fixture%2Btoken', url: base }]);
    const handleApi = async (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const send = (json, status = 200) => route.fulfill({ status, json });
        if (!path.startsWith('/api/'))
            return route.continue();
        if (path === '/api/status')
            return send({ discovery: { shopify_enabled: true, demo_listings: false, provider: 'shopify' } });
        if (path != '/api/discovery/search')
            return send({ '/api/auth/me': { user: { email: 'alex@example.org' } }, '/api/audit': { events: [], chain_ok: true }, '/api/v1/profiles': { profiles: [] }, '/api/catalogue': { products: [] } }[path] || {});
        const { query } = req.postDataJSON();
        requests.push([query, req.method(), req.headers()['x-csrf-token']]);
        if (query === 'offline')
            return route.abort();
        if (query === 'slow')
            await new Promise(resolve => setTimeout(resolve, 1000));
        if (query === 'expired')
            return send({ error: {} }, 401);
        if (query === 'quota')
            return send({ error: {} }, 429);
        if (query === 'disabled')
            return send({ provider: { status: 'disabled' } }, 503);
        if (query === 'down')
            return send({ provider: { status: 'unavailable' } }, 503);
        if (query === 'bad')
            return send({ error: { message: 'Choose one product category for this search.' } }, 400);
        const items = ['Logitech M185 Wireless Mouse', 'Logitech M220 Silent Wireless Mouse with a Quiet Click and Compact Design', 'Logitech Pebble Mouse 2', 'Compact travel mouse'].map((title, i) => ({
            title, offer_id: String(i), variant_id: String(i), product_id: String(i), price_cents: [1299, 1749, 1995, 1499][i], currency: 'USD',
            seller: { name: ['Office Supply', 'Tech Corner', 'Desk Store', null][i] }, retailer: { domain: 'example.org' }, rating: i === 3 ? null : { value: [4.5, 4.7, 4.6][i], scale_max: 5, count: [142, 81, 36][i] },
            specifications: i === 3 ? null : { Color: ['Graphite', 'Blue', 'Rose'][i], connection: '2.4 GHz receiver' }, availability: i === 3 ? 'unknown' : 'in_stock', product_url: link,
            image_url: (screenshots?.photos[i] ?? (i === 3 ? 'https://example.org/missing-product.jpg' : null)),
            evidence_limitations: ['SELLER_NOT_VERIFIED'],
            shipping_estimates: i === 3 ? [] : [{ title: null, price_cents: [399, 0, 299][i], free_over_cents: null, earliest: null, latest: null }],
            reasons: i === 3 ? [{ code: 'STOCK_UNKNOWN', message: 'The provider did not confirm stock for this variant.' }] : [], outcome: i === 3 ? 'NEEDS_EVIDENCE' : 'MATCH'
        }));
        items[0].ranking = { summary: 'Best match among these results', reasons: ['Lowest item price $12.99.'], tradeoffs: ['Estimated shipping adds $3.99.'] };
        return send({ recommended_offer_id: query === 'empty' ? null : '0', ranking_mode: 'best_match', context: { query, market: { country: 'US', currency: 'USD' }, category: 'mouse', attributes: { connectivity: ['wireless'], keyboard_type: null }, exclude: [], item_price: { comparator: 'LT', max_cents: 2000 } }, provider: { status: 'available' }, warnings: query === 'partial' ? [{code:'PROVIDER_PARTIAL_FAILURE',message:'Channel3 is unavailable; Shopify results are shown.'}] : [{ code: 'BOUNDED_PROVIDER_SAMPLE' }], matches: query === 'empty' ? [] : items.slice(0, 3), needs_evidence: query === 'empty' ? [] : items.slice(3) });
    };
    await page.route('**/api/**', handleApi);
    const missingPhoto = route => route.abort();
    await page.route('https://example.org/missing-product.jpg', missingPhoto);
    const field = page.getByRole('textbox', { name: 'Search products' });
    const submit = async (term) => { await field.fill(term); await field.press('Enter'); };
    await page.goto(base);
    await field.waitFor();
    for (const [width,height] of [[1440,900],[1280,720],[390,844]]) {
      await page.setViewportSize({width,height}); await capture(`landing-${width}x${height}`);
    }
    await field.fill('keyboard');
    expect(!requests.length, 'no autosearch');
    for (const name of ['Mechanical keyboard under $50', 'USB-C headphones under $30', 'Wireless mouse under $20']) {
        await page.getByRole('button', { name }).press('Enter');
        await page.locator('article').first().waitFor();
        expect(requests.at(-1)[0] === name, name);
        await page.getByLabel('Clear search').click();
    }
    await submit('slow');
    await page.getByText('Searching products…').waitFor();
    await submit('second');
    await page.locator('article').first().waitFor();
    await page.waitForTimeout(1100); // Beyond the delayed fixture response.
    const count = page.getByRole('heading', { name: '3 matching products' });
    expect((await field.inputValue()) === 'second' && await count.isVisible() &&
        !(await page.getByText('For “slow”').count()), 'latest wins');
    const a = page.locator('article a').first();
    expect(await a.getAttribute('href') === link && await a.getAttribute('target') === '_blank' && await a.getAttribute('rel') === 'noopener noreferrer', 'exact safe link');
    const unresolved = page.locator('article').last();
    await unresolved.getByText('Image unavailable').waitFor();
    expect(await page.getByText('Image unavailable').count() === (screenshots ? 1 : 4) &&
        await unresolved.getByText('Stock availability couldn’t be confirmed.').count() === 1, 'missing fields and failed image');
    expect(await page.getByText('Est. shipping $3.99', { exact: true }).isVisible() &&
        await page.getByText('Estimated free shipping', { exact: true }).isVisible() &&
        await unresolved.getByText('Shipping estimate unavailable').isVisible(), 'shipping labels');
    await capture('results-mobile');
    const titleButton = page.locator('h3').getByRole('button', { name: /Logitech M220 Silent/ });
    expect(await titleButton.isVisible(), 'long title');
    const beforeDetails = requests.length;
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const pick = page.locator('article').first().locator('.shop-pick');
        expect(await page.locator('.shop-pick').count() === 1 && await pick.isVisible(), 'single first recommendation ' + width);
        await pick.locator('summary').press('Enter');
        expect(await pick.getByText('Estimated shipping adds $3.99.').isVisible() &&
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'tradeoffs fit ' + width);
        await pick.locator('summary').press('Enter');
    }
    await titleButton.press('Enter');
    const dialog = page.getByRole('dialog');
    await capture('details-mobile');
    const close = dialog.getByRole('button', { name: 'Close product details' });
    await close.waitFor();
    expect(await close.evaluate(el => document.activeElement === el), 'initial dialog focus');
    expect(await dialog.getByRole('heading', { name: /Quiet Click and Compact Design/ }).isVisible() &&
        await dialog.getByText('Variant details').isVisible() && await dialog.getByText('Specifications').isVisible() &&
        await dialog.getByText('4.7/5 · 81 reviews', { exact: false }).isVisible() &&
        await dialog.getByRole('link').getAttribute('href') === link, 'complete product detail');
    expect(await dialog.evaluate(el => el.clientWidth === document.documentElement.clientWidth &&
        el.querySelector('.shop-detail-body').scrollHeight > el.querySelector('.shop-detail-body').clientHeight), 'mobile detail scroll');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.closest('h3') !== null);
    expect(await titleButton.evaluate(el => document.activeElement === el) &&
        await field.inputValue() === 'second' && requests.length === beforeDetails, 'Escape restores focus and search state');
    const photoButton = unresolved.getByRole('button', { name: 'View details for Compact travel mouse' });
    await photoButton.click();
    await dialog.getByText('Image unavailable').waitFor();
    expect(await dialog.getByText('Image unavailable').isVisible() &&
        await dialog.getByText('No estimate available', { exact: true }).isVisible() &&
        !(await dialog.getByText('Variant details').count()), 'image control and missing detail fields');
    await close.click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'View details for Compact travel mouse');
    if (screenshots) {
        const capture = async name => {
            await page.mouse.move(0, 0);
            await page.evaluate(() => document.fonts.ready.then(() => true));
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no overflow on ' + name);
            await page.screenshot({ path: screenshots.folder + '/' + name + '.png' });
        };
        for (const [width, height, label] of [[1440, 900, 'desktop'], [390, 844, 'mobile']]) {
            await page.setViewportSize({ width, height });
            await page.getByLabel('Clear search').click();
            await page.evaluate(() => document.activeElement?.blur());
            if (label === 'desktop') await capture('desktop-search');
            await page.getByRole('button', { name: 'Wireless mouse under $20' }).click();
            await count.waitFor();
            await page.waitForFunction(() => [...document.querySelectorAll('.shop-item img')].filter(img => img.naturalWidth > 0).length === 3);
            await capture(label + '-results');
            await page.locator('h3').getByRole('button', { name: 'Logitech M185 Wireless Mouse', exact: true }).click();
            await dialog.waitFor();
            await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth > 0);
            await capture(label + '-detail');
            await close.click();
        }
    }
    await page.setViewportSize({width:1440,height:900}); await page.goto(base); await submit('mouse'); await page.locator('article').first().waitFor(); await capture('results-desktop');
    const boxes=page.getByRole('checkbox',{name:/Compare/}); await boxes.nth(0).check(); await boxes.nth(1).check(); await page.getByRole('button',{name:'Compare products'}).click(); await capture('comparison-desktop'); await page.setViewportSize({width:390,height:844}); await capture('comparison-mobile');
    await page.goto(base); await submit('partial'); await page.locator('article').first().waitFor(); await capture('partial-provider-failure');
    await page.getByRole('button',{name:'Create mandate',exact:true}).first().click(); await page.getByRole('heading',{name:'New mandate',exact:true}).waitFor(); await capture('prefilled-mandate');
    await page.getByRole('link',{name:'Shop',exact:true}).click();
    for (const [term, label] of [['empty', 'No matches found'], ['bad', 'Choose one'], ['quota', 'limiting searches'], ['down', 'temporarily unavailable'], ['offline', 'Couldn’t connect'], ['disabled', 'disabled'], ['expired', 'session may have expired']]) {
        await submit(term);
        await page.getByText(label, { exact: false }).waitFor();
        expect(await page.locator('article').count() === 0, term); await capture('error-' + term);
    }
    expect(requests.every(r => r[1] === 'POST' && r[2] === 'fixture+token'), 'csrf');
    for (const [name, title] of [['Mandates', 'Mandates'], ['Activity', 'Activity'], ['Settings', 'Preferences'], ['Shop', 'What are you looking for?']]) {
        await page.getByRole('link', { name, exact: true }).click();
        await page.getByRole('heading', { name: title, exact: true }).first().waitFor();
        checks.push(name);
    }
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByText('New to MandateGuard?', { exact: false }).click();
    await page.getByRole('heading', { name: 'Create your account' }).waitFor();
    await page.unroute('**/api/**', handleApi);
    await page.unroute('https://example.org/missing-product.jpg', missingPhoto);
    await page.context().clearCookies({ name: 'mg_csrf', domain: '127.0.0.1' });
    return checks;
}
