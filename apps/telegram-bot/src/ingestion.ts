import {
  HomeGalleryApiError,
  type HomeGalleryClient,
} from '@home-gallery/api-client';
import {
  SUPPORTED_UPLOAD_MIME_TYPES,
  SUPPORTED_VIDEO_UPLOAD_MIME_TYPES,
  type MediaRecord,
  type SupportedUploadMimeType,
  type SupportedVideoUploadMimeType,
  type TelegramContributorRegistration,
  type TelegramContributorStatus,
} from '@home-gallery/shared-types';

import type { ConversionWatcher } from './conversion-watcher.js';
import { safeErrorFields, type BotLogger } from './logger.js';

export interface TelegramUser {
  id: number;
  firstName: string;
  lastName?: string;
  username?: string;
}

export interface TelegramPhoto {
  fileId: string;
  width: number;
  height: number;
  fileSize?: number;
}

export interface TelegramDocument {
  fileId: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

export interface TelegramVideo extends TelegramDocument {
  durationSeconds: number;
}

export interface TelegramMediaMessage {
  chatId: number;
  messageId: number;
  from: TelegramUser;
  photo?: readonly TelegramPhoto[];
  video?: TelegramVideo;
  document?: TelegramDocument;
}

export interface TelegramGateway {
  getFileLink(fileId: string): Promise<URL>;
  deleteMessage(chatId: number, messageId: number): Promise<void>;
  /** Resolves to the ID of the message it sent. */
  reply(chatId: number, messageId: number, text: string): Promise<number>;
}

export interface TelegramIngestionOptions {
  homeGalleryClient: Pick<
    HomeGalleryClient,
    'registerTelegramContributor' | 'uploadMedia'
  >;
  telegram: TelegramGateway;
  conversionWatcher: Pick<ConversionWatcher, 'watch'>;
  /** Aborted when the bot stops, which ends the videos still to be uploaded. */
  stopSignal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
  logger: BotLogger;
  requestTimeoutMs: number;
  maxDownloadBytes: number;
  secrets?: readonly string[];
}

export type TelegramIngestionResult =
  | 'pending'
  | 'rejected'
  | 'unsupported'
  | 'too-large'
  | 'too-long'
  | 'uploaded'
  | 'processing'
  | 'refused'
  | 'interrupted'
  | 'failed';

/**
 * The largest file the Bot API server lets a bot download. It applies to every
 * bot that uses `api.telegram.org` and cannot be raised by configuration.
 */
export const TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES = 20 << 20;

/** The longest video the server accepts. */
const MAX_VIDEO_DURATION_SECONDS = 10 * 60;

export class TelegramDownloadLimitError extends Error {
  constructor(maxDownloadBytes: number) {
    super(`Telegram media exceeds the ${maxDownloadBytes} byte download limit`);
    this.name = 'TelegramDownloadLimitError';
  }
}

type IngestedMimeType = SupportedUploadMimeType | SupportedVideoUploadMimeType;

interface SelectedMedia {
  fileId: string;
  fileName: string;
  mimeType: IngestedMimeType;
  fileSize?: number;
  /** Absent for a document, for which Telegram reports no duration. */
  durationSeconds?: number;
}

const MIME_TYPE_EXTENSIONS: Readonly<Record<IngestedMimeType, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

const videoMimeTypes = new Set<string>(SUPPORTED_VIDEO_UPLOAD_MIME_TYPES);
const supportedMimeTypes = new Set<string>([
  ...SUPPORTED_UPLOAD_MIME_TYPES,
  ...SUPPORTED_VIDEO_UPLOAD_MIME_TYPES,
]);

const normalizeFileName = (
  value: string | undefined,
  fallback: string,
): string => (value?.trim() || fallback).slice(0, 255);

const selectLargestPhoto = (
  photos: readonly TelegramPhoto[],
): TelegramPhoto | undefined =>
  photos.reduce<TelegramPhoto | undefined>((selected, candidate) => {
    if (!selected) {
      return candidate;
    }

    const selectedPixels = selected.width * selected.height;
    const candidatePixels = candidate.width * candidate.height;

    if (candidatePixels !== selectedPixels) {
      return candidatePixels > selectedPixels ? candidate : selected;
    }

    return (candidate.fileSize ?? 0) > (selected.fileSize ?? 0)
      ? candidate
      : selected;
  }, undefined);

const toSupportedMimeType = (
  value: string | undefined,
): IngestedMimeType | undefined => {
  const normalized = value?.trim().toLowerCase();

  return normalized && supportedMimeTypes.has(normalized)
    ? (normalized as IngestedMimeType)
    : undefined;
};

const selectMedia = (
  message: TelegramMediaMessage,
): SelectedMedia | undefined => {
  const photo = selectLargestPhoto(message.photo ?? []);

  if (photo) {
    return {
      fileId: photo.fileId,
      fileName: `telegram-photo-${message.messageId}.jpg`,
      mimeType: 'image/jpeg',
      ...(photo.fileSize === undefined ? {} : { fileSize: photo.fileSize }),
    };
  }

  if (message.video) {
    const { video } = message;
    // Telegram already calls this a video, so the server, which looks at the
    // bytes anyway, is left to judge a type the bot does not know.
    const mimeType = toSupportedMimeType(video.mimeType) ?? 'video/mp4';

    return {
      fileId: video.fileId,
      fileName: normalizeFileName(
        video.fileName,
        `telegram-video-${message.messageId}.${MIME_TYPE_EXTENSIONS[mimeType]}`,
      ),
      mimeType,
      durationSeconds: video.durationSeconds,
      ...(video.fileSize === undefined ? {} : { fileSize: video.fileSize }),
    };
  }

  if (!message.document) {
    return undefined;
  }

  const mimeType = toSupportedMimeType(message.document.mimeType);

  if (!mimeType) {
    return undefined;
  }

  return {
    fileId: message.document.fileId,
    fileName: normalizeFileName(
      message.document.fileName,
      `telegram-document-${message.messageId}.${MIME_TYPE_EXTENSIONS[mimeType]}`,
    ),
    mimeType,
    ...(message.document.fileSize === undefined
      ? {}
      : { fileSize: message.document.fileSize }),
  };
};

const megabytes = new Intl.NumberFormat('en', {
  maximumSignificantDigits: 3,
  // Rounding up would promise a size that is still refused.
  roundingMode: 'trunc',
});

const formatMegabytes = (bytes: number): string =>
  `${megabytes.format(bytes / (1 << 20))} MB`;

const MAX_TELEGRAM_NAME_LENGTH = 128;
const MAX_TELEGRAM_USERNAME_LENGTH = 64;

/** Keeps optional identity fields within the contract the API accepts. */
const identityField = (
  value: string | undefined,
  maxLength: number,
): string | undefined => {
  const trimmed = value?.trim();

  return trimmed ? trimmed.slice(0, maxLength) : undefined;
};

const toRegistration = (
  user: TelegramUser,
): TelegramContributorRegistration => {
  const firstName = identityField(user.firstName, MAX_TELEGRAM_NAME_LENGTH);
  const lastName = identityField(user.lastName, MAX_TELEGRAM_NAME_LENGTH);
  const username = identityField(user.username, MAX_TELEGRAM_USERNAME_LENGTH);

  return {
    telegramUserId: String(user.id),
    ...(firstName === undefined ? {} : { firstName }),
    ...(lastName === undefined ? {} : { lastName }),
    ...(username === undefined ? {} : { username }),
  };
};

const authorName = (user: TelegramUser): string => {
  const displayName = [user.firstName, user.lastName]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' ')
    .trim();

