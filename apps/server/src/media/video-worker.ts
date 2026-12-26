import type {
  MediaFailureCode,
  MediaId,
  MediaRecord,
} from '@home-gallery/shared-types';
import type { FastifyBaseLogger } from 'fastify';

import type { MediaRepository } from '../database/media-repository.js';
import type { MediaStorage } from '../storage/media-storage.js';
import { createVideoThumbnail, thumbnailFilename } from './thumbnails.js';
import {
  convertVideo,
  InvalidVideoError,
  MissingVideoStreamError,
  UnsupportedVideoCodecError,
  VideoConversionTimeoutError,
  VideoFrameTooLargeError,
  VideoProbeTimeoutError,
  VideoTooLongError,
} from './video-converter.js';

/**
 * How often a conversion may be started. Only starts that the server did not
 * cancel itself count, so reaching this means that it died three times while
 * converting the same file.
 */
export const MAX_CONVERSION_ATTEMPTS = 3;

/**
 * How long `stop` waits for the running job. ffmpeg is killed at once, so only
 * publishing a finished video can take this long, and that is worth waiting for.
 */
const STOP_GRACE_PERIOD_MS = 4_000;

const VIDEO_SOURCE_SUFFIX = '.source';

/** Names the uploaded original, which exists until its conversion has ended. */
export const videoSourceFilename = (id: MediaId): string =>
  `${id}${VIDEO_SOURCE_SUFFIX}`;

export interface VideoWorkerOptions {
  log: FastifyBaseLogger;
  mediaRepository: MediaRepository;
  mediaStorage: MediaStorage;
}

export interface VideoWorker {
  /** Settles when the queue is drained, including uploads added to it. */
  readonly finished: Promise<void>;
  enqueue(record: MediaRecord): void;
  /**
   * Drops a video whose record was just deleted. Resolves once its conversion
   * has let go of every file, so that the caller can remove them.
   */
  cancel(id: MediaId): Promise<void>;
  /**
   * Kills the running conversion, which stays `processing` for the next start.
   * The worker does not use the database after this resolves.
   */
  stop(): Promise<void>;
}

/**
 * Removes originals that no conversion will read again: a crash or a failed
 * removal can leave one next to a finished video, or without any record.
 */
export const removeStaleVideoSources = async ({
  log,
  mediaRepository,
  mediaStorage,
}: VideoWorkerOptions): Promise<void> => {
  try {
    for (const filename of await mediaStorage.listBySuffix(
      VIDEO_SOURCE_SUFFIX,
    )) {
      const id = filename.slice(0, -VIDEO_SOURCE_SUFFIX.length);

      if (mediaRepository.findById(id)?.status !== 'processing') {
        await mediaStorage.remove(filename);
      }
    }
  } catch (error) {
    // Only disk space is at stake, which is no reason to refuse to start.
    log.warn({ err: error }, 'Could not remove leftover video originals');
  }
};

/** The file cannot be converted, however often it is tried. */
const UNREADABLE_ERRORS = [
  InvalidVideoError,
  MissingVideoStreamError,
  UnsupportedVideoCodecError,
  VideoFrameTooLargeError,
  VideoTooLongError,
];
const TIMEOUT_ERRORS = [VideoConversionTimeoutError, VideoProbeTimeoutError];

const toFailureCode = (error: unknown): MediaFailureCode => {
  if (UNREADABLE_ERRORS.some((type) => error instanceof type)) {
    return 'unreadable';
  }

  return TIMEOUT_ERRORS.some((type) => error instanceof type)
    ? 'timeout'
    : 'internal';
};

/**
 * Converts uploaded videos in upload order. One job runs at a time, because a
 * single ffmpeg already takes all the processor time a small host can spare.
 */
