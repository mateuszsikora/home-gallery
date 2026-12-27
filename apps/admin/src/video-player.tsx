import { useLayoutEffect, useRef, type ReactElement } from 'react';

interface VideoPlayerProps {
  readonly height: number;
  readonly label: string;
  readonly onError: () => void;
  readonly source: string;
  readonly width: number;
}

/** Plays at once, because it is mounted only when somebody presses play. */
export const VideoPlayer = ({
  height,
  label,
  onError,
  source,
  width,
}: VideoPlayerProps): ReactElement => {
  const ref = useRef<HTMLVideoElement>(null);

  useLayoutEffect(() => {
    const video = ref.current!;
    video.src = source;
    // The play button that had the focus is gone.
    video.focus();

    return () => {
      // A removed element would otherwise keep downloading for a while.
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [source]);

  return (
    <video
      aria-label={label}
      autoPlay
      controls
      height={height}
      onError={onError}
      playsInline
      ref={ref}
      width={width}
    />
  );
};
