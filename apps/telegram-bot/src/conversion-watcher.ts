import {
  HomeGalleryApiError,
  type HomeGalleryClient,
} from '@home-gallery/api-client';
import type {
  MediaFailureCode,
  MediaId,
  MediaStatusResponse,
} from '@home-gallery/shared-types';
import { TelegramError } from 'telegraf';

import { withTimeout, type TelegramGateway } from './ingestion.js';
import { safeErrorFields, type BotLogger } from './logger.js';

export const CONVERSION_POLL_INTERVAL_MS = 5_000;

/**
 * Waits before each new attempt to report a result to Telegram. A result is
 * known only once, so a short outage must not lose it.
 */
export const TELEGRAM_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

export interface WatchedConversion {
  mediaId: MediaId;
  chatId: number;
  /** The contributor's message with the video. */
  messageId: number;
  /**
   * The ID of the bot's processing reply, or `undefined` when it could not be
   * sent. Must not reject. A promise, because Telegram may accept the reply only
   * after the bot has stopped waiting for it, and it has to be removed even so.
   */
  processingReply: Promise<number | undefined>;
}

export interface ConversionWatcher {
  /** Returns at once; the conversion is followed in the background. */
  watch(conversion: WatchedConversion): void;
  /** Ends every watch and ignores later ones. */
  stop(): void;
}

export interface ConversionWatcherOptions {
  homeGalleryClient: Pick<HomeGalleryClient, 'getMediaStatus'>;
  telegram: Pick<TelegramGateway, 'deleteMessage' | 'reply'>;
  logger: BotLogger;
  requestTimeoutMs: number;
  secrets?: readonly string[];
}

// None of these mentions the original message, which the contributor may have
// deleted in the meantime.
const FAILURE_REPLIES: Readonly<Record<MediaFailureCode, string>> = {
  unreadable:
    'Your video is not in the gallery, because it could not be decoded. Export it as a new MP4 file and send that instead.',
  timeout:
    'Your video is not in the gallery, because its conversion stopped making progress. Send a shorter or smaller copy.',
  interrupted:
    'Your video is not in the gallery, because its conversion was interrupted too many times. Send a smaller copy.',
  internal:
    'Your video is not in the gallery, because of a problem on the server. Ask the gallery administrator to check it, then send the video again.',
};

const UNDELETED_VIDEO_REPLY =
  'Your video is in the gallery, but the bot could not delete your message. You can delete it yourself. Do not send the video again.';

type ConversionOutcome =
  | { status: 'ready' }
  | { status: 'failed'; failureCode: MediaFailureCode }
  | { status: 'deleted' };

const toOutcome = ({
  status,
  failureCode = 'internal',
}: MediaStatusResponse): ConversionOutcome | undefined => {
  switch (status) {
    case 'processing':
      return undefined;
    case 'ready':
      return { status };
    case 'failed':
      return { status, failureCode };
  }
};

/** Telegram refuses anything else for good, such as a missing permission. */
const isWorthRetrying = (error: unknown): boolean =>
  !(error instanceof TelegramError) || error.code === 429 || error.code >= 500;

const requestedDelayMs = (error: unknown): number =>
  error instanceof TelegramError
    ? (error.parameters?.retry_after ?? 0) * 1_000
    : 0;

const isAlreadyDeleted = (error: unknown): boolean =>
  error instanceof TelegramError &&
  error.code === 400 &&
  error.description.includes('message to delete not found');

/**
 * Follows videos the server is still converting, so that no Telegram handler
 * has to wait for one. Watches are kept in memory only and end with the bot.
 */
