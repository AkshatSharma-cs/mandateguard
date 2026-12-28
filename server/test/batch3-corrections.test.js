import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscovery } from '../src/catalogue/discovery.js';
import { createShopifySearch } from '../src/catalogue/providers/shopify.js';
import { assessDiscoveryOffer, discoveryConstraints } from '../src/catalogue/filter.js';
const settings = { NODE_ENV:'test', SHOPIFY_DISCOVERY_ENABLED:false, INCLUDE_DEMO_LISTINGS:false,
  CHANNEL3_API_KEY:'offline-fixture', CHANNEL3_API_URL:'https://offline.invalid', CHANNEL3_REGION:'US' };
const offer = (extra={}) => ({ url:'https://retailer.example.com/mouse', price:{amount:12.99,currency:'USD'}, availability:'InStock', ...extra });
async function search(offers, extra={}) {
  return createDiscovery({settings, merchants:()=>[], catalogueProducts:()=>assert.fail('No synthetic fallback'),
    fetchImpl:async()=>Response.json({products:[{id:'p1',title:'Wireless Mouse', structured_attributes:{connectivity:['Bluetooth']}, ...extra, offers}]})
  }).searchProducts('wireless mouse',{discovery_only:true});
}
test('reproduction 1: attributed outbound URL is distinct from unverified merchant domain',async()=>{
  for (const host of ['buy.trychannel3.com', 'www.buy.trychannel3.com']) {
    const url = 'https://' + host + '/abc';
    const [p] = await search([offer({ domain: 'retailer.example.com', url })]);
    assert.equal(p.domain, 'retailer.example.com');
    assert.equal(p.retailer.domain, p.domain);
    assert.equal(p.offer.url, url);
    assert.equal(p.outbound_url, url);
    assert.equal(p.seller.verified, false);
    assert.equal(p.discovery_provenance.seller.status, 'unknown');
    assert.deepEqual(await search([offer({ url })]), []);
    assert.deepEqual(await search([offer({ domain: host, url })]), []);
  }
  for(const url of ['http://www.buy.trychannel3.com/abc','https://www.buy.trychannel3.com.evil.com/abc',
    'https://user@www.buy.trychannel3.com/abc','https://www.buy.trychannel3.com:8443/abc','https://other.example.com/x']) {
    assert.equal((await search([offer({domain:'retailer.example.com',url})])).length,0,url);
  }
  assert.equal((await search([offer({url:'https://www.buy.trychannel3.com/abc'})])).length,0);
});
test('reproduction 2: official stock states and structured attributes retain evidence',async()=>{
  const rows=await search([offer(),offer({availability:'OutOfStock',url:'https://retailer.example.com/out'}),offer({availability:null,url:'https://retailer.example.com/unknown'})]);
  assert.equal(rows.length,2); assert.equal(rows[0].offer.available,true); assert.equal(rows[1].offer.available,null);
  assert.equal(rows[0].specifications.connectivity,'Bluetooth'); assert.equal(rows[0].discovery_provenance.product_specifications.status,'observed');
  const constraints=discoveryConstraints({query:'wireless mouse',market:{country:'US',currency:'USD'},limit:6});
  assert.equal(assessDiscoveryOffer(rows[0],constraints).outcome,'MATCH');
  const [contradiction]=await search([offer()],{structured_attributes:{connectivity:['Bluetooth','not wireless']}});
  assert.notEqual(assessDiscoveryOffer(contradiction,constraints).outcome,'MATCH');
});

