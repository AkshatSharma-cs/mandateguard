import { FormEvent, Suspense, lazy, useEffect, useState } from 'react';
import { Footer, Header } from './components/SiteShell';
import { Skeleton } from './components/ui';
import { Home } from './pages/Home';

const ConsolePage = lazy(() => import('./pages/Console'));
const TestsPage = lazy(() => import('./pages/Tests'));
const PreferencesPage = lazy(() => import('./pages/Preferences'));

export default function App() {
  const [hash, setHash] = useState(window.location.hash || '#/');
  const [user, setUser] = useState<{ email: string } | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [registering, setRegistering] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  useEffect(() => {
    Promise.all([
      fetch('/api/status').then(response => response.ok ? response.json() : null),
      fetch('/api/auth/me', { credentials: 'same-origin' }),
    ]).then(async ([status, session]) => {
      const isDemo = status?.demo_mode === true;
      setDemoMode(isDemo);
      if (session.ok) {
        setUser((await session.json()).user);
      } else if (isDemo) {
        const response = await fetch('/api/auth/demo', { method: 'POST', credentials: 'same-origin' });
        if (!response.ok) throw new Error('Could not start a private demo workspace. Reload to try again.');
        setUser((await response.json()).user);
      }
    }).catch((error) => setAuthError(error instanceof Error ? error.message : 'Could not check your session.'))
      .finally(() => setAuthReady(true));
  }, []);
  useEffect(() => {
    const update = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setAuthError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`/api/auth/${registering ? 'register' : 'login'}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error?.message ?? 'Sign in failed.');
      setUser(payload.user);
    } catch (error) { setAuthError(error instanceof Error ? error.message : 'Sign in failed.'); }
  }
  async function signOut() {
    const csrf = document.cookie.split('; ').find((entry) => entry.startsWith('mg_csrf='))?.slice('mg_csrf='.length);
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'x-csrf-token': decodeURIComponent(csrf ?? '') } });
    setUser(null);
  }
  const page = hash.startsWith('#/console') ? <ConsolePage /> : hash.startsWith('#/tests') ? <TestsPage /> : hash.startsWith('#/preferences') ? <PreferencesPage /> : <Home />;
  return <><Header />{demoMode && <div role="note" className="container" style={{ paddingTop: 8, paddingBottom: 8, color: '#704800', background: '#fff5d6', fontSize: 14 }}>Temporary demo: data may reset after a restart or redeploy. Use test information only; do not enter real or sensitive personal data.</div>}{authReady && user && !demoMode && <div className="container" style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 12, paddingTop: 8, fontSize: 14 }}><span>{user.email}</span><button className="button button-outline button-sm" type="button" onClick={() => void signOut()}>Sign out</button></div>}<main>{!authReady ? <div className="container page-loading"><Skeleton width="40%" height={48} label="Checking your session" /></div> : !user && demoMode ? <div role="alert" className="container" style={{ paddingTop: 64, paddingBottom: 80 }}>{authError || 'Starting your private demo workspace…'}</div> : !user ? <section className="container" style={{ maxWidth: 460, paddingTop: 64, paddingBottom: 80 }}><h1>{registering ? 'Create your account' : 'Sign in to MandateGuard'}</h1><p>Your shopping requests, mandates and approvals stay in your personal workspace.</p><form onSubmit={submitAuth} style={{ display: 'grid', gap: 16 }}><label>Email<input className="form-control" type="email" name="email" autoComplete="email" required maxLength={254} /></label><label>Password<input className="form-control" type="password" name="password" autoComplete={registering ? 'new-password' : 'current-password'} required minLength={registering ? 12 : 1} maxLength={256} /></label>{registering && <small>Use at least 12 characters.</small>}{authError && <p role="alert">{authError}</p>}<button className="button button-primary" type="submit">{registering ? 'Create account' : 'Sign in'}</button></form><p><button className="button button-outline button-sm" type="button" onClick={() => { setRegistering(!registering); setAuthError(''); }}>{registering ? 'Already have an account? Sign in' : 'New to MandateGuard? Create an account'}</button></p></section> : <Suspense fallback={<div className="container page-loading"><Skeleton width="40%" height={48} label="Loading page" /><Skeleton width="100%" height={240} label="Loading page" /></div>}>{page}</Suspense>}</main><Footer /></>;
}