export const createConversionWatcher = (
  options: ConversionWatcherOptions,
): ConversionWatcher => {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const logContext = ({ mediaId, chatId, messageId }: WatchedConversion) => ({
    mediaId,
    chatId,
    messageId,
  });

  /** Never resolves once stopped, which ends whatever was waiting. */
  const pause = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) {
        return;
      }

      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, delayMs);
      timers.add(timer);
    });

  /** Resolves to whether Telegram carried out the operation in the end. */
  const persist = async (
    conversion: WatchedConversion,
    operation: () => Promise<unknown>,
    operationName: string,
    failureMessage: string,
  ): Promise<boolean> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await withTimeout(operation, options.requestTimeoutMs, operationName);
        return true;
      } catch (error) {
        const plannedDelayMs = isWorthRetrying(error)
          ? TELEGRAM_RETRY_DELAYS_MS[attempt]
          : undefined;
        const retryDelayMs =
          plannedDelayMs === undefined
            ? undefined
            : Math.max(plannedDelayMs, requestedDelayMs(error));

        options.logger.warn(
          {
            ...logContext(conversion),
            ...safeErrorFields(error, options.secrets ?? []),
            ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
          },
          failureMessage,
        );

        if (retryDelayMs === undefined) {
          return false;
        }

        await pause(retryDelayMs);
      }
    }
  };

  const remove = (
    conversion: WatchedConversion,
    messageId: number,
    failureMessage: string,
  ): Promise<boolean> =>
    persist(
      conversion,
      async () => {
        try {
          await options.telegram.deleteMessage(conversion.chatId, messageId);
        } catch (error) {
          // The contributor was faster, or an attempt that timed out worked.
          if (!isAlreadyDeleted(error)) {
            throw error;
          }
        }
      },
      'Telegram message deletion',
      failureMessage,
    );

  const report = (
    conversion: WatchedConversion,
    text: string,
  ): Promise<boolean> =>
    persist(
      conversion,
      () =>
        options.telegram.reply(conversion.chatId, conversion.messageId, text),
      'Telegram reply',
      'Could not report the result of a video conversion',
    );

  const finish = async (
    conversion: WatchedConversion,
    outcome: ConversionOutcome,
  ): Promise<void> => {
    const { messageId } = conversion;

    options.logger.info(
      {
        ...logContext(conversion),
        status: outcome.status,
        ...(outcome.status === 'failed'
          ? { failureCode: outcome.failureCode }
          : {}),
      },
      'Finished watching a video conversion',
    );

    if (outcome.status === 'ready') {
      const removed = await remove(
        conversion,
        messageId,
        'Could not delete the Telegram message of a converted video',
      );

      if (!removed) {
        await report(conversion, UNDELETED_VIDEO_REPLY);
      }
    }

    if (outcome.status === 'failed') {
      await report(conversion, FAILURE_REPLIES[outcome.failureCode]);
    }

    // Last, so that the chat is never left without any word about the video
    // while its result still waits to be reported.
    const processingReplyId = await conversion.processingReply;

    if (processingReplyId !== undefined) {
      await remove(
        conversion,
        processingReplyId,
        'Could not delete the processing reply of a video',
      );
    }
  };

  const poll = async (
    conversion: WatchedConversion,
  ): Promise<ConversionOutcome | undefined> => {
    try {
      return toOutcome(
        await withTimeout(
          () => options.homeGalleryClient.getMediaStatus(conversion.mediaId),
          options.requestTimeoutMs,
          'Home Gallery media status',
        ),
      );
    } catch (error) {
      if (error instanceof HomeGalleryApiError && error.status === 404) {
        return { status: 'deleted' };
      }

      throw error;
    }
  };

  const follow = async (conversion: WatchedConversion): Promise<void> => {
    let failing = false;

    while (!stopped) {
      await pause(CONVERSION_POLL_INTERVAL_MS);

      let outcome: ConversionOutcome | undefined;

      try {
        outcome = await poll(conversion);
        failing = false;
      } catch (error) {
        // One line per outage: a poll every few seconds would fill the log.
        if (!failing && !stopped) {
          options.logger.warn(
            {
              ...logContext(conversion),
              ...safeErrorFields(error, options.secrets ?? []),
            },
            'Could not read the status of a video conversion; still watching',
          );
        }

        failing = true;
      }

      if (outcome && !stopped) {
        await finish(conversion, outcome);
        return;
      }
    }
  };

  return {
    watch: (conversion) => {
      void follow(conversion);
    },
    stop: () => {
      stopped = true;

      for (const timer of timers) {
        clearTimeout(timer);
      }

      timers.clear();
    },
  };
};