test('Channel3 category objects identify model-only products without inferring switch type', async () => {
  const [candidate] = await search([offer()], {
    title: 'EasyTouch 130', category: { slug: 'keyboards', title: 'Keyboards' },
    structured_attributes: {},
  });
  const input = { market: { country: 'US', currency: 'USD' }, limit: 6 };
  assert.equal(assessDiscoveryOffer(candidate, discoveryConstraints({ ...input, query: 'Keyboard' })).outcome, 'MATCH');
  const mechanical = assessDiscoveryOffer(candidate, discoveryConstraints({ ...input, query: 'Mechanical keyboard' }));
  assert.equal(mechanical.outcome, 'NEEDS_EVIDENCE');
  assert(mechanical.reasons.some(reason => reason.code === 'KEYBOARD_TYPE_UNKNOWN'));
});
test('reproduction 3: distinct listings and conditions survive; duplicates collapse and conflicting prices fail closed',async()=>{
  const a=offer();const b=offer({url:'https://retailer.example.com/mouse2'});
  const rows=await search([a,b,a]);assert.equal(rows.length,2);assert.notEqual(rows[0].offer.id,rows[1].offer.id);
  assert.equal((await search([a,offer({price:{amount:13.99,currency:'USD'}})])).length,0);
  const conditions=await search([offer({condition:'new'}),offer({condition:'used'})]); assert.equal(conditions.length,2);
  const reversed=await search([b,a]);assert.deepEqual(rows.map(p=>p.offer.id).sort(),reversed.map(p=>p.offer.id).sort());
  assert.equal((await search([offer({variant_id:'a'}),offer({variant_id:'b'})])).length,2);
});
test('Channel3 HTTP 402 makes one request and preserves independent Shopify availability',async()=>{
  let count=0;const discovery=createDiscovery({settings:{...settings,SHOPIFY_DISCOVERY_ENABLED:true,SHOPIFY_UCP_PROFILE_URL:'https://example.com/profile'},
    fetchImpl:async url=>{if(url.includes('offline.invalid')){count++;return new Response(null,{status:402});}return catalog();}});
  const result=await discovery.searchProducts('mouse',{discovery_only:true});assert.equal(count,1);assert.equal(result.providerWarnings[0].code,'PROVIDER_PARTIAL_FAILURE');
});
const catalog=()=>Response.json({jsonrpc:'2.0',id:1,result:{structuredContent:{ucp:{status:'success'},products:[]}}});
const production={NODE_ENV:'production',SHOPIFY_UCP_PROFILE_URL:'https://example.com/profile',SHOPIFY_CLIENT_ID:'fixture-id',SHOPIFY_CLIENT_SECRET:'fixture-secret'};
test('reproduction 4: production missing credentials fails closed before any anonymous request',async()=>{
  let calls=0;const search=createShopifySearch({settings:{...production,SHOPIFY_CLIENT_SECRET:''},fetchImpl:async()=>{calls++;return catalog();}});
  await assert.rejects(search('mouse'),{code:'SHOPIFY_AUTH'});assert.equal(calls,0);
});
test('Shopify credentials, Bearer envelope, coalesced acquisition, reuse and expiry renewal',async()=>{
  let now=100000, tokens=0,calls=0;const search=createShopifySearch({settings:production,clock:()=>now,fetchImpl:async(url,init)=>{
    if(url.endsWith('/auth/access_token')){tokens++;assert.deepEqual(JSON.parse(init.body),{client_id:'fixture-id',client_secret:'fixture-secret',grant_type:'client_credentials'});await new Promise(r=>setTimeout(r,5));return Response.json({access_token:'token-'+tokens,expires_in:60});}
    calls++;assert.equal(init.headers.authorization,'Bearer token-'+tokens);assert.equal(JSON.parse(init.body).params.arguments.meta['ucp-agent'].profile,production.SHOPIFY_UCP_PROFILE_URL);return catalog();
  }});
  await Promise.all([search('mouse'),search('keyboard')]);assert.equal(tokens,1);
  await search('monitor');assert.equal(tokens,1);now+=31000;
  await Promise.all([search('mouse'),search('keyboard')]);assert.equal(tokens,2);assert.equal(calls,5);
});
test('Shopify JWT expiry renewal and controlled single 401 retry',async()=>{
  let tokens=0,calls=0;const search=createShopifySearch({settings:production,fetchImpl:async url=>{
    if(url.endsWith('/auth/access_token')){tokens++;return Response.json({access_token:'x.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.'+tokens});}
    calls++;return new Response(null,{status:401});
  }});
  await assert.rejects(search('mouse'),{code:'SHOPIFY_HTTP'});assert.equal(tokens,2);assert.equal(calls,2);
});
test('Shopify auth failure is sanitized and never downgrades',async()=>{
  let calls=0;const search=createShopifySearch({settings:production,fetchImpl:async()=>{calls++;return Response.json({error:'fixture-secret'},{status:401});}});
  await assert.rejects(search('mouse'),e=>e.code==='SHOPIFY_AUTH'&&!e.message.includes('fixture-secret'));assert.equal(calls,1);
});
test('Shopify cancellation aborts an unshared token request',async()=>{
  let started;const ready=new Promise(r=>started=r);let aborted=false;
  const search=createShopifySearch({settings:production,fetchImpl:async(_,init)=>new Promise((_,reject)=>{started();init.signal.addEventListener('abort',()=>{aborted=true;reject(init.signal.reason);},{once:true});})});
  const controller=new AbortController();const result=search('mouse',{signal:controller.signal});await ready;controller.abort();await assert.rejects(result);assert.equal(aborted,true);
});
test('Shopify auth timeout is bounded',async()=>{
  const search=createShopifySearch({settings:production,timeoutMs:20,fetchImpl:async(_,init)=>new Promise((_,reject)=>{init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});})});
  const keepAlive=setTimeout(()=>{},100);try{await assert.rejects(search('mouse'),e=>['SHOPIFY_TIMEOUT','SHOPIFY_AUTH'].includes(e.code));}finally{clearTimeout(keepAlive);}
});

