import { useLayoutEffect, useRef, type ReactElement } from 'react';
import type { SlideLayout } from './gallery.js';

interface VideoSlideProps {
  state: 'prepared' | 'current' | 'previous';
  layout: SlideLayout;
  source: string;
  poster: string | undefined;
  durationMs: number | undefined;
  sound: boolean;
  maxDurationMs: number;
  metadata: (ready: boolean) => void;
  finished: (result: 'failed' | 'completed') => void;
  isCurrent: () => boolean;
  author: string | undefined;
}

export const VideoSlide = ({
  state,
  layout,
  source,
  poster,
  durationMs,
  sound,
  maxDurationMs,
  metadata,
  finished,
  isCurrent,
  author,
}: VideoSlideProps): ReactElement => {
  const ref = useRef<HTMLVideoElement>(null);
  const started = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const video = ref.current!;
    video.src = source;
    return () => {
      video.removeAttribute('src');
      video.load();
    };
  }, [source]);

  useLayoutEffect(() => {
    if (state !== 'current') return;
    const video = ref.current!;
    return () => video.pause();
  }, [state]);

  useLayoutEffect(() => {
    if (state !== 'current') return;
    const video = ref.current!;
    let timer: number;
    let attempt = 0;
    const limit = Math.min(maxDurationMs, (durationMs ?? maxDurationMs) + 5000);

    const fail = (): void => {
      ++attempt;
      window.clearTimeout(timer);
      video.pause();
      finished('failed');
    };
    const play = async (): Promise<void> => {
      const id = ++attempt;
      try {
        await video.play();
      } catch {
        if (id !== attempt || !isCurrent()) return;
        if (video.muted) fail();
        else {
          video.muted = true;
          void play();
        }
      }
    };
    const end = (): void => {
      ++attempt;
      window.clearTimeout(timer);
      video.pause();
      finished('completed');
      // Give the gallery a turn to promote an already prepared successor.
      timer = window.setTimeout(() => {
        if (!isCurrent()) return;
        started.current = performance.now();
        video.currentTime = 0;
        timer = window.setTimeout(end, limit);
        void play();
      }, 0);
    };
    video.addEventListener('ended', end);
    video.addEventListener('error', fail);
    // Keep elapsed time when an administrator changes the playback limit.
    started.current ??= performance.now();
    timer = window.setTimeout(
      end,
      Math.max(0, started.current + limit - performance.now()),
    );
    video.muted = !sound;
    if (video.error) fail();
    else void play();
    return () => {
      ++attempt;
      window.clearTimeout(timer);
      video.removeEventListener('ended', end);
      video.removeEventListener('error', fail);
    };
  }, [state, sound, maxDurationMs, durationMs, finished, isCurrent]);

  return (
    <div
      aria-hidden={state === 'prepared' ? true : undefined}
      className={`gallery__slide gallery__slide--${state}`}
    >
      {poster && (
        <img
          alt=""
          aria-hidden
          className="gallery__backdrop"
          hidden={layout !== 'blurred'}
          src={poster}
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
      <video
        ref={ref}
        data-state={state}
        className={`gallery__image gallery__image--${layout}`}
        poster={poster}
        playsInline
        preload="metadata"
        onLoadedMetadata={() => metadata(true)}
        onError={() => metadata(false)}
      />
      {author === undefined ? null : (
        <p className="gallery__author">{author}</p>
      )}
    </div>
  );
};