  if (displayName) {
    return displayName;
  }

  return user.username ? `@${user.username}` : `Telegram user ${user.id}`;
};

export const withTimeout = async <Value>(
  operation: () => Promise<Value>,
  timeoutMs: number,
  operationName: string,
  stopSignal?: AbortSignal,
): Promise<Value> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onStop: (() => void) | undefined;

  stopSignal?.throwIfAborted();

  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        onStop = () => reject(stopSignal?.reason);
        stopSignal?.addEventListener('abort', onStop, { once: true });
      }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`${operationName} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }

    if (onStop) {
      stopSignal?.removeEventListener('abort', onStop);
    }
  }
};

/** Runs tasks one after another, whether or not the previous one succeeded. */
const createSequentialQueue = () => {
  let last: Promise<unknown> = Promise.resolve();

  return <Value>(task: () => Promise<Value>): Promise<Value> => {
    const result = last.then(task);
    last = result.catch(() => undefined);
    return result;
  };
};

/**
 * Reads Telegram media without allowing an absent or dishonest Content-Length
 * header to make the bot buffer an unbounded response in memory.
 */
const readDownloadedMedia = async (
  response: Response,
  maxDownloadBytes: number,
): Promise<ArrayBuffer> => {
  const contentLength = response.headers.get('content-length');

  if (contentLength !== null) {
    const declaredLength = Number(contentLength);

    if (Number.isFinite(declaredLength) && declaredLength > maxDownloadBytes) {
      await response.body?.cancel();
      throw new TelegramDownloadLimitError(maxDownloadBytes);
    }
  }

  if (response.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      receivedBytes += value.byteLength;

      if (receivedBytes > maxDownloadBytes) {
        await reader.cancel();
        throw new TelegramDownloadLimitError(maxDownloadBytes);
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
};

/** Waits a limited time for a reply, and logs one that does not get through. */
const awaitReply = async (
  options: TelegramIngestionOptions,
  message: TelegramMediaMessage,
  reply: Promise<number>,
): Promise<void> => {
  try {
    await withTimeout(() => reply, options.requestTimeoutMs, 'Telegram reply');
  } catch (error) {
    options.logger.warn(
      {
        userId: message.from.id,
        messageId: message.messageId,
        ...safeErrorFields(error, options.secrets ?? []),
      },
      'Could not send a Telegram status reply',
    );
  }
};

const attemptReply = (
  options: TelegramIngestionOptions,
  message: TelegramMediaMessage,
  text: string,
): Promise<void> =>
  awaitReply(
    options,
    message,
    options.telegram.reply(message.chatId, message.messageId, text),
  );

/** What to answer when the server refuses a video because of the file itself. */
const videoRefusalReply = (error: unknown): string | undefined => {
  if (!(error instanceof HomeGalleryApiError)) {
    return undefined;
  }

  if (error.status === 413) {
    return 'This video is larger than the gallery accepts. Your original message was kept; send a shorter or smaller copy.';
  }

  // Without a body the message only names the status, which helps nobody.
  if ((error.status === 415 || error.status === 422) && error.body) {
    return `The gallery did not accept this video: ${error.message}. Your original message was kept.`;
  }

  return undefined;
};

export const createTelegramIngestionHandler = (
  options: TelegramIngestionOptions,
): ((message: TelegramMediaMessage) => Promise<TelegramIngestionResult>) => {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const maxFileBytes = Math.min(
    TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES,
    options.maxDownloadBytes,
  );
  // Telegraf handles a whole batch of messages at the same time, and every
  // transfer holds its file in memory. Videos are large, so they take turns.
  const enqueueVideo = createSequentialQueue();

  return async (message) => {
    const logContext = {
      userId: message.from.id,
      messageId: message.messageId,
      chatId: message.chatId,
    };

    let status: TelegramContributorStatus;

    // Registering first means an unknown contributor becomes a reviewable
    // access request without the bot looking up or downloading anything.
    try {
      const contributor = await withTimeout(
        () =>
          options.homeGalleryClient.registerTelegramContributor(
            toRegistration(message.from),
          ),
        options.requestTimeoutMs,
        'Home Gallery contributor registration',
      );
      status = contributor.status;
    } catch (error) {
      options.logger.error(
        {
          ...logContext,
          ...safeErrorFields(error, options.secrets ?? []),
        },
        'Could not register the Telegram contributor; the message was retained',
      );
      await attemptReply(
        options,
        message,
        'The gallery could not be reached. Your original message was kept so it can be retried.',
      );
      return 'failed';
    }

    if (status !== 'approved') {
      options.logger.info(
        { ...logContext, status },
        'Ignored media from a contributor without approval',
      );
      await attemptReply(
        options,
        message,
        status === 'pending'
          ? 'Your access request is waiting for the gallery administrator. You can send photos and videos once it is approved.'
          : 'You are not authorized to upload media to this gallery.',
      );
      return status === 'pending' ? 'pending' : 'rejected';
    }

    const selectedMedia = selectMedia(message);

    if (!selectedMedia) {
      options.logger.info(logContext, 'Rejected unsupported Telegram media');
      await attemptReply(
        options,
        message,
        'Send a JPEG, PNG, WebP, HEIC, or HEIF image, or an MP4 or MOV video, to add it to the gallery.',
      );
      return 'unsupported';
    }

    // Telegram may omit the size; the download is then bounded while streaming.
    if (
      selectedMedia.fileSize !== undefined &&
      selectedMedia.fileSize > maxFileBytes
    ) {
      options.logger.info(
        { ...logContext, fileSize: selectedMedia.fileSize, maxFileBytes },
        'Rejected Telegram media above the download limit',
      );
      await attemptReply(
        options,
        message,
        `This file is too large. The gallery accepts images and videos from Telegram up to ${formatMegabytes(maxFileBytes)}.`,
      );
      return 'too-large';
    }

    if (
      selectedMedia.durationSeconds !== undefined &&
      selectedMedia.durationSeconds > MAX_VIDEO_DURATION_SECONDS
    ) {
      options.logger.info(
        { ...logContext, durationSeconds: selectedMedia.durationSeconds },
        'Rejected a Telegram video above the duration limit',
      );
      await attemptReply(
        options,
        message,
        `This video is too long. The gallery accepts videos up to ${MAX_VIDEO_DURATION_SECONDS / 60} minutes.`,
      );
      return 'too-long';
    }

    const isVideo = videoMimeTypes.has(selectedMedia.mimeType);
    // Telegraf confirms a batch only once all its handlers have finished, and
    // Telegram delivers an unconfirmed one again after a restart. Videos that
    // wait for their turn could take longer than a stopping bot is given.
    const stopSignal = isVideo ? options.stopSignal : undefined;
    let uploadStarted = false;
    const transfer = async (): Promise<MediaRecord> => {
      const fileUrl = await withTimeout(
        () => options.telegram.getFileLink(selectedMedia.fileId),
        options.requestTimeoutMs,
        'Telegram file lookup',
        stopSignal,
      );
      const response = await withTimeout(
        () => {
          const timeoutSignal = AbortSignal.timeout(options.requestTimeoutMs);

          return fetchImplementation(fileUrl, {
            signal: stopSignal
              ? AbortSignal.any([timeoutSignal, stopSignal])
              : timeoutSignal,
          });
        },
        options.requestTimeoutMs,
        'Telegram file download',
        stopSignal,
      );

      if (!response.ok) {
        throw new Error(
          `Telegram file download failed with status ${response.status}`,
        );
      }

      const bytes = await withTimeout(
        () => readDownloadedMedia(response, options.maxDownloadBytes),
        options.requestTimeoutMs,
        'Telegram file read',
        stopSignal,
      );
      stopSignal?.throwIfAborted();
      const file = new Blob([bytes], { type: selectedMedia.mimeType });

      // From here on the server may store the file whatever the bot does, so a
      // stopping bot waits for the answer. Asking for the video again could
      // otherwise put it in the gallery twice.
      uploadStarted = true;
      return withTimeout(
        () =>
          options.homeGalleryClient.uploadMedia({
            file,
            originalFilename: selectedMedia.fileName,
            source: 'telegram',
            sourceId: String(message.from.id),
            authorName: authorName(message.from),
          }),
        options.requestTimeoutMs,
        'Home Gallery upload',
      );
    };

    try {
      const record = await (isVideo ? enqueueVideo(transfer) : transfer());

      // Only a stored and converted file replaces the message. Telegraf asks for
      // more updates only once every handler of a batch has finished, so waiting
      // for the conversion here would hold up every other contributor.
      if (record.status !== 'ready') {
        const processingReply = options.telegram.reply(
          message.chatId,
          message.messageId,
          'Your video is being processed. Both messages disappear once it is in the gallery.',
        );
        await awaitReply(options, message, processingReply);
        options.conversionWatcher.watch({
          mediaId: record.id,
          chatId: message.chatId,
          messageId: message.messageId,
          processingReply: processingReply.catch(() => undefined),
        });
        options.logger.info(
          { ...logContext, mediaId: record.id },
          'Uploaded a Telegram video that is being converted',
        );
        return 'processing';
      }

      await withTimeout(
        () => options.telegram.deleteMessage(message.chatId, message.messageId),
        options.requestTimeoutMs,
        'Telegram message deletion',
      );

      options.logger.info(logContext, 'Uploaded Telegram media');
      return 'uploaded';
    } catch (error) {
      if (stopSignal?.aborted && !uploadStarted) {
        options.logger.info(
          logContext,
          'The bot stopped before it uploaded a Telegram video; the source message was retained',
        );
        await attemptReply(
          options,
          message,
          'The bot was stopped before it could add this video to the gallery. Send it again in a few minutes.',
        );
        return 'interrupted';
      }

      const refusal = isVideo ? videoRefusalReply(error) : undefined;

      if (refusal !== undefined) {
        options.logger.info(
          { ...logContext, ...safeErrorFields(error, options.secrets ?? []) },
          'The gallery refused a Telegram video; the source message was retained',
        );
        await attemptReply(options, message, refusal);
        return 'refused';
      }

      options.logger.error(
        {
          ...logContext,
          ...safeErrorFields(error, options.secrets ?? []),
        },
        'Telegram media ingestion failed; the source message was retained',
      );
      await attemptReply(
        options,
        message,
        'The upload failed. Your original message was kept so it can be retried.',
      );
      return 'failed';
    }
  };
};