test('one cancelled Shopify waiter does not cancel another concurrent refresh waiter',async()=>{
  let started,release; const ready=new Promise(r=>started=r);const gate=new Promise(r=>release=r);let tokens=0;
  const search=createShopifySearch({settings:production,fetchImpl:async(url,init)=>{
    if(url.endsWith('/auth/access_token')){tokens++;started();await gate;init.signal.throwIfAborted();return Response.json({access_token:'shared',expires_in:3600});}return catalog();
  }});
  const c=new AbortController();const a=search('mouse',{signal:c.signal});const b=search('keyboard');
  await ready;c.abort();await assert.rejects(a);release();await b;assert.equal(tokens,1);
});
test('Channel3 standalone HTTP 402 is not retried and disabled credentials make no calls',async()=>{
  let calls=0;const fetchImpl=async()=>{calls++;return new Response(null,{status:402});};
  const d=createDiscovery({settings,fetchImpl});await assert.rejects(d.searchProducts('mouse',{discovery_only:true}));assert.equal(calls,1);
  const disabled=createDiscovery({settings:{...settings,CHANNEL3_API_KEY:''},fetchImpl});assert.deepEqual(await disabled.searchProducts('mouse',{discovery_only:true}),[]);assert.equal(calls,1);
});

test('one Channel3 search scopes offers to the requested websites and keeps marketplace sellers independent', async () => {
  const requests = [];
  const amazon = offer({ domain: 'amazon.com', url: 'https://www.buy.trychannel3.com/amazon-item' });
  const products = [{ id: 'p1', title: 'Wireless Mouse', offers: [
    { ...amazon, seller: { id: 'seller-a', name: 'Seller A' } },
    { ...amazon, seller: { id: 'seller-b', name: 'Seller B' } },
    offer({ domain: 'walmart.com', url: 'https://www.walmart.com/item' }),
    offer({ domain: 'target.com', url: 'https://target.com/item' }),
    offer({ domain: 'amazon.com.evil.com', url: 'https://www.buy.trychannel3.com/imposter' }),
  ] }];
  const discovery = createDiscovery({ settings, fetchImpl: async (_, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ products });
  } });
  const matches = await discovery.searchProducts('mouse', { discovery_only: true, allowed_domains: ['walmart.com', 'amazon.com'] });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].filters.website_ids, ['amazon.com', 'walmart.com']);
  assert.deepEqual(matches.map(item => item.retailer.domain), ['amazon.com', 'amazon.com', 'walmart.com']);
  assert.deepEqual(matches.slice(0, 2).map(item => item.seller.name), ['Seller A', 'Seller B']);
  assert.equal(new Set(matches.map(item => item.offer.id)).size, 3);
  assert(matches.every(item => !item.seller.verified && item.discovery_only && !item.checkout_eligible));
  assert.deepEqual(await discovery.searchProducts('mouse', { discovery_only: true, allowed_domains: ['apple.com'] }), []);
  assert.equal(requests.length, 2);
});

test('identical searches coalesce, while restrictions and commercial filters isolate requests', async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const discovery = createDiscovery({ settings, fetchImpl: async () => {
    calls++;
    await gate;
    return Response.json({ products: [{ id: 'p', title: 'Mouse', offers: [offer({ price: { amount: 20, currency: 'USD' } })] }] });
  } });
  const opts = { discovery_only: true, allowed_domains: ['example.com', 'amazon.com'], max_price_cents: 2000 };
  const inclusive = discovery.searchProducts('mouse', opts);
  const duplicate = discovery.searchProducts('mouse', { ...opts, allowed_domains: [...opts.allowed_domains].reverse() });
  const strict = discovery.searchProducts('mouse', { ...opts, max_price_comparator: 'LT' });
  const other = discovery.searchProducts('mouse', { ...opts, allowed_domains: ['amazon.com'] });
  const anotherMarket = discovery.searchProducts('mouse', { ...opts, market: { country: 'CA', currency: 'CAD' } });
  release();
  const [a,b,c,d] = await Promise.all([inclusive, duplicate, strict, other, anotherMarket]);
  assert.equal(calls, 4);
  assert.equal(a.length, 1);
  assert.deepEqual(a.map(item => item.offer.id), b.map(item => item.offer.id));
  assert.deepEqual(c,[]);
  assert.deepEqual(d,[]);
});

test('short image cache is isolated and expires while pricing and availability always come from fresh offers', async () => {
  let calls = 0;
  let now = 0;
  const discovery = createDiscovery({ settings, clock: () => now, fetchImpl: async () => {
    calls++;
    return Response.json({ products: [{ id: 'p', title: 'Mouse', image_url: calls === 1 ? 'https://images.example.com/mouse.jpg' : null,
      offers: [offer({ price: { amount: calls === 1 ? 19 : 18, currency: 'USD' }, availability: calls === 1 ? 'InStock' : null })] }] });
  } });
  const search = (query = 'mouse') => discovery.searchProducts(query, { discovery_only: true });
  assert((await search())[0].image_url);
  const [fresh] = await search();
  assert(fresh.image_url);
  assert.equal(fresh.price_cents, 1800);
  assert.equal(fresh.offer.available, null);
  assert.equal((await search('other mouse'))[0].image_url, null);
  now = 60_001;
  assert.equal((await search())[0].image_url, null);
  assert.equal(calls, 4);
});
