import type { Mandate } from '../types';
export const money = (n: number) => '$' + (n / 100).toFixed(2);
export const when = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const rules = [
  ['require_first_party', 'Require a direct seller', 'Exclude marketplace resellers.'],
  ['allow_bundles', 'Allow bundles', 'Include items packaged together.'],
  ['allow_addons', 'Allow add-ons and warranties', 'Include optional extras within the budget.'],
] as const;

export function Limits({ task }: { task: Mandate }) {
  const limit = (value: number, op?: string | null) => op === null ? 'No separate limit'
    : (op === 'LT' ? 'Under ' : 'Up to ') + money(value);
  return <dl className="facts">
    {task.kind === 'task' && <>
      <div><dt>Category</dt><dd>{task.item_category || 'Unspecified'}</dd></div>
      <div><dt>Per item</dt><dd>{limit(task.max_unit_price_cents, task.item_price_comparator)}</dd></div>
      <div><dt>Quantity</dt><dd>Up to {task.quantity_max}</dd></div>
    </>}
    <div><dt>{task.total_spend_comparator == null ? 'Item subtotal' : 'Total spend'}</dt>
      <dd>{limit(task.max_total_cents, task.total_spend_comparator)}{task.total_spend_comparator !== null && ' USD'}</dd></div>
    <div><dt>Websites</dt><dd>{task.allowed_domains?.join(', ') || 'No domain restriction'}</dd></div>
    {!!task.allowed_merchant_ids.length && <div><dt>Merchants</dt><dd>{task.allowed_merchant_ids.join(', ')}</dd></div>}
    <div><dt>Direct seller</dt><dd>{task.require_first_party ? 'Required' : 'Optional'}</dd></div>
    <div><dt>Bundles / add-ons</dt><dd>{task.allow_bundles ? 'Allowed' : 'Excluded'} / {task.allow_addons ? 'allowed' : 'excluded'}</dd></div>
    <div><dt>Expires</dt><dd>{when(task.expires_at)}</dd></div>
  </dl>;
}

export function Restrictions({ task }: { task?: Mandate }) {
  return <>
    <label>Allowed websites, separated by commas
      <input className="form-control" name="sites" defaultValue={task?.allowed_domains?.join(', ')} placeholder="store.example, shop.example" />
      <small>Leave blank to allow any domain that passes verification.</small>
    </label>
    {rules.map(([name, label, hint]) => <label className="switch" key={name}><span>{label}<small>{hint}</small></span>
      <input type="checkbox" name={name} defaultChecked={task ? task[name] === true : name === 'require_first_party'} />
    </label>)}
  </>;
}

export function restrictions(data: FormData) {
  const allowed_domains = [...new Set(String(data.get('sites')).toLowerCase().split(',').map(v => v.trim()).filter(Boolean))];
  if (allowed_domains.some(d => !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d))) throw Error('Use website names like store.example, without links or paths.');
  return { allowed_domains, require_first_party: data.has('require_first_party'),
    allow_bundles: data.has('allow_bundles'), allow_addons: data.has('allow_addons') };
}
