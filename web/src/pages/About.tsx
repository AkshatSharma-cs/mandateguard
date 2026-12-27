import { motion, useReducedMotion } from 'motion/react';
import { ArrowRight, ClipboardCheck, Compass, GitCompareArrows, History, ListChecks, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import './refinement.css';

const steps = [
  [ListChecks, 'Describe requirements'], [Compass, 'Discover products'], [GitCompareArrows, 'Compare options'],
  [ClipboardCheck, 'Review and approve'], [History, 'Track activity'],
] as const;

export function About({ video }: { video?: { mp4?: string; webm?: string; captions: string } }) {
  const reduce = useReducedMotion();
  const reveal = (content: ReactNode) => <motion.section initial={reduce ? false : { opacity: 0, y: 12 }}
    whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, amount: 0.15 }}
    transition={{ duration: reduce ? 0 : 0.35 }}>{content}</motion.section>;
  return <article className="container about">
    <section className="about-hero">
      <div><h1>Set the rules. Keep the final say.</h1>
        <p>Discover, compare and evaluate products against the requirements that matter to you.</p>
        <div className="actions"><a className="button button-primary" href="#/">Start shopping <ArrowRight size={16} aria-hidden="true" /></a>
          <a className="button button-outline" href="#/console">Try the demo</a></div>
      </div>
      <figure className="about-media">{video ? <video controls playsInline preload="metadata" aria-label="MandateGuard demonstration">
        {video.webm && <source src={video.webm} type="video/webm" />}
        {video.mp4 && <source src={video.mp4} type="video/mp4" />}
        <track src={video.captions} kind="captions" srcLang="en" label="English" />
      </video> : <div className="about-example">
        <small>Example walkthrough</small>
        <ol><li>Wireless mouse under $20</li><li>Graphite mouse · $14.99</li><li><ShieldCheck size={18} aria-hidden="true" /> Review before approval</li></ol>
      </div>}</figure>
    </section>
    {reveal(<div className="about-why">
      <div><h2>Why we built it</h2><p>Shopping assistants can misunderstand a requirement. A listing can leave out shipping, tax or specifications. MandateGuard shows what the evidence supports so you can make the purchase decision.</p></div>
      <figure className="about-illustration"><figcaption>Example price breakdown</figcaption><dl><div><dt>Advertised price</dt><dd>$14.99</dd></div><div><dt>Shipping and tax</dt><dd>Check at retailer</dd></div></dl></figure>
    </div>)}
    {reveal(<><h2>What makes MandateGuard different</h2><dl className="about-benefits">
      <div><dt>Start in your own words</dt><dd>Describe your budget and requirements. Review the rules before using them.</dd></div>
      <div><dt>See how options fit</dt><dd>Compare evidence, see why a product was suggested and spot missing details.</dd></div>
      <div><dt>Keep control</dt><dd>Protected checks enforce your rules, verify seller evidence and require explicit approval. Payment decisions appear in Activity.</dd></div>
    </dl></>)}
    {reveal(<><h2>How it works</h2><ol className="about-steps">{steps.map(([Icon, label]) => <li key={label}><Icon size={23} aria-hidden="true" />{label}</li>)}</ol>
      <p>External listings take you to the retailer. The controlled demo uses PayPal Sandbox when enabled. It transfers no real money and ships no products.</p></>)}
    {reveal(<><h2>What’s next</h2><p>A browser extension prototype can check product pages against spending limits in local development. A public extension, more shopping sources, richer specifications and better delivery and price comparisons are planned.</p></>)}
    <section className="about-final"><h2>Ready to find an option that fits?</h2><a className="button button-primary" href="#/">Start shopping</a></section>
  </article>;
}
