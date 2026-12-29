import { type FormEvent, Suspense, lazy, useEffect, useState } from 'react';
import PayPalCheckout from './components/PayPalCheckout';
import { Footer, Header } from './components/SiteShell';
import { Skeleton } from './components/ui';
import { ApiError } from './api/client';
import './pages/workbench.css';
import { LockKeyhole, Clock } from 'lucide-react';
import { About, Guide } from './pages/About';
import { Shop } from './pages/Shop';

const mediaBase = import.meta.env.BASE_URL + 'media/';
const aboutVideo = {
  wide: { src: mediaBase + 'MandateGuard-15s-wide.mp4', poster: mediaBase + 'wide.jpg' },
  portrait: { src: mediaBase + 'MandateGuard-15s-social.mp4', poster: mediaBase + 'social.jpg' },
  captions: mediaBase + 'mandateguard.en.vtt',
};

// Strip provider query parameters before rendering. Only the server determines payment status.
const returned = new URLSearchParams(location.search);
const action = returned.get('payment');
if (action === 'return' || action === 'cancel') {
  const id = encodeURIComponent(returned.get('proposal') ?? '');
  history.replaceState(null, '', location.pathname + '#/payment?payment=' + action + '&proposal=' + id);
}
const Activity = lazy(() => import('./pages/Activity'));
const ConsolePage = lazy(() => import('./pages/Console'));
const TestsPage = lazy(() => import('./pages/Tests'));
const PreferencesPage = lazy(() => import('./pages/Preferences'));

type User = { email?: string; guest?: boolean };
const csrf = () =>
  decodeURIComponent(
    document.cookie
      .split('; ')
      .find((v) => v.startsWith('mg_csrf='))
      ?.slice(8) ?? '',
  );

async function session(): Promise<User | null> {
  const response = await fetch('/api/auth/me', { credentials: 'same-origin' });
  if (response.status === 401) return null;
  if (!response.ok) throw Error('Could not check your session. Try again.');
  return (await response.json()).user;
}

let guestRequest: Promise<User> | undefined;
function startGuest(restart = false): Promise<User> {
  const start = async () => {
    const existing = await session();
    if (existing) return existing;
    const response = await fetch('/api/auth/guest', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ restart }),
    });
    const result = await response.json();
    if (!response.ok)
      throw new ApiError(
        result.error?.code ?? 'GUEST_UNAVAILABLE',
        result.error?.message ?? 'Could not start a guest workspace.',
        response.status,
      );
    return result.user as User;
  };
  guestRequest ??= (
    navigator.locks
      ? navigator.locks.request('mandateguard-guest-session', start).then((result) => result)
      : start()
  ).finally(() => {
    guestRequest = undefined;
  });
  return guestRequest;
}

