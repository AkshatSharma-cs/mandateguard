import {
  ArrowLeft,
  ChevronRight,
  Globe,
  Headphones,
  Keyboard,
  Monitor,
  Mouse,
  Package,
  PenLine,
  Plus,
  Search,
  ShieldCheck,
  ShoppingBag,
  Store,
  Truck,
  UserRound,
  Video,
} from 'lucide-react';
import { Confirmation, Facts, Heading, Modal, Status, Tabs, type Fact } from '../components/Workspace';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Mandate, Merchant, RunResult } from '../types';
import { Review } from './Review';

import { money, Restrictions, restrictions } from './MandateFields';
const current = (m: Mandate) => Date.parse(m.expires_at) > Date.now();
const status = (m: Mandate) =>
  m.status === 'revoked'
    ? 'Revoked'
    : !current(m)
      ? 'Expired'
      : m.status === 'active'
        ? 'Active'
        : 'Needs confirmation';
const categories = ['mouse', 'keyboard', 'headset', 'monitor', 'webcam'];
const amount = { type: 'number', min: 0.01, max: 1000, step: 0.01, required: true, className: 'form-control' };
function MerchantChoices({ task }: { task: Mandate }) {
  const [merchants, setMerchants] = useState<Merchant[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    api
      .getCatalogue()
      .then((c) => setMerchants(c.merchants ?? []))
      .catch(() => fail(true));
  }, []);
  if (!merchants)
    return (
      <small>{failed ? 'Could not load merchants. Existing choices will be kept.' : 'Loading merchants…'}</small>
    );
  const options = new Map(merchants.map((m) => [m.merchant_id, m.name]));
  for (const id of task.allowed_merchant_ids) if (!options.has(id)) options.set(id, id);
  if (!options.size) return null;
  return (
    <details>
      <summary>Restrict to selected merchants</summary>
      <small>Leave all unchecked for no additional merchant restriction.</small>
      <input type="hidden" name="merchantList" value="loaded" />
      {[...options].map(([id, name]) => (
        <label key={id} className="tick">
          <input
            type="checkbox"
            name="merchant"
            value={id}
            defaultChecked={task.allowed_merchant_ids.includes(id)}
          />
          {name}
        </label>
      ))}
    </details>
  );
}

