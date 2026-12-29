import { useState, useEffect, useRef } from 'react';
import { Mouse, Play, Pause, ArrowRight } from 'lucide-react';
import { Facts, Heading, type Fact } from '../components/Workspace';
import './refinement.css';

const go = (page: string) => {
  location.hash = '#/' + page;
};

type VideoVariant = { src: string; poster: string };
type DemoVideo = { wide: VideoVariant; portrait: VideoVariant; captions: string };

const portraitLayout = '(max-width: 767px) and (orientation: portrait)';

function scrollToDemo(element: HTMLElement) {
  element.focus({ preventScroll: true });
  element.scrollIntoView({
    block: 'center',
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
  });
}

export function About({ video }: { video?: DemoVideo }) {
  const player = useRef<HTMLVideoElement>(null);
  const walkthrough = useRef<HTMLHeadingElement>(null);
  const [portrait, setPortrait] = useState(() => matchMedia(portraitLayout).matches);
  const [startedInPortrait, setStartedInPortrait] = useState<boolean | null>(null);
  const [mediaFailed, setMediaFailed] = useState(false);
  const usePortrait = startedInPortrait ?? portrait;
  const media = usePortrait ? video?.portrait : video?.wide;
  const [time, setTime] = useState(0),
    [play, setPlaying] = useState(false);

  useEffect(() => {
    const layout = matchMedia(portraitLayout);
    const update = () => setPortrait(layout.matches);
    layout.addEventListener('change', update);
    update();
    return () => layout.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!play) return;
    let id = setInterval(() => setTime((t) => Math.min(15, t + 1)), 1000);
    return () => clearInterval(id);
  }, [play]);
  useEffect(() => {
    if (time === 15) setPlaying(false);
  }, [time]);
  const stage = Math.min(Math.floor(time / 5), 2);

  function startDemo() {
    const mediaPlayer = player.current;
    if (mediaPlayer) {
      scrollToDemo(mediaPlayer);
      // Call play in the activation handler so mobile browsers can allow sound.
      void mediaPlayer.play().catch(() => {
        // Native controls remain available if the browser requires direct interaction.
      });
    } else if (walkthrough.current) {
      scrollToDemo(walkthrough.current);
      setTime(0);
      setPlaying(true);
    }
  }

  return (
    <article className="story">
      <section className="intro">
        <div>
          <h1>
            Let AI shop.
            <br />
            <em>Keep the final say.</em>
          </h1>
          <p>
            MandateGuard checks what your assistant finds against the rules you set. You decide whether to buy.
          </p>
          <button className="mbtn primary" onClick={startDemo}>
            <Play />
            {mediaFailed ? 'Play the interactive walkthrough' : 'Watch the 15-second demo'}
          </button>
        </div>
        <svg
          viewBox="0 0 500 380"
          role="img"
          aria-label="Three shopping rules pass through a check before a purchase"
        >
          <defs>
            <pattern id="dots" width="16" height="16" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="1.3" fill="#aec4ec" />
            </pattern>
          </defs>
          <rect width="500" height="380" fill="url(#dots)" />
          <g transform="translate(250 182)">
            {[64, 32, 0].map((y, i) => (
              <g key={y} transform={'translate(0 ' + y + ')'}>
                <path
                  d="M-175 -22 Q-190 -30 -175 -38 L-12 -121 Q0 -127 12 -121 L175 -38 Q190 -30 175 -22 L12 62 Q0 68 -12 62 Z"
                  fill={['#afcafa', '#e9f2ff', '#002994'][i]}
                  stroke="#002994"
                  strokeWidth="2"
                />
              </g>
            ))}
            <path
              d="M-68 -37 L-6 -72 69 -39 65 -22 Q55 2 10 9 Q-39 1 -68 -37Z"
              stroke="white"
              fill="none"
              strokeWidth="5"
            />
            <path d="M-25 -32 L-1 -19 33 -40" stroke="white" strokeWidth="7" fill="none" strokeLinecap="round" />
          </g>
        </svg>
      </section>
      <section>
        <h2>Why we built it</h2>
        <p>
          “Find me a mouse under $25” sounds simple. A store might add a warranty, change the price at checkout or
          list a different seller. An assistant can miss the difference.
        </p>
      </section>
      {video && media && (
        <section id="demo" className="about-demo-video" aria-labelledby="about-video-title">
          <h2 id="about-video-title">Watch how it works</h2>
          {mediaFailed ? (
            <p role="status">The video is unavailable. The interactive walkthrough is just below.</p>
          ) : (
            <video
              ref={player}
              className={usePortrait ? 'portrait' : undefined}
              src={media.src}
              poster={media.poster}
              controls
              playsInline
              preload="none"
              tabIndex={0}
              aria-label="MandateGuard 15-second demo"
              onPlay={() => setStartedInPortrait(usePortrait)}
              onError={(event) => {
                setMediaFailed(true);
                if (document.activeElement === event.currentTarget) {
                  walkthrough.current?.focus();
                }
              }}
            >
              <track src={video.captions} kind="captions" srcLang="en" label="English" />
            </video>
          )}
          <details>
            <summary>Video transcript</summary>
            <p>
              A shopper types “Wireless mouse under $25” and excludes add-ons. Over upbeat music, a $21.25
              mouse appears with a $6 warranty, bringing the total to $27.25. MandateGuard blocks approval
              because the warranty is excluded and the total is $2.25 over budget. The video ends with
              “Let AI shop. Keep the final say.”
            </p>
          </details>
        </section>
      )}
      <section id={video ? 'walkthrough' : 'demo'} aria-labelledby="walkthrough-title">
        <div>
          <h2 id="walkthrough-title" ref={walkthrough} tabIndex={-1}>
            One request, three checks
          </h2>
          <p>Follow a sample purchase in 15 seconds.</p>
          <div className="bar">
            <button
              className="mbtn"
              onClick={() => {
                if (time === 15) setTime(0);
                setPlaying(!play);
              }}
            >
              {play ? <Pause /> : <Play />}
              {play ? 'Pause' : time === 15 ? 'Replay' : 'Play'}
            </button>
            <input
              type="range"
              aria-label="Demo seconds"
              min="0"
              max="15"
              value={time}
              onChange={(e) => setTime(+e.target.value)}
            />
            <span>{time}s / 15s</span>
          </div>
        </div>
        <div className="receipt" key={stage}>
          <Mouse />
          <h3>{['Your rules', 'Listing checked', 'Approval blocked'][stage]}</h3>
          <Facts
            rows={
              [
                [
                  ['Wireless mouse', '1 item'],
                  ['Total limit', '$25.00'],
                  ['Add-ons', 'Excluded'],
                ],
                [
                  ['Arc mouse', '$21.25'],
                  ['Warranty', '+$6.00'],
                  ['Total', '$27.25'],
                ],
                [
                  ['Over budget', '$2.25'],
                  ['Warranty', 'Excluded'],
                  ['Payment', 'Stopped'],
                ],
              ][stage] as Fact[]
            }
          />
        </div>
      </section>
      {[
        [
          'Who sets the rules?',
          'You choose a spending limit, eligible websites and whether a store can include extras. An assistant can suggest products. It cannot grant itself permission.',
        ],
        [
          'How a decision is made',
          'The same rules and evidence produce the same decision. A conflict blocks the offer. Missing evidence needs review. A match can go to you for approval.',
        ],
        [
          'What approval covers',
          'Your decision applies to a specific offer. If its terms change, it needs another check. Activity keeps the reasons and payment events together.',
        ],
        [
          'Planned browser extension',
          'The next step is to bring these checks to the product page as you browse. A local prototype exists. Public release is planned.',
        ],
        [
          'What comes next',
          'More shopping sources, richer product specifications and better price and delivery comparisons are planned.',
        ],
      ].map(([a, b]) => (
        <section key={a}>
          <h2>{a}</h2>
          <p>{b}</p>
        </section>
      ))}
      <div className="bar">
        <button className="mbtn primary" onClick={() => go('console')}>
          Explore mandates
        </button>
        <a href="#/tests">See security tests</a>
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