export default function App() {
  const [hash, setHash] = useState(window.location.hash || '#/');
  const [user, setUser] = useState<User | null>(null);
  const [busy, setBusy] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [expired, setExpired] = useState(false);
  const [returnTo, setReturnTo] = useState('#/');
  const registering = hash === '#/register';
  const authPage = registering || hash === '#/sign-in';
  const paymentPage = hash.startsWith('#/payment?');
  const workspacePage = /^#\/(console|audit|preferences|tests)(\?|$)/.test(hash);

  useEffect(() => {
    session()
      .then(setUser)
      .catch((error) => setAuthError(error.message))
      .finally(() => setAuthReady(true));
  }, []);
  async function ensureGuest(restart = false) {
    if (user) return user;
    const identity = await startGuest(restart);
    setUser(identity);
    return identity;
  }
  useEffect(() => {
    if (!authReady || user || !workspacePage) return;
    let cancelled = false;
    startGuest()
      .then((identity) => {
        if (!cancelled) setUser(identity);
      })
      .catch((error) => {
        if (cancelled) return;
        setExpired(error instanceof ApiError && error.code === 'SESSION_EXPIRED');
        setAuthError(error.message);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, user, workspacePage, hash]);
  useEffect(() => {
    const update = () => {
      if (hash === '#/preferences' && ['#/register', '#/sign-in'].includes(location.hash)) setReturnTo(hash);
      setHash(window.location.hash || '#/');
      setAuthError('');
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, [hash]);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError('');
    setBusy(true);
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`/api/auth/${registering ? 'register' : 'login'}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() },
        body: JSON.stringify({
          email: form.get('email'),
          password: form.get('password'),
          ...(registering && user?.guest && { preserve_guest: form.has('preserve') }),
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error?.message ?? 'Sign in failed.');
      setUser(payload.user);
      window.location.hash = returnTo;
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }
  async function signOut() {
    const csrf = document.cookie
      .split('; ')
      .find((entry) => entry.startsWith('mg_csrf='))
      ?.slice('mg_csrf='.length);
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-csrf-token': decodeURIComponent(csrf ?? '') },
      });
      if (!response.ok && response.status !== 401) throw Error();
      const destination = user?.guest ? '#/' : '#/sign-in';
      setHash(destination);
      window.location.hash = destination;
      setAuthError('');
      setReturnTo('#/');
      setUser(null);
    } catch {
      setAuthError('Could not sign out. Please try again.');
    }
  }
  const redesigned = workspacePage || authPage || paymentPage || hash === '#/about' || hash === '#how';
  const page = hash.startsWith('#/payment?') ? (
    <section className="narrow stack">
      <h1>Review payment</h1>
      <div className="panel">
        <PayPalCheckout
          key={hash}
          id={new URLSearchParams(hash.split('?')[1]).get('proposal') ?? ''}
          cancelled={hash.includes('payment=cancel')}
        />
      </div>
      <a href="#/audit">View Activity</a>
    </section>
  ) : hash.startsWith('#/console') ? (
    <ConsolePage key={hash} />
  ) : hash.startsWith('#/tests') ? (
    <TestsPage />
  ) : hash.startsWith('#/preferences') ? (
    <PreferencesPage email={user?.email} guest={user?.guest} endGuestSession={signOut} />
  ) : hash.startsWith('#/audit') ? (
    <Activity />
  ) : hash === '#/about' ? (
    <About video={aboutVideo} />
  ) : hash === '#how' ? (
    <Guide />
  ) : (
    <Shop ensureGuest={() => ensureGuest()} restartGuest={() => ensureGuest(true)} />
  );
  return (
    <>
      <Header hash={hash} email={user?.email} signedIn={!!user} guest={user?.guest} signOut={signOut} />
      {(!user || user.guest) && !redesigned && (
        <aside className="container guest-note">
          <span>
            You’re using temporary guest access. Create an account to keep your workspace. Server-side financial
            and audit records may be retained.
          </span>
          <a href="#/sign-in" onClick={() => setReturnTo(hash)}>
            Sign in
          </a>
          <a href="#/register" onClick={() => setReturnTo(hash)}>
            Create account
          </a>
        </aside>
      )}
      <main className={redesigned ? 'mg container view' : undefined}>
        {user && !authPage && authError && (
          <p className="notice" role="alert">
            {authError}
          </p>
        )}
        {authPage ? (
          <section className="authbox stack">
            <span className="tile">
              <LockKeyhole />
            </span>
            <h1>{registering ? 'Create your account' : 'Sign in to MandateGuard'}</h1>
            <p>Your shopping requests, mandates and approvals stay in your personal workspace.</p>
            <form onSubmit={submitAuth} className="stack">
              <label>
                Email
                <input
                  className="form-control"
                  type="email"
                  name="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                />
              </label>
              <label>
                Password
                <input
                  className="form-control"
                  type="password"
                  name="password"
                  autoComplete={registering ? 'new-password' : 'current-password'}
                  required
                  minLength={registering ? 12 : 1}
                  maxLength={256}
                />
              </label>
              {registering && user?.guest && (
                <label className="switch">
                  <input type="checkbox" name="preserve" defaultChecked /> Keep my guest workspace
                </label>
              )}
              {registering && <small>Use at least 12 characters.</small>}
              {authError && <p role="alert">{authError}</p>}
              <button disabled={busy} className="button button-primary" type="submit">
                {busy ? 'Please wait…' : registering ? 'Create account' : 'Sign in'}
              </button>
            </form>
            <button
              type="button"
              className="mbtn"
              disabled={busy || !authReady}
              onClick={async () => {
                setBusy(true);
                try {
                  if (user && !user.guest) {
                    location.hash = '#/preferences';
                    return;
                  }
                  await ensureGuest();
                  location.hash = returnTo === '#/' ? '#/console' : returnTo;
                } catch (err) {
                  setAuthError(err instanceof Error ? err.message : 'Could not start guest access.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              {user && !user.guest ? 'Return to account' : 'Continue as guest'}
            </button>
            <p>
              <a href={registering ? '#/sign-in' : '#/register'}>
                {registering ? 'Already have an account? Sign in' : 'New to MandateGuard? Create an account'}
              </a>
            </p>
          </section>
        ) : paymentPage && !user ? (
          <section className="authbox stack">
            <h1>Review payment</h1>
            <p>
              {authReady
                ? 'This payment needs its original session. Sign in if you placed it from an account.'
                : 'Checking your session…'}
            </p>
            {authReady && (
              <a href="#/sign-in" onClick={() => setReturnTo(hash)}>
                Sign in
              </a>
            )}
          </section>
        ) : workspacePage && !user ? (
          <section className="authbox stack">
            {authError ? (
              <>
                <span className="tile">
                  <Clock />
                </span>
                <h1>{expired ? 'Guest session expired' : 'Guest access unavailable'}</h1>
                <p role="alert">{authError}</p>
                <button
                  className="mbtn primary"
                  onClick={() => {
                    setAuthError('');
                    setExpired(false);
                    void ensureGuest(true).catch((error) => setAuthError(error.message));
                  }}
                >
                  Start a new guest workspace
                </button>
                <a href="#/sign-in">Sign in</a>
              </>
            ) : (
              <p role="status">Opening your workspace…</p>
            )}
          </section>
        ) : (
          <Suspense
            fallback={
              <div className="page-loading">
                <Skeleton width="40%" height={48} label="Loading page" />
                <Skeleton width="100%" height={240} label="Loading page" />
              </div>
            }
          >
            {page}
          </Suspense>
        )}
      </main>
      <Footer />
    </>
  );
}
