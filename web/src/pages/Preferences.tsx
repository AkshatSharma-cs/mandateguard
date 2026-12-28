import { Confirmation, Heading, Tabs } from '../components/Workspace';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Profile } from '../types';
import { Limits, restrictions, Restrictions } from './MandateFields';

export default function PreferencesPage({
  email,
  guest,
  endGuestSession,
}: {
  email?: string;
  guest?: boolean;
  endGuestSession?: () => Promise<void>;
}) {
  const [active, setActive] = useState<Profile>();
  const [pending, review] = useState<Profile>();
  const [busy, wait] = useState('Loading preferences…');
  const [error, fail] = useState('');
  const [saved, save] = useState(false);
  const [words, describe] = useState(false);
  const [confirmEnd, askEnd] = useState(false);
  const [ending, setEnding] = useState(false);

  useEffect(() => {
    let ignore = false;
    api
      .getProfiles()
      .then(({ profiles }) => {
        if (!ignore)
          setActive(
            profiles.find((p) => p.is_default && p.status === 'active' && Date.parse(p.expires_at) > Date.now()),
          );
      })
      .catch((e) => {
        if (!ignore) fail(e.message);
      })
      .finally(() => {
        if (!ignore) wait('');
      });
    return () => {
      ignore = true;
    };
  }, []);

  async function submit(data: FormData) {
    wait('Saving…');
    fail('');
    save(false);
    try {
      if (!pending) {
        const input = words
          ? { instruction: String(data.get('description')) }
          : { limits: { max_total: Number(data.get('budget')).toFixed(2), ...restrictions(data) } };
        review((await api.createProfile(input)).profile);
      } else {
        if (pending.status !== 'active') review((await api.confirmProfile(pending.mandate_id)).profile);
        setActive((await api.setDefaultProfile(pending.mandate_id)).profile);
        review(undefined);
        save(true);
        describe(false);
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Unable to save preferences.');
    } finally {
      wait('');
    }
  }
  return (
    <section>
      <Heading title="Settings" description="Manage your workspace and the defaults for new mandates." />
      {busy && (
        <p className="notice" role="status">
          {busy}
        </p>
      )}
      {error && (
        <p className="notice" role="alert">
          {error} <button onClick={() => location.reload()}>Reload</button>
        </p>
      )}
      {saved && (
        <p className="notice" role="status">
          Default limits saved.
        </p>
      )}
      {busy !== 'Loading preferences…' && (
        <div className="duo">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit(new FormData(e.currentTarget));
            }}
          >
            <fieldset disabled={!!busy} className="stack">
              <h2>Shopping preferences</h2>
              <p>New mandates within these limits can activate automatically. Purchases still require approval.</p>
              {!pending && (
                <Tabs
                  options={['Describe', 'Form']}
                  value={words ? 'Describe' : 'Form'}
                  onChange={(mode) => {
                    fail('');
                    save(false);
                    describe(mode === 'Describe');
                  }}
                />
              )}
              {pending ? (
                <Limits task={pending} />
              ) : words ? (
                <label>
                  Describe your limits
                  <textarea required name="description" className="form-control" maxLength={10000} />
                </label>
              ) : (
                <div key={active?.mandate_id} className="stack">
                  <label>
                    Maximum amount (USD)
                    <input
                      className="form-control"
                      required
                      type="number"
                      min="0.01"
                      max="1000"
                      step="0.01"
                      name="budget"
                      defaultValue={active && active.max_total_cents / 100}
                    />
                  </label>
                  <Restrictions task={active} />
                </div>
              )}
              <div className="actions">
                <Button>{pending ? 'Confirm and use limits' : 'Review limits'}</Button>
                {pending && (
                  <button
                    type="button"
                    className="mbtn"
                    onClick={() => {
                      fail('');
                      review(undefined);
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </fieldset>
          </form>
          <aside className="stack">
            <div className="panel stack">
              <h3>Account</h3>
              <strong>{email || (guest ? 'Guest workspace' : 'Temporary demo workspace')}</strong>
              {guest && (
                <>
                  <p>
                    Guest access is temporary. Create an account to keep your workspace. Financial and audit
                    records may be retained.
                  </p>
                  <div className="bar">
                    <a className="mbtn primary" href="#/register">
                      Create account
                    </a>
                    <a href="#/sign-in">Sign in</a>
                  </div>
                </>
              )}
              {endGuestSession && (
                <Button variant="outline" disabled={ending} onClick={() => askEnd(true)}>
                  {guest ? 'End guest session' : 'Sign out'}
                </Button>
              )}
              {confirmEnd && endGuestSession && (
                <Confirmation
                  title={guest ? 'End guest session' : 'Sign out'}
                  close={() => askEnd(false)}
                  accept={async () => {
                    askEnd(false);
                    setEnding(true);
                    try {
                      await endGuestSession();
                    } finally {
                      setEnding(false);
                    }
                  }}
                >
                  {guest
                    ? 'You will lose access to this temporary workspace. Transaction and audit records may be retained.'
                    : 'Leave this account on this device?'}
                </Confirmation>
              )}
            </div>
            <h3>Current limits</h3>
            {active ? <Limits task={active} /> : <p>No default limits set.</p>}
          </aside>
        </div>
      )}
    </section>
  );
}
