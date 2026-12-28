import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Mandate, Merchant, RunResult } from '../types';
import { Review } from './Review';

import { Limits, money, Restrictions, restrictions } from './MandateFields';
const current = (m: Mandate) => Date.parse(m.expires_at) > Date.now();
const status = (m: Mandate) => m.status === 'revoked' ? 'Revoked' : !current(m) ? 'Expired'
  : m.status === 'active' ? 'Active' : 'Needs confirmation';
const categories = ['mouse', 'keyboard', 'headset', 'monitor', 'webcam'];
const amount = { type: 'number', min: 0.01, max: 1000, step: 0.01, required: true, className: 'form-control' };
function MerchantChoices({ task }: { task: Mandate }) {
  const [merchants, setMerchants] = useState<Merchant[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    api.getCatalogue().then(c => setMerchants(c.merchants ?? [])).catch(() => fail(true));
  }, []);
  if (!merchants) return <small>{failed ? 'Could not load merchants. Existing choices will be kept.' : 'Loading merchants…'}</small>;
  const options = new Map(merchants.map(m => [m.merchant_id, m.name]));
  for (const id of task.allowed_merchant_ids) if (!options.has(id)) options.set(id, id);
  if (!options.size) return null;
  return <details>
    <summary>Restrict to selected merchants</summary>
    <small>Leave all unchecked for no additional merchant restriction.</small>
    <input type="hidden" name="merchantList" value="loaded" />
    {[...options].map(([id, name]) => <label key={id} className="tick">
      <input type="checkbox" name="merchant" value={id} defaultChecked={task.allowed_merchant_ids.includes(id)} />{name}
    </label>)}
  </details>;
}

