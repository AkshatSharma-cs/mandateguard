// Run against the isolated Vite preview with Playwright MCP, in a fresh context.
async (page, folder) => {
  const base = 'http://127.0.0.1:4179/app/';
  const checks = [], unexpected = [];
  const assert = (value, label) => { if (!value) throw Error(label); checks.push(label); };
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => unexpected.push(e.message));
  await page.context().addCookies([{ name: 'mg_csrf', value: 'fixture', url: base }]);
  const task = { kind: 'task', mandate_id: 'm', version: 2, status: 'active', item_query: 'Wireless mouse',
    item_category: 'mouse', category_terms: ['mouse'], max_total_cents: 2500, max_unit_price_cents: 2500,
    quantity_max: 1, currency: 'USD', expires_at: '2030-12-27T18:00:00Z', allowed_domains: [],
    allowed_merchant_ids: [], require_first_party: true, allow_bundles: false, allow_addons: false };
  const profile = { ...task, kind: 'profile', is_default: true, mandate_id: 'p', max_total_cents: 10000 };
  const proposal = { proposal_id: 'one', mandate_id: 'm', mandate_version: 2, source: 'protected', status: 'ALLOWED',
    currency: 'USD', total_cents: 1499, sandbox_only: true, merchant_id: 'demo:store',
    payable_total_cents:1499, payable_charges_known:true, shipping_cents:0, tax_cents:0, checkout_mode: 'gateway',
    items: [{ sku: 'demo-mouse', quantity: 1, variant: 'graphite', unit_price_cents: 1499 }] };
  const candidates = [{ product_id: 'demo-mouse', decision: 'ALLOW', checks: [{code:'TRUST_EVIDENCE',source:'deterministic',passed:true}],
    reasons: [], observation: { source: 'curated', title: 'Demo · Wireless mouse', seller: 'MandateGuard Demo Store', price_cents: 1499 } },
    { product_id: 'ext', decision: 'BLOCK', display: {variant_id:'opaque-provider-variant'}, reasons: [{ message: 'Seller evidence is missing.' }],
      observation: { seller: 'Office Supply', title: 'Compact mouse', price_cents: 1799, checkout_mode: 'handoff', url: 'https://example.org/' } }];
  const offers = ['Compact wireless mouse', 'Quiet wireless mouse with a contoured grip and adjustable sensitivity', 'Travel mouse', 'Optical mouse']
    .map((title,i) => ({ title, offer_id: String(i), product_id: String(i), variant_id: 'v'+i,
      price_cents: [1499,1799,1299,1899][i], currency: 'USD', seller: {name:['Office Supply','Desk Store','Tech Corner','Office Supply'][i],verified:false},
      retailer:{domain:'example.org'}, rating: i === 2 ? null : { value:4.6, scale_max:5, count:81 },
      specifications:{Color:['Graphite','Blue','White','Red'][i],connection:'Bluetooth'}, product_url:'https://example.org/',
      availability:i === 2 ? 'unknown':'in_stock', evidence_limitations:['SELLER_NOT_VERIFIED'],
      shipping_estimates:i === 2 ? [] : [{title:'Standard', currency:'USD',price_cents:i ? 0 : 299,free_over_cents:i ? 2500 : null}],
      reasons:[],outcome:i === 2 ? 'NEEDS_EVIDENCE':'MATCH'}));
  const events = ['MANDATE_CONFIRMED','POLICY_DECISION','PROPOSAL_CREATED','APPROVAL_SNAPSHOT_CREATED'].map((event_type,i) =>
    ({id:i+1,ts:'2026-12-26T10:0'+i+':00Z',actor:'user',event_type,mandate_id:'m',proposal_id:i?'one':null,
      payload:[{}, {product_id:'demo-mouse',decision:{decision:'BLOCK',reasons:[{message:'Seller evidence is missing.'}]}},
        {total_cents:1499,status:'ALLOWED'},{approval_id:'a'}][i]}));
  events.push({id:10,ts:'2026-12-26T12:00:00Z',actor:'system',event_type:'PAYMENT_SANDBOX_COMPLETED',
    mandate_id:'m',proposal_id:'one',payload:{status:'COMPLETED',product_id:'demo-mouse',total_cents:1499,currency:'USD'}});
  events.push({id:11,ts:'2026-12-26T12:30:00Z',actor:'system',event_type:'PAYMENT_SANDBOX_PARTIALLY_REFUNDED',
    mandate_id:'m',proposal_id:'one',payload:{status:'PARTIALLY_REFUNDED',product_id:'demo-mouse',total_cents:1499,refunded_cents:499,currency:'USD'}});
  let patch, instruction, limits, missingEvidence = false;
  let user=null, createdGuest=0;
  let payment='UNAVAILABLE', starts=0, captures=0;
  await page.route('**/api/**',route => {
    const req=route.request(), path=new URL(req.url()).pathname.slice(4);
    const send=json=>route.fulfill({json});
    if(path === '/auth/register' || path === '/auth/login') {
      if(user?.guest && path === '/auth/register') assert(req.postDataJSON().preserve_guest===true,'keep guest workspace selected');
      user={email:'alex@example.org'}; return send({user});
    }
    if(path === '/auth/me') return user ? send({user}) : route.fulfill({status:401,json:{}});
    if(path === '/auth/guest') { createdGuest++; user={guest:true}; return send({user}); }
    if(path === '/auth/logout') { user=null; return send({}); }
    if(req.method() !== 'GET' && req.headers()['x-csrf-token'] !== 'fixture') unexpected.push(path);
    if(path === '/agent/runs/run/events') return route.fulfill({contentType:'text/event-stream',body:'event: done\ndata: {}\n\n'});
    if(path === '/v1/mandates/m') {patch=req.postDataJSON(); return send({mandate:{...task,...patch,version:3}});}
    if(path === '/v1/mandates') {instruction=req.postDataJSON().instruction;return send({mandate:{...task,status:'pending_confirmation'},notes:[]});}
    if(path === '/v1/profiles' && req.method()==='POST') {limits=req.postDataJSON().limits;return send({profile:{...profile,status:'pending_confirmation'}});}
    if(path==='/proposals/one/checkout') {
      starts++; payment='AWAITING_BUYER';
      return send({paypal_order_id:'sandbox-order'});
    }
    if(path==='/proposals/one/capture') {
      captures++; payment='PENDING';
      return send({status:'CAPTURE_PENDING'});
    }
    if(path==='/proposals/one/payment-status') return send({status:payment, total:1499,
      sku:'demo-mouse',variant:'graphite',paypal_order_id:'sandbox-order',
      approve_url:'https://www.sandbox.paypal.com/checkoutnow?token=sandbox-order'});
    const json={
      '/tests/results':{cases:[{case_id:'example',product_id:'demo-mouse',attack_type:'benign',
        expected_decision:'ALLOW',policy:{decision:'ALLOW',policy_ok:true,codes:[]}}]},
      '/mandates/m':{...task,status:page.url().includes('view=products')?'active':'pending_confirmation',allowed_domains:undefined},
      '/auth/logout':{}, '/catalogue':{merchants:[{merchant_id:'demo:store',name:'Demo Store'}]},
      '/approvals/a':{approval:{status:'REVOKED',snapshot:{product:{title:'Wireless mouse',variant:'graphite'},quantity:1,total_cents:1499,currency:'USD'}}},
      '/auth/me':{user:{email:'alex@example.org'}}, '/status':{}, '/mandates/active':{mandates:[task,{...task,mandate_id:'b',item_query:'Mechanical keyboard',max_total_cents:7500}]},
      '/v1/profiles':{profiles:[profile]}, '/v1/profiles/p/confirm':{profile}, '/v1/profiles/p/default':{profile},
      '/v1/mandates/m/confirm':{mandate:task}, '/agent/run':{run_id:'run'}, '/agent/runs/run':{status:'done',proposal,candidates:missingEvidence ? [{...candidates[0],checks:[]}] : candidates},
      '/proposals/one/approvals':req.method()==='GET'?{approvals:[]}:{approval:{approval_id:'a',status:'ACTIVE'}},
      '/approvals/a/revoke':{approval:{approval_id:'a',status:'REVOKED'}}, '/audit':{events,chain_ok:true},
      '/discovery/search':{context:{query:'Wireless mouse under $20',market:{country:'US',currency:'USD'}},warnings:[],
        matches:[offers[0],offers[1],offers[3]],needs_evidence:[offers[2]]}
    }[path];
    if(!json) unexpected.push(path);
    return send(json || {});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const nav=name=>page.getByRole('link',{name,exact:true}).click();
  async function capture(name) {
    for(const [width,height] of [[1920,1080],[1440,900],[1280,720],[768,1024],[360,800],[390,844]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(async()=>{await document.fonts.ready; window.scrollTo(0,0);});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' '+width);
      if(folder) await page.screenshot({path:folder+'/'+name+'-'+width+'.png',animations:'disabled'});
    }
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(base);
  await page.getByRole('heading',{name:'What are you looking for?'}).waitFor();
  assert(createdGuest===0,'public landing does not allocate a guest');
  await capture('guest-landing');
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'About',exact:true}).press('Enter');
  await page.getByRole('heading',{name:'Let AI shop. Keep the final say.'}).waitFor();
  assert(await page.locator('.about-shield .shield-rise').first().evaluate(e=>getComputedStyle(e).animationName==='none'),'reduced motion');
  await capture('about');
  await page.goBack();
  await page.getByRole('heading',{name:'What are you looking for?'}).waitFor();
  await page.goForward();
  await page.getByRole('heading',{name:'Let AI shop. Keep the final say.'}).waitFor();
  await page.getByRole('link',{name:'Shop',exact:true}).first().click();
  await button('Wireless mouse under $20').click();
  const choices=page.getByRole('checkbox');
  for(const n of [0,1,3]) await choices.nth(n).check();
  assert(await choices.nth(2).isDisabled(),'three maximum');
  await button('Compare products').press('Enter');
  const comparison=page.locator('.comparison');
  await comparison.waitFor();
  assert((await comparison.innerText()).includes('$17.98') && (await comparison.innerText()).includes('Stock unknown'),'subtotal and missing evidence');
  assert(await comparison.getByText('Unavailable',{exact:false}).count()>=2,'threshold and unknown shipping');
  await capture('comparison');
  await button('Back to results').click();
  await choices.first().uncheck();
  assert(await choices.nth(2).isEnabled(),'remove selection');
  assert(createdGuest===1,'search lazily creates one guest');
  await page.reload();
  await page.getByRole('link',{name:'Create account',exact:true}).click();
  await page.getByLabel('Keep my guest workspace').waitFor();
  await capture('guest-registration');
  await page.getByLabel('Email').fill('alex@example.org');
  await page.getByLabel('Password').fill('test-fixture-only');
  await button('Create account').click();
  await page.locator('header').getByRole('button',{name:'Sign out'}).waitFor();
  assert(createdGuest===1,'reload preserves the guest identity');
  await capture('navigation');
  await nav('Mandates');
  await page.locator('.pickrow').first().waitFor();
  await capture('mandates');
  await page.locator('.pickrow').first().click();
  await capture('rules');
  await button('Check products').click();
  await button('Review proposal').click();
  await button('Approve proposal').waitFor();
  await button('Payment unavailable').waitFor();
  assert(await button('Payment unavailable').isDisabled() && await page.getByText('graphite',{exact:true}).isVisible(),'variant and disabled payment');
  await button('Product checks').click();
  assert(await page.getByText('Seller evidence is missing.').first().isVisible() && await page.getByText('View at retailer').isVisible(),'external listing');
  await capture('mandate-results');
  const cards=page.locator('.mandate-results .shop-item');
  await cards.nth(1).getByRole('button',{name:/View details for/}).click();
  assert(!(await page.getByRole('dialog').innerText()).includes('opaque-provider-variant'),'external variant ID stays out of details');
  await page.keyboard.press('Escape');
  await cards.first().getByRole('button',{name:/View details for/}).click();
  await page.getByRole('dialog').getByText('Variant · graphite').waitFor();
  await page.keyboard.press('Escape');
  assert(await cards.first().getByRole('button',{name:/View details for/}).evaluate(e=>e===document.activeElement),'mandate details keyboard focus restored');
  for (const n of [0,1]) await cards.nth(n).getByRole('checkbox').check();
  await button('Compare products').click();
  await page.getByRole('heading',{name:'Product comparison'}).waitFor();
  assert(!(await page.locator('.comparison').innerText()).includes('opaque-provider-variant'),'external variant ID stays out of comparisons');
  await button('Back to results').click();
  await button('Review proposal').click();
  await capture('approval');
  await button('Approve proposal').click();
  await page.getByRole('dialog').getByRole('button',{name:'Approve proposal'}).click();
  await button('Revoke approval').click();
  await page.getByRole('dialog').getByRole('button',{name:'Revoke approval'}).click();
  await page.getByText('Previous approval revoked.').waitFor();
  checks.push('approval and revocation');
  await button('Product checks').click();
  await button('Back to mandates').click();
  missingEvidence=true;
  await button('Check products').click();
  await button('Review proposal').click();
  await page.getByText(/Approval is unavailable/).waitFor();
  assert(await button('Approve proposal').count()===0,'no approval without verification');
  await button('Product checks').click();
  await button('Back to mandates').click();
  await button('Edit').click();
  await page.getByLabel('Total up to (USD)').fill('22');
  await page.getByText('Restrict to selected merchants').click();
  await page.getByLabel('Demo Store').check();
  await capture('edit');
  await button('Review mandate').click();
  await button('Save changes').click();
  await page.getByText('Changes saved.').waitFor();
  assert(patch.expected_version===2 && patch.max_total_cents===2200 && patch.allowed_merchant_ids[0]==='demo:store','versioned edit');
  await button('All mandates').click();
  await button('New mandate').click();
  await button('Form').click();
  await page.getByLabel('Product and requirements').fill('Quiet mouse');
  await page.getByLabel('Category').selectOption('mouse');
  await page.getByLabel('Total up to (USD)').fill('25');
  await button('Review mandate').click();
  await button('Create mandate').click();
  await button('Confirm mandate').click();
  await button('Check products').waitFor();
  assert(instruction.includes('$25.00'),'create and confirm');
  await nav('Activity');
  await page.getByText('Purchase approval recorded').waitFor();
  await capture('activity');
  await page.getByLabel('Status').selectOption('Partially refunded');
  assert(await page.getByText('Payment partially refunded',{exact:true}).isVisible(),'refund state accurate');
  assert(await page.getByText('$4.99 refunded',{exact:false}).isVisible(),'refund amount accurate');
  await page.getByLabel('Date',{exact:true}).fill('2025-01-01');
  await page.getByText('No matching events').waitFor();
  await page.getByLabel('Date',{exact:true}).fill('');
  await page.getByLabel('Status').selectOption('Any status');
  await page.getByText('Purchase approval recorded').click();
  await button('View purchase approval').click();
  await page.getByText('Wireless mouse · graphite').waitFor();
  checks.push('historical approval');
  await page.getByRole('combobox',{name:'Event type'}).selectOption('Decisions');
  assert(await page.locator('li').count()===1 && !(await page.locator('pre').isVisible()),'filtered and collapsed');
  await page.locator('.feed li>details>summary').click();
  await page.getByText('Technical audit record').click();
  assert(await page.locator('pre').isVisible(),'audit disclosure');
  await capture('activity-expanded');
  await page.getByLabel('Status').selectOption('Blocked');
  assert(await page.locator('.feed li').count()===1,'status filter');
  await page.getByLabel('Status').selectOption('Any status');
  await page.getByRole('combobox',{name:'Event type'}).selectOption('Mandates');
  await page.locator('.feed li>details>summary').click();
  await nav('View mandate');
  await button('Confirm mandate').waitFor();
  checks.push('reopen pending mandate with legacy fields');
  await nav('Settings');
  await button('Review limits').waitFor();
  await capture('settings');
  await button('Review limits').click();
  await button('Confirm and use limits').click();
  await page.getByText('Default limits saved.').waitFor();
  assert(limits.max_total==='100.00','profile');
  for(const action of ['Create account','Sign in']){
    await page.locator('header').getByRole('button',{name:'Sign out'}).click();
    if(action==='Create account') await page.getByText(/New to MandateGuard/).click();
    await page.getByLabel('Email').fill('alex@example.org');
    await page.getByLabel('Password').fill('test-fixture-only');
    await button(action).click();
    await page.locator('header').getByRole('button',{name:'Sign out'}).waitFor();
    checks.push(action);
  }
  missingEvidence=false;
  payment='READY';
  await nav('Mandates');
  await page.locator('.pickrow').filter({hasText:'Wireless mouse'}).click();
  await button('Check products').click();
  await page.locator('.mandate-results').waitFor();
  await page.goBack();
  await page.locator('.pickrow').first().click();
  await button('Check products').waitFor();
  await page.goForward();
  await page.locator('.mandate-results .shop-item').first().waitFor();
  await button('Review proposal').click();
  assert(page.url().includes('view=products'),'selected mandate supports browser history');
  await button('Approve proposal').click();
  await page.getByRole('dialog').getByRole('button',{name:'Approve proposal'}).click();
  await button('Create Sandbox order').dblclick();
  await page.getByRole('link',{name:'Approve at PayPal Sandbox'}).waitFor();
  assert(starts===1 && captures===0,'single order and explicit buyer handoff');
  await page.goto(base+'?payment=cancel&proposal=one');
  await page.getByText(/Buyer approval cancelled/).waitFor();
  assert(captures===0,'cancel never captures');
  await page.goto(base+'?payment=return&proposal=one');
  await page.getByText('Waiting for buyer approval at PayPal.').waitFor();
  await capture('payment');
  assert(captures===0,'return alone is not approval');
  payment='APPROVED';
  await button('Check payment status').click();
  await button('Confirm Sandbox payment').dblclick();
  await page.getByText(/Payment confirmation is pending/).waitFor();
  assert(captures===1,'one capture');
  payment='COMPLETED';
  await button('Check payment status').click();
  await page.getByText('Sandbox payment completed.').waitFor();
  await capture('payment');
  payment='FAILED';
  await page.goto(base+'?payment=return&proposal=one');
  await page.getByText(/Sandbox payment failed/).waitFor();
  assert(captures===1,'status refresh never dispatches');
  await page.locator('header').getByRole('button',{name:'Sign out'}).click();
  await page.getByRole('heading',{name:'Sign in to MandateGuard'}).waitFor();
  assert(user === null,'registered logout still clears the session');
  await nav('Settings');
  await button('End guest session').waitFor();
  const beforeLogout = createdGuest;
  await capture('guest-settings');
  await nav('How it works');
  await page.getByRole('heading',{name:'How it works'}).waitFor();
  await capture('guide');
  await nav('Security tests');
  await page.getByText('1 of 1 cases').waitFor();
  await capture('security-tests');
  await button('Unexpected').click();
  await page.getByText('0 of 1 cases').waitFor();
  await nav('Mandates');
  await button('New mandate').click();
  await page.getByLabel('Describe your shopping request').fill('A mouse under $25');
  await capture('create');
  await button('Review mandate').click();
  await capture('review-mandate');
  await button('Create mandate').click();
  await button('Confirm mandate').waitFor();
  assert(instruction==='A mouse under $25','natural language request preserved');
  await nav('Settings');
  await button('End guest session').waitFor();
  await button('End guest session').click();
  await button('Cancel').click();
  assert(user?.guest === true,'cancel preserves access');
  await button('End guest session').click();
  const dialog=page.getByRole('dialog');
  const warned=(await dialog.innerText()).includes('lose access');
  await dialog.getByRole('button',{name:'End guest session'}).click();
  await page.getByRole('heading',{name:'What are you looking for?'}).waitFor();
  await page.reload();
  await page.getByRole('heading',{name:'What are you looking for?'}).waitFor();
  assert(warned && user===null && createdGuest===beforeLogout,'guest logout returns to Shop without allocating a replacement');
  assert(!unexpected.length,'unexpected requests or errors: '+unexpected.join(','));
  return checks;
}