function Editor({
  task,
  initial,
  save,
  cancel,
}: {
  task?: Mandate;
  initial?: {
    category: string;
    query: string;
    budget: number;
    comparator: 'LT' | 'LTE';
    scope: 'item' | 'total';
    unsupported: string[];
  };
  save: (data: FormData) => void;
  cancel: () => void;
}) {
  const [describe, setDescribe] = useState(!task && !initial);
  const [draft, review] = useState<FormData>();
  const [validation, setValidation] = useState('');
  const [scope, setScope] = useState(initial?.scope ?? 'total');
  const [comparator, setComparator] = useState(initial?.comparator ?? 'LTE');
  const expiry = task && new Date(task.expires_at);
  const local =
    expiry && new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const summary: Fact[] = [];
  if (draft) {
    const changes = (before: string | undefined, after: string) =>
      before && before !== after ? (
        <>
          <del>{before}</del>
          {after}
        </>
      ) : (
        after
      );
    const value = (key: string) => String(draft.get(key) ?? '');
    if (draft.has('description')) summary.push(['Request', value('description')]);
    else {
      summary.push(
        ['Product', changes(task?.item_query ?? undefined, value('query'))],
        ['Category', changes(task?.item_category ?? undefined, value('category'))],
      );
      for (const [key, label, previous, limit] of [
        ['budget', 'Total', task?.max_total_cents, task?.total_spend_comparator],
        ['unit', 'Per item', task?.max_unit_price_cents, task?.item_price_comparator],
      ] as const) {
        if (draft.has(key))
          summary.push([
            label + ((task ? limit : comparator) === 'LT' ? ' under' : ' up to'),
            changes(previous == null ? undefined : money(previous), money(Math.round(Number(value(key)) * 100))),
          ]);
      }
      if (task) {
        const limits = restrictions(draft);
        summary.push(
          ['Maximum quantity', changes(String(task.quantity_max), value('qty'))],
          ['Expires', value('expiry').replace('T', ' ')],
          ['Websites', limits.allowed_domains.join(', ') || 'Any eligible site'],
          ['Seller', limits.require_first_party ? 'Direct only' : 'Resellers allowed'],
          ['Bundles', limits.allow_bundles ? 'Allowed' : 'Excluded'],
          ['Add-ons & warranties', limits.allow_addons ? 'Allowed' : 'Excluded'],
          [
            'Merchants',
            (draft.has('merchantList') ? draft.getAll('merchant') : task.allowed_merchant_ids).join(', ') ||
              'Any eligible merchant',
          ],
        );
      }
    }
  }
  return (
    <>
      {draft && (
        <>
          <p>
            {task
              ? 'Changes apply immediately.'
              : 'The server will interpret this request. A mandate within your saved limits can activate immediately.'}{' '}
            Purchases still require your approval.
          </p>
          <Facts rows={summary} />
          <div className="bar">
            <Button type="button" onClick={() => save(draft)}>
              {task ? 'Save changes' : 'Create mandate'}
            </Button>
            <button type="button" className="mbtn" onClick={() => review(undefined)}>
              Back to form
            </button>
          </div>
        </>
      )}
      <form
        hidden={!!draft}
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          if (task) {
            try {
              restrictions(data);
            } catch (err) {
              setValidation(err instanceof Error ? err.message : 'Check your websites.');
              return;
            }
          }
          if (!String(data.get(describe ? 'description' : 'query')).trim()) {
            setValidation('Enter a product.');
            return;
          }
          setValidation('');
          review(data);
          e.currentTarget.closest('dialog')?.scrollTo(0, 0);
        }}
      >
        {!task && !initial && (
          <Tabs
            options={['Describe', 'Form']}
            value={describe ? 'Describe' : 'Form'}
            onChange={(mode) => {
              setDescribe(mode === 'Describe');
              setValidation('');
            }}
          />
        )}
        {describe ? (
          <label>
            Describe your shopping request
            <textarea
              name="description"
              required
              maxLength={10000}
              rows={4}
              placeholder="Find a wireless mouse under $25 including shipping"
            />
          </label>
        ) : (
          <>
            {!task && (
              <div className="pair">
                <label>
                  Price rule
                  <select
                    name="comparator"
                    value={comparator}
                    onChange={(e) => setComparator(e.target.value === 'LT' ? 'LT' : 'LTE')}
                  >
                    <option value="LTE">Up to</option>
                    <option value="LT">Under</option>
                  </select>
                </label>
                <label>
                  Apply limit to
                  <select
                    name="scope"
                    value={scope}
                    onChange={(e) => setScope(e.target.value === 'item' ? 'item' : 'total')}
                  >
                    <option value="total">Total with charges</option>
                    <option value="item">Each item</option>
                  </select>
                </label>
              </div>
            )}
            <label>
              Product and requirements
              <input
                className="form-control"
                required
                name="query"
                maxLength={300}
                defaultValue={task?.item_query ?? initial?.query ?? ''}
                placeholder="Wireless mouse with a quiet click"
              />
            </label>
            <small>
              Search terms guide product selection. Brand preferences and exclusions are available in Shop only.
            </small>
            <div className="pair">
              <label>
                Category
                <select
                  className="form-control"
                  name="category"
                  required
                  defaultValue={task?.item_category || initial?.category || ''}
                >
                  <option value="">Select category</option>
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {c[0].toUpperCase() + c.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
              {((!task && scope !== 'item') || (task && task.total_spend_comparator !== null)) && (
                <label>
                  {task?.total_spend_comparator === 'LT' || (!task && comparator === 'LT')
                    ? 'Total under'
                    : 'Total up to'}{' '}
                  (USD)
                  <input
                    {...amount}
                    name="budget"
                    defaultValue={task ? task.max_total_cents / 100 : (initial?.budget ?? 100)}
                  />
                </label>
              )}
              {!task && scope === 'item' && (
                <label>
                  {comparator === 'LT' ? 'Each under' : 'Each up to'} (USD)
                  <input {...amount} name="unit" defaultValue={initial?.budget ?? 100} />
                </label>
              )}
              {task && (
                <>
                  {task.item_price_comparator !== null && (
                    <label>
                      {task.item_price_comparator === 'LT' ? 'Each under' : 'Per item'} (USD)
                      <input {...amount} name="unit" defaultValue={task.max_unit_price_cents / 100} />
                    </label>
                  )}
                  <label>
                    Maximum quantity
                    <input {...amount} name="qty" defaultValue={task.quantity_max} step={1} min={1} max={100} />
                  </label>
                </>
              )}
            </div>
            {!task && !!initial?.unsupported.length && (
              <fieldset className="stack mandate-unsupported">
                <legend>Review unsupported discovery constraints</legend>
                <p>
                  The mandate cannot enforce these discovery constraints: {initial.unsupported.join('; ')}. Review
                  them explicitly before creating the mandate.
                </p>
                <label className="tick">
                  <input type="checkbox" name="unsupportedReviewed" required />I reviewed these constraints and
                  understand they will not be enforced.
                </label>
              </fieldset>
            )}
            {task ? (
              <>
                <label>
                  Expires (local time)
                  <input
                    type="datetime-local"
                    name="expiry"
                    required
                    className="form-control"
                    defaultValue={local}
                  />
                </label>
                <Restrictions task={task} />
                <MerchantChoices task={task} />
                <small>Changes apply to this mandate immediately. Review any new proposal separately.</small>
              </>
            ) : (
              <small>
                Matching default limits can activate a mandate immediately. Review the resulting limits and edit
                websites or expiration before checking products.
              </small>
            )}
          </>
        )}
        {validation && <p role="alert">{validation}</p>}
        <div className="actions">
          <Button>Review mandate</Button>
          <Button type="button" variant="secondary" onClick={cancel}>
            Cancel
          </Button>
        </div>
      </form>
    </>
  );
}

