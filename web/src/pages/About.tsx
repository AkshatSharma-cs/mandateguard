import { useEffect, useRef } from 'react';
import { ArrowRight } from 'lucide-react';
import { Heading } from '../components/Workspace';
import { AboutDemo, type DemoVideo } from './AboutDemo';
import {
  ApprovalIllustration,
  BrowserIllustration,
  DecisionIllustration,
  HeroShield,
  MandateIllustration,
} from './AboutArtwork';
import './refinement.css';
import './about.css';

export function About({ video }: { video: DemoVideo }) {
  const story = useRef<HTMLElement>(null);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const sections = story.current?.querySelectorAll('[data-about-reveal]');
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        target.setAttribute('data-about-reveal', 'visible');
        observer.unobserve(target);
      }
    }, { threshold: 0.25 });
    sections?.forEach((section) => observer.observe(section));
    return () => observer.disconnect();
  }, []);

  return (
    <article className="about-story" ref={story}>
      <section className="about-intro">
        <div>
          <h1>
            Let AI shop.
            <br />
            <em>Keep the final say.</em>
          </h1>
          <p>MandateGuard checks what your assistant finds against the rules you set. You decide whether to buy.</p>
        </div>
        <HeroShield />
      </section>
      <div className="about-feature">
        <AboutDemo video={video} />
        <section className="about-origin">
          <h2>Why I built MandateGuard</h2>
          <p>
            AI assistants can find products and compare prices, but what happens when they misunderstand
            your instructions or a seller changes the terms at checkout?
          </p>
          <p>
            I built MandateGuard to make sure every proposed purchase follows the rules you set, and that
            you always have the final say.
          </p>
        </section>
      </div>
      <section className="about-process" aria-labelledby="about-process-title">
        <h2 id="about-process-title">From rules to approval</h2>
        <section className="about-chapter" data-about-reveal="">
          <div className="about-chapter-copy">
            <h3>Who sets the rules?</h3>
            <p>
              You choose a spending limit, which websites are eligible, how many items you want and whether
              add-ons are allowed. An assistant can suggest products. It cannot grant itself permission.
            </p>
          </div>
          <MandateIllustration />
        </section>
        <section className="about-chapter" data-about-reveal="">
          <div className="about-chapter-copy">
            <h3>How a decision is made</h3>
            <p>
              The same rules and evidence produce the same decision. A conflict blocks the offer. Missing
              evidence needs review. An eligible offer still needs your approval.
            </p>
          </div>
          <DecisionIllustration />
        </section>
        <section className="about-chapter about-approval" data-about-reveal="">
          <div className="about-chapter-copy">
            <h3>What approval covers</h3>
            <p>
              Your decision applies to one specific offer. If the price, seller or other terms change, the
              offer needs another check. Activity keeps the reasons and payment events together.
            </p>
          </div>
          <ApprovalIllustration />
        </section>
      </section>
      <div className="about-future">
        <section className="about-chapter about-extension" data-about-reveal="">
          <div className="about-chapter-copy">
            <h2>Planned browser extension</h2>
            <p>
              A local prototype exists. A public extension is planned so you can check a product against your
              rules from the retailer’s product page.
            </p>
          </div>
          <BrowserIllustration />
        </section>
        <section className="about-roadmap" data-about-reveal="">
          <h2>What comes next</h2>
          <ul>
            <li>More shopping sources</li>
            <li>Richer product specifications</li>
            <li>Better price and delivery comparisons</li>
          </ul>
          <div className="bar about-actions">
            <a className="mbtn primary" href="#/console">Explore mandates</a>
            <a href="#/tests">See security tests</a>
          </div>
        </section>
      </div>
    </article>
  );
}

export function Guide() {
  return (
    <div className="narrow stack" id="how">
      <Heading
        title="How it works"
        description="Start with a search. Leave payment until you’ve checked the exact offer."
      />
      {[
        [
          'Shop',
          'Compare up to three listings. Check price and availability with the retailer. Discovery alone cannot authorize a purchase.',
          '',
        ],
        [
          'Set your defaults',
          'Save preferred limits for new mandates. Requests outside them need confirmation.',
          'preferences',
        ],
        [
          'Create a mandate',
          'Choose a product, spending limit and eligible sellers. Check matching products and review missing evidence.',
          'console',
        ],
        [
          'Approve a proposal',
          'Review the exact variant and total. Only enrolled demo items can use sandbox checkout when available. Sandbox payments move no real money and ship no goods.',
          'console',
        ],
        ['Review activity', 'Check the decision history and revoke active approvals.', 'audit'],
        ['Inspect security tests', 'See how recorded decisions compared with the expected outcome.', 'tests'],
      ].map(([a, b, c], i) => (
        <a className="guide" href={'#/' + c} key={a}>
          <span className="tile">{i + 1}</span>
          <span>
            <h3>{a}</h3>
            <p>{b}</p>
          </span>
          <ArrowRight />
        </a>
      ))}
    </div>
  );
}