export const startVideoWorker = ({
  log,
  mediaRepository,
  mediaStorage,
}: VideoWorkerOptions): VideoWorker => {
  const queue = new Map<MediaId, MediaRecord>(
    mediaRepository.listProcessing().map((record) => [record.id, record]),
  );
  let active:
    { id: MediaId; abort: AbortController; settled: Promise<void> } | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  /** Set once the caller may have closed the database. */
  let abandoned = false;

  const removeFiles = async (
    record: MediaRecord,
    filenames: readonly string[],
  ): Promise<void> => {
    for (const filename of filenames) {
      try {
        await mediaStorage.remove(filename);
      } catch (error) {
        log.warn(
          { err: error, mediaId: record.id, filename },
          'Could not remove a file of a video',
        );
      }
    }
  };

  const publishedFilenames = ({ storedFilename }: MediaRecord): string[] => [
    storedFilename,
    thumbnailFilename(storedFilename),
  ];

  const fail = async (
    record: MediaRecord,
    code: MediaFailureCode,
    error?: unknown,
  ): Promise<void> => {
    // The row comes first: without it the original is all there is to retry.
    mediaRepository.markFailed(record.id, code);
    log.error(
      { err: error, mediaId: record.id, failureCode: code },
      'Could not convert a video',
    );
    await removeFiles(record, [
      videoSourceFilename(record.id),
      // A crash between publishing and marking the row leaves these.
      ...publishedFilenames(record),
    ]);
  };

  /** A video can do without its preview, so failing to make one is no failure. */
  const withoutPreview = (record: MediaRecord, error: unknown): void => {
    log.warn(
      { err: error, mediaId: record.id },
      'Converted a video without a preview; the next start retries it',
    );
  };

  const convert = async (
    record: MediaRecord,
    signal: AbortSignal,
  ): Promise<void> => {
    const video = await mediaStorage.createTemporaryFile();
    const thumbnail = await mediaStorage.createTemporaryFile();

    try {
      const converted = await convertVideo(
        mediaStorage.resolveMediaPath(videoSourceFilename(record.id)),
        video.path,
        { signal },
      );
      let hasThumbnail = true;

      try {
        await createVideoThumbnail(
          mediaStorage,
          video.path,
          thumbnail.path,
          signal,
        );
      } catch (error) {
        signal.throwIfAborted();
        withoutPreview(record, error);
        hasThumbnail = false;
      }

      signal.throwIfAborted();

      if (mediaRepository.findById(record.id) === undefined) return;

      await video.commit(record.storedFilename);

      if (hasThumbnail) {
        try {
          await thumbnail.commit(thumbnailFilename(record.storedFilename));
        } catch (error) {
          withoutPreview(record, error);
        }
      }

      // The next start converts the video again and replaces both files.
      if (abandoned) return;

      if (mediaRepository.markReady(record.id, converted) === undefined) {
        // Deleted while the files were being published.
        await removeFiles(record, publishedFilenames(record));
      }

      await removeFiles(record, [videoSourceFilename(record.id)]);
    } finally {
      await Promise.all([video.discard(), thumbnail.discard()]);
    }
  };

  const processRecord = async (
    record: MediaRecord,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      const attempts = mediaRepository.countConversionAttempt(record.id);

      if (attempts === undefined) return;

      if (attempts > MAX_CONVERSION_ATTEMPTS) {
        await fail(record, 'interrupted');
        return;
      }

      try {
        await convert(record, signal);
      } catch (error) {
        if (abandoned) return;

        if (signal.aborted) {
          mediaRepository.returnConversionAttempt(record.id);
        } else {
          await fail(record, toFailureCode(error), error);
        }
      }
    } catch (error) {
      // The database refused a write. The row stays as it is, and with it the
      // original, so the next start tries again.
      log.error(
        { err: error, mediaId: record.id },
        'Could not record the state of a video conversion',
      );
    }
  };

  const drain = async (): Promise<void> => {
    for (const [id, record] of queue) {
      if (stopped) return;
      queue.delete(id);
      const abort = new AbortController();
      const settled = processRecord(record, abort.signal);
      active = { id, abort, settled };
      await settled;
      active = undefined;
    }
  };

  const kick = (): void => {
    if (running === undefined && !stopped && queue.size > 0) {
      running = drain().finally(() => {
        running = undefined;
        // An upload may enqueue between drain resolving and this callback.
        kick();
      });
    }
  };

  kick();

  return {
    get finished() {
      return running ?? Promise.resolve();
    },

    enqueue: (record) => {
      if (stopped) return;
      queue.set(record.id, record);
      kick();
    },

    cancel: async (id) => {
      queue.delete(id);

      if (active?.id === id) {
        active.abort.abort();
        await active.settled;
      }
    },

    stop: async () => {
      stopped = true;
      queue.clear();
      active?.abort.abort();

      await new Promise<void>((resolve) => {
        const grace = setTimeout(resolve, STOP_GRACE_PERIOD_MS);
        grace.unref();
        void (running ?? Promise.resolve()).then(() => {
          clearTimeout(grace);
          resolve();
        });
      });

      if (active !== undefined && !abandoned) {
        mediaRepository.returnConversionAttempt(active.id);
      }

      abandoned = true;
    },
  };
};