function Editor({ task, initial, save, cancel }: { task?: Mandate; initial?: { category: string; query: string; budget: number; comparator: 'LT' | 'LTE'; scope: 'item' | 'total'; unsupported: string[] }; save: (data: FormData) => void; cancel: () => void }) {
  const expiry = task && new Date(task.expires_at);
  const local = expiry && new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return <form className="stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    if (data.get('expiry') === local) data.delete('expiry');
    save(data);
  }}>
    <h2>{task ? 'Edit mandate' : 'New mandate'}</h2>
    <label>Product and requirements<input className="form-control" required name="query" maxLength={300}
      defaultValue={task?.item_query ?? initial?.query ?? ''} placeholder="Wireless mouse with a quiet click" /></label>
    <small>Search terms guide product selection. Brand preferences and exclusions are available in Shop only.</small>
    <div className="pair">
      <label>Category<select className="form-control" name="category" required defaultValue={task?.item_category || initial?.category || ''}>
        <option value="">Select category</option>{categories.map(c => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
      </select></label>
      {((!task && initial?.scope !== 'item') || (task && task.total_spend_comparator !== null)) && <label>{task?.total_spend_comparator === 'LT' || (!task && initial?.scope === 'total' && initial.comparator === 'LT') ? 'Total under' : task || initial?.scope === 'total' ? 'Total up to' : 'Budget'} (USD)
        <input {...amount} name="budget" defaultValue={task ? task.max_total_cents / 100 : initial?.budget ?? 100} /></label>}
      {!task && initial?.scope === 'item' && <label>{initial.comparator === 'LT' ? 'Each under' : 'Each up to'} (USD)
        <input {...amount} name="unit" defaultValue={initial.budget} /></label>}
      {task && <>
        {task.item_price_comparator !== null && <label>{task.item_price_comparator === 'LT' ? 'Each under' : 'Per item'} (USD)
          <input {...amount} name="unit" defaultValue={task.max_unit_price_cents / 100} /></label>}
        <label>Maximum quantity<input {...amount} name="qty" defaultValue={task.quantity_max} step={1} min={1} max={100} /></label>
      </>}
    </div>
    {!task && !!initial?.unsupported.length && <fieldset className="stack mandate-unsupported"><legend>Review unsupported discovery constraints</legend>
      <p>The mandate cannot enforce these discovery constraints: {initial.unsupported.join('; ')}. Review them explicitly before creating the mandate.</p>
      <label className="tick"><input type="checkbox" name="unsupportedReviewed" required />I reviewed these constraints and understand they will not be enforced.</label>
    </fieldset>}
    {task ? <>
      <label>Expires (local time)<input type="datetime-local" name="expiry" required className="form-control" defaultValue={local} /></label>
      <Restrictions task={task} />
      <MerchantChoices task={task} />
      <small>Changes apply to this mandate immediately. Review any new proposal separately.</small>
    </> : <small>Matching default limits can activate a mandate immediately. Review the resulting limits and edit websites or expiration before checking products.</small>}
    <div className="actions"><Button>{task ? 'Save changes' : 'Create mandate'}</Button>
      <Button type="button" variant="secondary" onClick={cancel}>Cancel</Button></div>
  </form>;
}

export default function ConsolePage() {
  const route = new URLSearchParams(location.hash.split('?')[1]);
  const initial = route.get('new') === '1' ? {
    category: categories.includes(route.get('category') ?? '') ? route.get('category')! : '',
    query: route.get('query') ?? '',
    budget: Number.isFinite(Number(route.get('budget'))) && Number(route.get('budget')) > 0 ? Number(route.get('budget')) : 100,
    comparator: route.get('comparator') === 'LT' ? 'LT' as const : 'LTE' as const,
    scope: route.get('scope') === 'item' ? 'item' as const : 'total' as const,
    unsupported: (route.get('unsupported') ?? '').split('; ').filter(Boolean),
  } : undefined;
  const [tasks, setTasks] = useState<Mandate[]>([]);
  const [selected, choose] = useState<Mandate>();
  const [editing, edit] = useState(false);
  const [run, setRun] = useState<RunResult>();
  const [message, notify] = useState('');
  const [busy, wait] = useState('Loading mandates…');
  const [error, fail] = useState('');
  function show(task?: Mandate) {
    choose(task); edit(false); setRun(undefined); notify(''); fail('');
  }
  async function work(label: string, fn: () => Promise<void>) {
    wait(label); fail('');
    try { await fn(); }
    catch (err) { fail(err instanceof Error ? err.message : 'Please try again.'); }
    finally { wait(''); }
  }
  function update(task: Mandate) {
    setTasks(old => [task, ...old.filter(t => t.mandate_id !== task.mandate_id)]);
    show(task);
  }
  useEffect(() => {
    let ignore = false;
    const id = new URLSearchParams(location.hash.split('?')[1]).get('id');
    Promise.all([api.activeMandates(), id ? api.getTask(id) : undefined]).then(([{ mandates }, requested]) => {
      if (ignore) return;
      const list = (mandates ?? []).filter(m => m.kind === 'task');
      if (requested?.kind === 'task') {
        setTasks([requested, ...list.filter(t => t.mandate_id !== requested.mandate_id)]);
        show(requested);
        if (new URLSearchParams(location.hash.split('?')[1]).get('view') === 'products' && requested.status === 'active' && current(requested)) {
          wait('Checking listings…');
          return api.runAgent(requested.mandate_id, 'protected').then(result => { if (!ignore) setRun(result); });
        }
      } else if (initial) {
        setTasks(list); show(); edit(true);
      } else {
        setTasks(list); show(list[0]);
      }
    }).catch(err => { if (!ignore) fail(err.message); }).finally(() => { if (!ignore) wait(''); });
    return () => { ignore = true; };
  }, []);
  function save(data: FormData) {
    void work('Saving mandate…', async () => {
      const category = String(data.get('category'));
      const query = String(data.get('query')).trim();
      if (!query) throw Error('Enter a product.');
      const budget = Number(data.get('budget'));
      if (!selected) {
        if (initial?.unsupported.length && !data.has('unsupportedReviewed')) throw Error('Review the unsupported discovery constraints before creating this mandate.');
        const comparator = initial?.comparator === 'LT' ? 'under' : 'up to';
        const scope = initial?.scope === 'item' ? 'per item' : 'total';
        const limit = Number(data.get(initial?.scope === 'item' ? 'unit' : 'budget'));
        const result = await api.createTask(category + ': ' + query + '. ' + comparator + ' $' + limit.toFixed(2) + ' ' + scope);
        update(result.mandate);
        const changed = result.mandate.max_total_cents !== Math.round(budget * 100) || result.mandate.item_category !== category;
        notify([...(changed ? ['The saved budget or category differs from your request. Review and edit before proceeding.'] : []),
          ...(result.notes ?? []).filter((note: string) => !note.startsWith('Requested ')), ...(result.exceeded?.length ? ['Outside your saved limits. Check before confirming.'] : [])].join(' '));
        return;
      }
      const expires_at = data.has('expiry') ? new Date(String(data.get('expiry'))).toISOString() : selected.expires_at;
      if (Date.parse(expires_at) <= Date.now()) throw Error('Choose a future expiration.');
      const result = await api.editTask(selected, {
        item_category: category, item_query: query, category_terms: category === selected.item_category ? selected.category_terms : [category],
        ...(data.has('unit') && { max_unit_price_cents: Math.round(Number(data.get('unit')) * 100) }),
        ...(data.has('budget') && { max_total_cents: Math.round(budget * 100) }),
        ...(data.has('merchantList') && { allowed_merchant_ids: data.getAll('merchant').map(String) }),
        quantity_max: Number(data.get('qty')), expires_at, ...restrictions(data),
      });
      update(result.mandate); notify('Changes saved.');
    });
  }
  if (run && selected) return <Review task={selected} run={run} back={() => { if (location.hash.includes('view=products')) location.hash = '#/console?id=' + encodeURIComponent(selected.mandate_id); else setRun(undefined); }} edit={() => { setRun(undefined); edit(true); }} />;
  return <section className="workspace container">
    <div className="heading"><h1>Mandates</h1>
      <Button disabled={!!busy || editing} onClick={() => { show(); edit(true); }}>New mandate</Button></div>
    {busy && <p role="status">{busy}</p>}
    <fieldset disabled={!!busy} className="split">
      <div>
      <h2>Shopping requests</h2>
        {!tasks.length && !busy && !error && <p>No active mandates. Create one or reopen a request from Activity.</p>}
        {tasks.map(t => <button key={t.mandate_id} className="pick" aria-pressed={selected === t} onClick={() => {
          if (t.status === 'active' && current(t)) location.hash = '#/console?id=' + encodeURIComponent(t.mandate_id) + '&view=products';
          else show(t);
        }}>
          <strong>{t.item_query || t.item_category || 'Shopping request'}</strong>
          <span>{status(t)} · {money(t.max_total_cents)} USD</span>
        </button>)}
        <a href="#/audit">View past requests in Activity</a>
      </div>
      <div>
        {error && <p role="alert">{error} <button onClick={() => location.reload()}>Reload</button></p>}
        {message && <p role="status">{message}</p>}
        {editing ? <Editor task={selected} initial={initial} save={save} cancel={() => show(selected || tasks[0])} /> : selected && <>
          <div className="heading"><h2>{selected.item_query || selected.item_category}</h2>
            {selected.status !== 'revoked' && <button onClick={() => edit(true)}>Edit</button>}</div>
          <p>{status(selected)} · Purchase approval required</p>
          <details><summary>View mandate details</summary><Limits task={selected} /></details>
          <div className="actions">
            {current(selected) && selected.status === 'active' && <Button onClick={() => work('Checking listings…', async () => {
              const result = await api.runAgent(selected.mandate_id, 'protected');
              setRun(result); window.scrollTo(0, 0);
            })}>Check products</Button>}
            {current(selected) && selected.status === 'pending_confirmation' && <Button onClick={() => work('Confirming…', async () =>
              update(await api.confirmMandate(selected.mandate_id)))}>Confirm mandate</Button>}
            {selected.status !== 'revoked' && <Button variant="outline" onClick={() => {
              if (confirm('Revoke this mandate permanently?')) void work('Revoking…', async () => update(await api.revokeMandate(selected.mandate_id)));
            }}>Revoke</Button>}
          </div>
        </>}
      </div>
    </fieldset>
  </section>;
}