export default function ConsolePage() {
  const route = new URLSearchParams(location.hash.split('?')[1]);
  const [fromShop, setFromShop] = useState(true);
  const initial =
    fromShop && route.get('new') === '1'
      ? {
          category: categories.includes(route.get('category') ?? '') ? route.get('category')! : '',
          query: route.get('query') ?? '',
          budget:
            Number.isFinite(Number(route.get('budget'))) && Number(route.get('budget')) > 0
              ? Number(route.get('budget'))
              : 100,
          comparator: route.get('comparator') === 'LT' ? ('LT' as const) : ('LTE' as const),
          scope: route.get('scope') === 'item' ? ('item' as const) : ('total' as const),
          unsupported: (route.get('unsupported') ?? '').split('; ').filter(Boolean),
        }
      : undefined;
  const [filter, setFilter] = useState('All');
  const [mobile, openDetail] = useState(!!route.get('id'));
  const [revoking, revoke] = useState(false);
  const [tasks, setTasks] = useState<Mandate[]>([]);
  const [selected, choose] = useState<Mandate>();
  const [previous, remember] = useState<Mandate>();
  const [editing, edit] = useState(false);
  const [run, setRun] = useState<RunResult>();
  const [message, notify] = useState('');
  const [busy, wait] = useState('Loading mandates…');
  const [error, fail] = useState('');
  function show(task?: Mandate) {
    choose(task);
    edit(false);
    setRun(undefined);
    notify('');
    fail('');
  }
  async function work(label: string, fn: () => Promise<void>) {
    wait(label);
    fail('');
    try {
      await fn();
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      wait('');
    }
  }
  function update(task: Mandate) {
    setTasks((old) => [task, ...old.filter((t) => t.mandate_id !== task.mandate_id)]);
    setFromShop(false);
    show(task);
    setFilter('All');
    openDetail(true);
  }
  useEffect(() => {
    let ignore = false;
    const id = new URLSearchParams(location.hash.split('?')[1]).get('id');
    Promise.all([api.activeMandates(), id ? api.getTask(id) : undefined])
      .then(([{ mandates }, requested]) => {
        if (ignore) return;
        const list = (mandates ?? []).filter((m) => m.kind === 'task');
        if (requested?.kind === 'task') {
          setTasks([requested, ...list.filter((t) => t.mandate_id !== requested.mandate_id)]);
          show(requested);
          if (
            new URLSearchParams(location.hash.split('?')[1]).get('view') === 'products' &&
            requested.status === 'active' &&
            current(requested)
          ) {
            wait('Checking listings…');
            return api.runAgent(requested.mandate_id, 'protected').then((result) => {
              if (!ignore) setRun(result);
            });
          }
        } else if (initial) {
          setTasks(list);
          show();
          edit(true);
        } else {
          setTasks(list);
          show(list[0]);
        }
      })
      .catch((err) => {
        if (!ignore) fail(err.message);
      })
      .finally(() => {
        if (!ignore) wait('');
      });
    return () => {
      ignore = true;
    };
  }, []);
  function save(data: FormData) {
    void work('Saving mandate…', async () => {
      if (!selected && data.has('description') && !initial) {
        const result = await api.createTask(String(data.get('description')).trim());
        update(result.mandate);
        notify(
          [
            'Review the saved rules before checking products.',
            ...(result.notes ?? []),
            ...(result.exceeded?.length ? ['Outside your saved limits.'] : []),
          ].join(' '),
        );
        return;
      }
      const category = String(data.get('category'));
      const query = String(data.get('query')).trim();
      if (!query) throw Error('Enter a product.');
      const budget = Number(data.get('budget'));
      if (!selected) {
        if (initial?.unsupported.length && !data.has('unsupportedReviewed'))
          throw Error('Review the unsupported discovery constraints before creating this mandate.');
        const comparator = data.get('comparator') === 'LT' ? 'under' : 'up to';
        const scope = data.get('scope') === 'item' ? 'per item' : 'total';
        const limit = Number(data.get(data.get('scope') === 'item' ? 'unit' : 'budget'));
        const result = await api.createTask(
          category + ': ' + query + '. ' + comparator + ' $' + limit.toFixed(2) + ' ' + scope,
        );
        update(result.mandate);
        const changed =
          (scope === 'per item' ? result.mandate.max_unit_price_cents : result.mandate.max_total_cents) !==
            Math.round(limit * 100) || result.mandate.item_category !== category;
        notify(
          [
            ...(changed
              ? ['The saved budget or category differs from your request. Review and edit before proceeding.']
              : []),
            ...(result.notes ?? []).filter((note: string) => !note.startsWith('Requested ')),
            ...(result.exceeded?.length ? ['Outside your saved limits. Check before confirming.'] : []),
          ].join(' '),
        );
        return;
      }
      const original = new Date(selected.expires_at);
      const local = new Date(original.getTime() - original.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      const expires_at =
        data.get('expiry') !== local ? new Date(String(data.get('expiry'))).toISOString() : selected.expires_at;
      if (Date.parse(expires_at) <= Date.now()) throw Error('Choose a future expiration.');
      const result = await api.editTask(selected, {
        item_category: category,
        item_query: query,
        category_terms: category === selected.item_category ? selected.category_terms : [category],
        ...(data.has('unit') && { max_unit_price_cents: Math.round(Number(data.get('unit')) * 100) }),
        ...(data.has('budget') && { max_total_cents: Math.round(budget * 100) }),
        ...(data.has('merchantList') && { allowed_merchant_ids: data.getAll('merchant').map(String) }),
        quantity_max: Number(data.get('qty')),
        expires_at,
        ...restrictions(data),
      });
      update(result.mandate);
      notify('Changes saved.');
    });
  }
  if (run && selected)
    return (
      <Review
        task={selected}
        run={run}
        back={() => {
          setRun(undefined);
          openDetail(true);
        }}
        edit={() => {
          setRun(undefined);
          edit(true);
        }}
      />
    );

  const visible = (name: string) =>
    tasks.filter(
      (t) =>
        name === 'All' ||
        (name === 'Inactive' ? ['Revoked', 'Needs confirmation'].includes(status(t)) : status(t) === name),
    );
  const close = () => {
    if (initial && !selected) {
      location.hash = '#/console';
      return;
    }
    show(selected ?? previous ?? visible(filter)[0]);
  };
  const start = (
    <Button
      disabled={!!busy}
      onClick={() => {
        remember(selected);
        show();
        edit(true);
      }}
    >
      <Plus />
      New mandate
    </Button>
  );
  const amountLabel = (task: Mandate) =>
    task.total_spend_comparator === null
      ? money(task.max_unit_price_cents) + ' each'
      : money(task.max_total_cents);
  const feedback = (
    <>
      {busy && (
        <p className="notice" role="status">
          {busy}
        </p>
      )}
      {error && (
        <p className="notice" role="alert">
          {error} {!editing && <button onClick={() => location.reload()}>Reload</button>}
        </p>
      )}
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
    </>
  );
  return (
    <>
      <Heading
        title="Mandates"
        description="Set rules for what your shopping assistant can propose. You approve the purchase."
      >
        {!!tasks.length && start}
      </Heading>
      {!editing && feedback}
      {!tasks.length && error && !editing ? null : !tasks.length && !busy ? (
        <div className="empty">
          <ShieldCheck />
          <h2>Start with a shopping request</h2>
          <p>Choose a product, a budget and the stores you trust.</p>
          {start}
          <a href="#/audit">View past requests in Activity</a>
        </div>
      ) : (
        <fieldset disabled={!!busy} className={'splitter ' + (mobile && selected ? 'opened' : '')}>
          <aside className="rail">
            <Tabs
              options={['All', 'Active', 'Expired', 'Inactive']}
              value={filter}
              onChange={(name) => {
                setFilter(name);
                show(visible(name)[0]);
              }}
            />
            {visible(filter).map((t) => {
              const Icon =
                [Mouse, Keyboard, Headphones, Monitor, Video][categories.indexOf(t.item_category ?? '')] ??
                Package;
              return (
                <button
                  key={t.mandate_id}
                  className="pickrow"
                  aria-pressed={selected === t}
                  onClick={() => {
                    show(t);
                    openDetail(true);
                    if (matchMedia('(max-width: 740px)').matches) window.scrollTo(0, 0);
                  }}
                >
                  <span className="tile">
                    <Icon />
                  </span>
                  <span>
                    <strong>{t.item_query || t.item_category || 'Shopping request'}</strong>
                    <small>
                      {amountLabel(t)} · {status(t)}
                    </small>
                  </span>
                  <ChevronRight />
                </button>
              );
            })}
            {!visible(filter).length && !busy && <p>No loaded requests in this group.</p>}
            <a href="#/audit">View past requests in Activity</a>
          </aside>
          {selected && (
            <section className="record stack">
              <button className="mbtn back phone" onClick={() => openDetail(false)}>
                <ArrowLeft />
                All mandates
              </button>
              <div className="between">
                <Status
                  label={status(selected)}
                  tone={
                    status(selected) === 'Active'
                      ? 'good'
                      : status(selected) === 'Needs confirmation'
                        ? 'wait'
                        : ''
                  }
                />
                {selected.status !== 'revoked' && (
                  <button className="mbtn" onClick={() => edit(true)}>
                    <PenLine />
                    Edit
                  </button>
                )}
              </div>
              <h2 className="recordtitle">{selected.item_query || selected.item_category}</h2>
              <div className="summary">
                <div>
                  <small>{selected.total_spend_comparator === null ? 'Item limit' : 'Total budget'}</small>
                  <b>
                    {(selected.total_spend_comparator === null
                      ? selected.item_price_comparator
                      : selected.total_spend_comparator) === 'LT'
                      ? 'Under '
                      : ''}
                    {amountLabel(selected)}
                  </b>
                </div>
                <div>
                  <small>Quantity</small>
                  <b>Up to {selected.quantity_max}</b>
                </div>
                <div>
                  <small>{current(selected) ? 'Expires' : 'Expired'}</small>
                  <b>{new Date(selected.expires_at).toLocaleDateString('en-US', { dateStyle: 'medium' })}</b>
                </div>
              </div>
              <h3>Purchase rules</h3>
              <Facts
                rows={[
                  ['Category', selected.item_category || 'Unspecified', Package],
                  ...(selected.item_price_comparator !== null && selected.total_spend_comparator !== null
                    ? ([
                        [
                          'Per item',
                          (selected.item_price_comparator === 'LT' ? 'Under ' : 'Up to ') +
                            money(selected.max_unit_price_cents),
                        ],
                      ] as Fact[])
                    : []),
                  ['Allowed websites', selected.allowed_domains?.join(', ') || 'Any eligible website', Globe],
                  ['Merchant', selected.allowed_merchant_ids.join(', ') || 'Any eligible merchant', Store],
                  [
                    'Seller',
                    selected.require_first_party ? 'Sold directly by the store' : 'Third-party sellers allowed',
                    UserRound,
                  ],
                  ['Bundles', selected.allow_bundles ? 'Allowed' : 'Excluded', ShoppingBag],
                  ['Add-ons & warranties', selected.allow_addons ? 'Allowed' : 'Excluded', ShieldCheck],
                  [
                    'Shipping & tax',
                    selected.total_spend_comparator === null
                      ? 'Outside the item limit'
                      : 'Included in total limit',
                    Truck,
                  ],
                  ['Expires at', new Date(selected.expires_at).toLocaleString()],
                ]}
              />
              <div className="bar">
                {status(selected) === 'Active' && (
                  <Button
                    onClick={() => {
                      const target = '#/console?id=' + encodeURIComponent(selected.mandate_id) + '&view=products';
                      if (location.hash !== target) location.hash = target;
                      else
                        void work('Checking listings…', async () => {
                          setRun(await api.runAgent(selected.mandate_id, 'protected'));
                          window.scrollTo(0, 0);
                        });
                    }}
                  >
                    <Search />
                    Check products
                  </Button>
                )}
                {status(selected) === 'Needs confirmation' && (
                  <Button
                    onClick={() =>
                      work('Confirming…', async () => update(await api.confirmMandate(selected.mandate_id)))
                    }
                  >
                    Confirm mandate
                  </Button>
                )}
                {selected.status !== 'revoked' && (
                  <button className="mbtn quiet" onClick={() => revoke(true)}>
                    Revoke
                  </button>
                )}
              </div>
              {revoking && (
                <Confirmation
                  title="Revoke mandate"
                  close={() => revoke(false)}
                  accept={() => {
                    revoke(false);
                    void work('Revoking…', async () => update(await api.revokeMandate(selected.mandate_id)));
                  }}
                >
                  Permanently revoke this mandate? It will stop accepting new proposals.
                </Confirmation>
              )}
            </section>
          )}
        </fieldset>
      )}
      {editing && (
        <Modal title={selected ? 'Edit mandate' : 'New mandate'} close={close} busy={!!busy}>
          {feedback}
          <fieldset disabled={!!busy} className="stack">
            <Editor task={selected} initial={initial} save={save} cancel={close} />
          </fieldset>
        </Modal>
      )}
    </>
  );
}
