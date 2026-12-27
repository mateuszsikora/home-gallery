import { createHomeGalleryClient } from '@home-gallery/api-client';
import type { TelegramBotConfig } from '@home-gallery/config';
import { Telegraf } from 'telegraf';
import { message } from 'telegraf/filters';

import { createConversionWatcher } from './conversion-watcher.js';
import {
  createTelegramIngestionHandler,
  type TelegramDocument,
  type TelegramGateway,
  type TelegramMediaMessage,
  type TelegramUser,
} from './ingestion.js';
import {
  createConsoleLogger,
  safeErrorFields,
  type BotLogger,
} from './logger.js';

export interface RunningTelegramBot {
  launch(onReady?: () => void): Promise<void>;
  stop(reason?: string): void;
}

const timeoutFetch =
  (timeoutMs: number): typeof globalThis.fetch =>
  async (input, init = {}) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    return globalThis.fetch(input, { ...init, signal });
  };

/** Telegraf reports an absent optional identity field as `undefined`. */
const toSender = (from: {
  id: number;
  first_name: string;
  last_name?: string | undefined;
  username?: string | undefined;
}): TelegramUser => ({
  id: from.id,
  firstName: from.first_name,
  ...(from.last_name ? { lastName: from.last_name } : {}),
  ...(from.username ? { username: from.username } : {}),
});

const toFile = (file: {
  file_id: string;
  file_name?: string | undefined;
  mime_type?: string | undefined;
  file_size?: number | undefined;
}): TelegramDocument => ({
  fileId: file.file_id,
  ...(file.file_name ? { fileName: file.file_name } : {}),
  ...(file.mime_type ? { mimeType: file.mime_type } : {}),
  ...(file.file_size === undefined ? {} : { fileSize: file.file_size }),
});

/** The most updates Telegram returns at once, which Telegraf does not change. */
const MAX_BATCH_UPDATES = 100;

export const createTelegramBot = (
  config: TelegramBotConfig,
  logger: BotLogger = createConsoleLogger(),
): RunningTelegramBot => {
  const bot = new Telegraf(config.botToken, {
    // Ingestion performs up to seven bounded operations, including contributor
    // registration and a failure reply. Four of them move the file, and a video
    // may first wait for those of every other video in its batch. Keep
    // Telegraf's outer deadline above those inner limits so it never abandons a
    // handler that is still waiting or completing its cleanup path.
    handlerTimeout:
      config.requestTimeoutMs * (3 + 4 * MAX_BATCH_UPDATES) + 1_000,
  });
  const secrets = [config.botToken, config.ingestionToken];
  const homeGalleryClient = createHomeGalleryClient({
    baseUrl: config.apiUrl,
    token: config.ingestionToken,
    fetch: timeoutFetch(config.requestTimeoutMs),
  });
  const telegram: TelegramGateway = {
    getFileLink: (fileId) => bot.telegram.getFileLink(fileId),
    deleteMessage: async (chatId, messageId) => {
      await bot.telegram.deleteMessage(chatId, messageId);
    },
    reply: async (chatId, messageId, text) => {
      const sent = await bot.telegram.sendMessage(chatId, text, {
        reply_parameters: {
          message_id: messageId,
          // The contributor may have deleted the message in the meantime.
          allow_sending_without_reply: true,
        },
      });
      return sent.message_id;
    },
  };
  const conversionWatcher = createConversionWatcher({
    homeGalleryClient,
    telegram,
    logger,
    requestTimeoutMs: config.requestTimeoutMs,
    secrets,
  });
  const stopping = new AbortController();
  const ingestionHandler = createTelegramIngestionHandler({
    homeGalleryClient,
    telegram,
    conversionWatcher,
    stopSignal: stopping.signal,
    fetch: timeoutFetch(config.requestTimeoutMs),
    logger,
    requestTimeoutMs: config.requestTimeoutMs,
    maxDownloadBytes: config.maxDownloadBytes,
    secrets,
  });

  bot.on(message('photo'), async (context) => {
    const incoming: TelegramMediaMessage = {
      chatId: context.chat.id,
      messageId: context.message.message_id,
      from: toSender(context.from),
      photo: context.message.photo.map((photo) => ({
        fileId: photo.file_id,
        width: photo.width,
        height: photo.height,
        ...(photo.file_size === undefined ? {} : { fileSize: photo.file_size }),
      })),
    };

    await ingestionHandler(incoming);
  });

  bot.on(message('video'), async (context) => {
    const { video } = context.message;

    await ingestionHandler({
      chatId: context.chat.id,
      messageId: context.message.message_id,
      from: toSender(context.from),
      video: { ...toFile(video), durationSeconds: video.duration },
    });
  });

  // None of these carry media the gallery accepts, so they are passed on without
  // any: the handler registers the access request and answers with its current
  // state, or with the accepted types once the contributor is approved.
  // The kinds are listed one by one because a catch-all `message` handler would
  // also answer service messages, such as a pinned message or a new chat member.
  // This has to come before the document handler: Telegram also sends a GIF as a
  // document, often an MP4 one that would pass for a video there.
  bot.on(
    [
      message('animation'),
      message('text'),
      message('video_note'),
      message('voice'),
      message('audio'),
      message('sticker'),
    ],
    async (context) => {
      await ingestionHandler({
        chatId: context.chat.id,
        messageId: context.message.message_id,
        from: toSender(context.from),
      });
    },
  );

  bot.on(message('document'), async (context) => {
    await ingestionHandler({
      chatId: context.chat.id,
      messageId: context.message.message_id,
      from: toSender(context.from),
      document: toFile(context.message.document),
    });
  });

  bot.catch((error, context) => {
    logger.error(
      {
        updateId: context.update.update_id,
        ...safeErrorFields(error, secrets),
      },
      'Unhandled Telegram update error',
    );
  });

  return {
    launch: async (onReady) => {
      try {
        await bot.launch({ allowedUpdates: ['message'] }, () => {
          onReady?.();
          logger.info({}, 'Telegram bot started');
        });
      } catch (error) {
        // A watcher left running would keep a bot that no longer receives
        // anything alive, and the container would not restart it.
        conversionWatcher.stop();
        throw error;
      }
    },
    stop: (reason) => {
      // First, because Telegraf throws when it is not polling yet.
      conversionWatcher.stop();
      stopping.abort();
      bot.stop(reason);
      logger.info(reason ? { reason } : {}, 'Telegram bot stopped');
    },
  };
};
