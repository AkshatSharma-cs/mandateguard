import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Profile } from '../types';
import { Limits, restrictions, Restrictions } from './MandateFields';

export default function PreferencesPage({ email, guest, endGuestSession }: { email?: string; guest?: boolean; endGuestSession?: () => Promise<void> }) {
  const [active, setActive] = useState<Profile>();
  const [pending, review] = useState<Profile>();
  const [busy, wait] = useState('Loading preferences…');
  const [error, fail] = useState('');
  const [saved, save] = useState(false);
  const [words, describe] = useState(false);
  const [ending, setEnding] = useState(false);

  useEffect(() => {
    let ignore = false;
    api.getProfiles().then(({ profiles }) => {
      if (!ignore) setActive(profiles.find(p => p.is_default && p.status === 'active' && Date.parse(p.expires_at) > Date.now()));
    }).catch(e => { if (!ignore) fail(e.message); }).finally(() => { if (!ignore) wait(''); });
    return () => { ignore = true; };
  }, []);

  async function submit(data: FormData) {
    wait('Saving…'); fail(''); save(false);
    try {
      if (!pending) {
        const input = words ? { instruction: String(data.get('description')) }
          : { limits: { max_total: Number(data.get('budget')).toFixed(2), ...restrictions(data) } };
        review((await api.createProfile(input)).profile);
      } else {
        if (pending.status !== 'active') review((await api.confirmProfile(pending.mandate_id)).profile);
        setActive((await api.setDefaultProfile(pending.mandate_id)).profile);
        review(undefined); save(true); describe(false);
      }
    } catch (err) { fail(err instanceof Error ? err.message : 'Unable to save preferences.'); }
    finally { wait(''); }
  }
  return <section className="workspace container">
    <h1>Settings</h1>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error} <button onClick={() => location.reload()}>Reload</button></p>}
    {saved && <p role="status">Default limits saved.</p>}
    {busy !== 'Loading preferences…' && <div className="split review">
      <form onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
        <fieldset disabled={!!busy} className="stack">
          <h2>Preferences</h2>
          <p>New mandates within these limits can activate automatically. Purchases still require approval.</p>
          {pending ? <Limits task={pending} /> : words ?
            <label>Describe your limits<textarea required name="description" className="form-control" maxLength={10000} /></label> :
            <div key={active?.mandate_id} className="stack">
              <label>Maximum amount (USD)<input className="form-control" required type="number" min="0.01" max="1000" step="0.01"
                name="budget" defaultValue={active && active.max_total_cents / 100} /></label>
              <Restrictions task={active} />
            </div>}
          <div className="actions">
            <Button>{pending ? 'Confirm and use limits' : 'Review limits'}</Button>
            <button type="button" onClick={() => { fail(''); save(false); pending ? review(undefined) : describe(!words); }}>
              {pending ? 'Cancel' : words ? 'Use form' : 'Describe in words'}
            </button>
          </div>
        </fieldset>
      </form>
      <aside>
        <h2>Account</h2><p>{email || (guest ? 'Guest workspace' : 'Temporary demo workspace')}</p>
        {guest && endGuestSession && <Button variant="outline" disabled={ending} onClick={async () => {
          if (ending || !window.confirm('End this guest session? You will lose access to this temporary workspace. Transaction and audit records may be retained.')) return;
          setEnding(true);
          try { await endGuestSession(); } finally { setEnding(false); }
        }}>End guest session</Button>}
        <h3>Current limits</h3>
        {active ? <Limits task={active} /> : <p>No default limits set.</p>}
      </aside>
    </div>}
  </section>;
}
