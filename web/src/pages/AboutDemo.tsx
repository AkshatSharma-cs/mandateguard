import { useEffect, useRef, useState } from 'react';

type VideoVariant = { src: string; poster: string };
export type DemoVideo = { wide: VideoVariant; portrait: VideoVariant; captions: string };

const portraitLayout = '(max-width: 767px) and (orientation: portrait)';

function observePlayback(player: HTMLVideoElement) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let halfVisible = false;
  let started = false;
  let finished = false;
  let userPaused = false;
  let viewportPause = false;
  let autoplayRejected = false;
  let playPending = false;

  function playIfVisible() {
    if (!halfVisible || reduced.matches || finished || userPaused || autoplayRejected ||
        playPending || !player.paused || (started && !viewportPause)) return;

    if (!started) player.muted = true;
    playPending = true;
    void player.play().catch((error: DOMException) => {
      // A scroll-out or a layout change can interrupt an in-flight play request.
      if (error.name !== 'AbortError') autoplayRejected = true;
    }).finally(() => { playPending = false; });
  }

  function markPlaying() {
    started = true;
    userPaused = false;
    viewportPause = false;
    autoplayRejected = false;
  }

  function markPaused() {
    if (!viewportPause && !player.ended) userPaused = true;
  }

  function markFinished() {
    finished = true;
  }

  const observer = new IntersectionObserver(([entry]) => {
    halfVisible = entry.intersectionRatio >= 0.5;
    if (entry.intersectionRatio === 0 && !player.paused) {
      viewportPause = true;
      player.pause();
    }
    playIfVisible();
  }, { threshold: [0, 0.5] });

  observer.observe(player);
  player.addEventListener('play', markPlaying);
  player.addEventListener('pause', markPaused);
  player.addEventListener('ended', markFinished);
  reduced.addEventListener('change', playIfVisible);
  return () => {
    observer.disconnect();
    player.removeEventListener('play', markPlaying);
    player.removeEventListener('pause', markPaused);
    player.removeEventListener('ended', markFinished);
    reduced.removeEventListener('change', playIfVisible);
  };
}

export function AboutDemo({ video }: { video: DemoVideo }) {
  const player = useRef<HTMLVideoElement>(null);
  const fallback = useRef<HTMLAnchorElement>(null);
  const restoreFocus = useRef(false);
  const [portrait, setPortrait] = useState(() => matchMedia(portraitLayout).matches);
  const [startedInPortrait, setStartedInPortrait] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const usePortrait = startedInPortrait ?? portrait;
  const media = usePortrait ? video.portrait : video.wide;

  useEffect(() => {
    const layout = matchMedia(portraitLayout);
    const update = () => setPortrait(layout.matches);
    layout.addEventListener('change', update);
    return () => layout.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (failed && restoreFocus.current) fallback.current?.focus();
    if (player.current && typeof IntersectionObserver !== 'undefined') {
      return observePlayback(player.current);
    }
  }, [failed]);

  return (
    <section className="about-demo" aria-labelledby="about-video-title">
      <h2 id="about-video-title">Watch how it works</h2>
      {failed ? (
        <div className="about-media-fallback">
          <p role="status">The video couldn’t load.</p>
          <a ref={fallback} href={media.src}>Open the demo video</a>
        </div>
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
            restoreFocus.current = document.activeElement === event.currentTarget;
            setFailed(true);
          }}
        >
          <track src={video.captions} kind="captions" srcLang="en" label="English" />
        </video>
      )}
    </section>
  );
}
