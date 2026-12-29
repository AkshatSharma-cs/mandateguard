import { useLayoutEffect, useRef } from 'react';
import { LogOut } from 'lucide-react';

const links = [
  ['#/', 'Shop'], ['#/console', 'Mandates'], ['#/audit', 'Activity'], ['#/preferences', 'Settings'], ['#/about', 'About'],
];

interface HeaderProps {
  hash: string;
  email?: string;
  signedIn: boolean;
  guest?: boolean;
  signOut: () => Promise<void>;
}

export function Header({ hash, email, signedIn, guest, signOut }: HeaderProps) {
  const navigation = useRef<HTMLElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  const route = hash.split('?')[0];

  useLayoutEffect(() => {
    const nav = navigation.current;
    const underline = indicator.current;
    const active = nav?.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
    if (!nav || !underline || !active) return;

    const position = () => {
      const link = active.getBoundingClientRect();
      const bounds = nav.getBoundingClientRect();
      underline.style.transform =
        `translate(${link.left - bounds.left}px, ${link.bottom - bounds.bottom}px) scaleX(${link.width})`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(nav);
    nav.querySelectorAll('a').forEach((link) => observer.observe(link));
    return () => observer.disconnect();
  }, [route]);

  return <header className="shop-header">
    <div className="container">
      <a className="wordmark" href="#/" aria-label="MandateGuard home"><span>Mandate</span><span>Guard</span></a>
      <nav ref={navigation} aria-label="Main navigation">
        {links.map(([href, label]) => <a key={href} href={href}
          aria-current={route === href ? 'page' : undefined}>{label}</a>)}
        <span ref={indicator} className="shop-nav-indicator" aria-hidden="true" />
      </nav>
      {signedIn && !guest && email && <div className="shop-account">
        <span title={email}>{email}</span>
        <button type="button" onClick={() => void signOut()}><LogOut size={16} aria-hidden="true" />Sign out</button>
      </div>}
    </div>
  </header>;
}

export function Footer() {
  return <footer className="shop-footer">
    <div className="container">
      <span>© 2026 MandateGuard</span>
      <nav aria-label="Footer navigation">
        <a href="#/about">About</a>
        <a href="#how">How it works</a>
        <a href="#/tests">Security tests</a>
        <a href="https://github.com/AkshatSharma-cs/mandateguard" target="_blank" rel="noopener noreferrer">GitHub</a>
      </nav>
    </div>
  </footer>;
}
