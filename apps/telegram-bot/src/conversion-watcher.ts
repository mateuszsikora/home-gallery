import {
  HomeGalleryApiError,
  type HomeGalleryClient,
} from '@home-gallery/api-client';
import type {
  MediaFailureCode,
  MediaId,
  MediaStatusResponse,
} from '@home-gallery/shared-types';

import { withTimeout, type TelegramGateway } from './ingestion.js';
import { safeErrorFields, type BotLogger } from './logger.js';

export const CONVERSION_POLL_INTERVAL_MS = 5_000;

export interface WatchedConversion {
  mediaId: MediaId;
  chatId: number;
  /** The contributor's message with the video. */
  messageId: number;
  /** Absent when the reply could not be sent. */
  processingReplyId?: number;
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

const KEPT_MESSAGE = 'Your original message was kept.';

const FAILURE_REPLIES: Readonly<Record<MediaFailureCode, string>> = {
  unreadable: `The gallery could not decode this video. Export it as a new MP4 file and send that instead. ${KEPT_MESSAGE}`,
  timeout: `The gallery gave up on this video because its conversion stopped making progress. Send a shorter or smaller copy. ${KEPT_MESSAGE}`,
  interrupted: `The gallery was interrupted too many times while converting this video. Send a smaller copy. ${KEPT_MESSAGE}`,
  internal: `The gallery could not convert this video because of a problem on the server. Ask the gallery administrator to check it, then send the video again. ${KEPT_MESSAGE}`,
};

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

  const attempt = async (
    conversion: WatchedConversion,
    operation: () => Promise<unknown>,
    operationName: string,
    failureMessage: string,
  ): Promise<void> => {
    try {
      await withTimeout(operation, options.requestTimeoutMs, operationName);
    } catch (error) {
      options.logger.warn(
        {
          ...logContext(conversion),
          ...safeErrorFields(error, options.secrets ?? []),
        },
        failureMessage,
      );
    }
  };

  const finish = async (
    conversion: WatchedConversion,
    outcome: ConversionOutcome,
  ): Promise<void> => {
    const { chatId, messageId, processingReplyId } = conversion;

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
      await attempt(
        conversion,
        () => options.telegram.deleteMessage(chatId, messageId),
        'Telegram message deletion',
        'Could not delete the Telegram message of a converted video',
      );
    }

    if (outcome.status === 'failed') {
      await attempt(
        conversion,
        () =>
          options.telegram.reply(
            chatId,
            messageId,
            FAILURE_REPLIES[outcome.failureCode],
          ),
        'Telegram reply',
        'Could not report a failed video conversion',
      );
    }

    if (processingReplyId !== undefined) {
      await attempt(
        conversion,
        () => options.telegram.deleteMessage(chatId, processingReplyId),
        'Telegram message deletion',
        'Could not delete the processing reply of a video',
      );
    }
  };

  const schedule = (conversion: WatchedConversion, failing: boolean): void => {
    if (stopped) {
      return;
    }

    const timer = setTimeout(() => {
      timers.delete(timer);
      void poll(conversion, failing);
    }, CONVERSION_POLL_INTERVAL_MS);
    timers.add(timer);
  };

  /** `failing` says that the previous poll failed and has been logged. */
  const poll = async (
    conversion: WatchedConversion,
    failing: boolean,
  ): Promise<void> => {
    let outcome: ConversionOutcome | undefined;
    let failed = false;

    try {
      outcome = toOutcome(
        await withTimeout(
          () => options.homeGalleryClient.getMediaStatus(conversion.mediaId),
          options.requestTimeoutMs,
          'Home Gallery media status',
        ),
      );
    } catch (error) {
      if (error instanceof HomeGalleryApiError && error.status === 404) {
        outcome = { status: 'deleted' };
      } else {
        failed = true;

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
      }
    }

    if (stopped) {
      return;
    }

    if (outcome) {
      await finish(conversion, outcome);
    } else {
      schedule(conversion, failed);
    }
  };

  return {
    watch: (conversion) => schedule(conversion, false),
    stop: () => {
      stopped = true;

      for (const timer of timers) {
        clearTimeout(timer);
      }

      timers.clear();
    },
  };
};
