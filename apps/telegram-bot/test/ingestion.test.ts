import {
  HomeGalleryApiError,
  type UploadMediaInput,
} from '@home-gallery/api-client';
import {
  createApiErrorBody,
  SUPPORTED_UPLOAD_MIME_TYPES,
  SUPPORTED_VIDEO_UPLOAD_MIME_TYPES,
  type ApiErrorCode,
  type MediaRecord,
  type TelegramContributor,
  type TelegramContributorStatus,
} from '@home-gallery/shared-types';
import { describe, expect, it, vi } from 'vitest';

import type { WatchedConversion } from '../src/conversion-watcher.js';
import {
  createTelegramIngestionHandler,
  type TelegramGateway,
  type TelegramMediaMessage,
  type TelegramVideo,
} from '../src/ingestion.js';
import type { BotLogger, LogFields } from '../src/logger.js';

const MEDIA_RECORD: MediaRecord = {
  id: '70f16fba-e1c2-40c6-a8c8-9f1acbe4155d',
  storedFilename: '70f16fba-e1c2-40c6-a8c8-9f1acbe4155d.webp',
  originalFilename: 'telegram-photo-42.jpg',
  mediaType: 'image',
  mimeType: 'image/webp',
  status: 'ready',
  uploadedAt: '2026-07-31T10:15:30.000Z',
  source: 'telegram',
  sourceId: '123',
  authorName: 'Ada Lovelace',
  enabled: true,
  sortOrder: 0,
  width: 1600,
  height: 900,
};

const VIDEO_RECORD: MediaRecord = {
  ...MEDIA_RECORD,
  storedFilename: `${MEDIA_RECORD.id}.mp4`,
  originalFilename: 'telegram-video-42.mp4',
  mediaType: 'video',
  mimeType: 'video/mp4',
  status: 'processing',
  durationMs: 3_000,
};

const CONTRIBUTOR: TelegramContributor = {
  telegramUserId: '123',
  status: 'approved',
  firstName: 'Ada',
  lastName: 'Lovelace',
  username: 'ada',
  requestedAt: '2026-07-31T09:00:00.000Z',
  updatedAt: '2026-07-31T09:30:00.000Z',
};

const PHOTO_MESSAGE: TelegramMediaMessage = {
  chatId: -100987,
  messageId: 42,
  from: {
    id: 123,
    firstName: 'Ada',
    lastName: 'Lovelace',
    username: 'ada',
  },
  photo: [
    { fileId: 'medium', width: 800, height: 600, fileSize: 500 },
    { fileId: 'small', width: 320, height: 240, fileSize: 100 },
    { fileId: 'large', width: 1600, height: 1200, fileSize: 1_000 },
  ],
};

const TELEGRAM_LIMIT_BYTES = 20_971_520;

const jpegDocument = (fileSize?: number): TelegramMediaMessage => ({
  chatId: PHOTO_MESSAGE.chatId,
  messageId: PHOTO_MESSAGE.messageId,
  from: PHOTO_MESSAGE.from,
  document: {
    fileId: 'jpeg-file',
    fileName: 'holiday.jpg',
    mimeType: 'image/jpeg',
    ...(fileSize === undefined ? {} : { fileSize }),
  },
});

const videoMessage = (
  video: Partial<TelegramVideo> = {},
): TelegramMediaMessage => ({
  chatId: PHOTO_MESSAGE.chatId,
  messageId: PHOTO_MESSAGE.messageId,
  from: PHOTO_MESSAGE.from,
  video: {
    fileId: 'video-file',
    mimeType: 'video/mp4',
    durationSeconds: 3,
    ...video,
  },
});

interface LogEntry {
  level: 'error' | 'info' | 'warn';
  fields: LogFields;
  message: string;
}

const createHarness = (
  status: TelegramContributorStatus = 'approved',
  maxDownloadBytes = 1_024,
  stopSignal?: AbortSignal,
) => {
  const calls: string[] = [];
  const logs: LogEntry[] = [];
  const uploadMedia = vi.fn(async (_input: UploadMediaInput) => {
    void _input;
    calls.push('upload');
    return MEDIA_RECORD;
  });
  const registerTelegramContributor = vi.fn(async () => {
    calls.push('register');
    return { ...CONTRIBUTOR, status };
  });
  const getFileLink = vi.fn(async (fileId: string) => {
    calls.push(`lookup:${fileId}`);
    return new URL(`https://telegram.example.test/files/${fileId}`);
  });
  const deleteMessage = vi.fn(async () => {
    calls.push('delete');
  });
  const reply = vi.fn(async () => {
    calls.push('reply');
    return 43;
  });
  const conversionWatcher = {
    watch: vi.fn((_conversion: WatchedConversion) => {
      void _conversion;
      calls.push('watch');
    }),
  };
  const telegram: TelegramGateway = { getFileLink, deleteMessage, reply };
  const fetchMock = vi.fn(async () => {
    calls.push('download');
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  });
  const logger: BotLogger = {
    info: (fields, message) => logs.push({ level: 'info', fields, message }),
    warn: (fields, message) => logs.push({ level: 'warn', fields, message }),
    error: (fields, message) => logs.push({ level: 'error', fields, message }),
  };

  const handler = createTelegramIngestionHandler({
    homeGalleryClient: { registerTelegramContributor, uploadMedia },
    telegram,
    conversionWatcher,
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    logger,
    requestTimeoutMs: 100,
    maxDownloadBytes,
    ...(stopSignal === undefined ? {} : { stopSignal }),
  });

  return {
    calls,
    logs,
    registerTelegramContributor,
    uploadMedia,
    getFileLink,
    deleteMessage,
    reply,
    fetchMock,
    logger,
    telegram,
    conversionWatcher,
    handler,
  };
};

describe('Telegram media ingestion', () => {
  it('records first contact as a pending request without looking up or downloading media', async () => {
    const harness = createHarness('pending');

    const result = await harness.handler({
      ...PHOTO_MESSAGE,
      from: { id: 999, firstName: 'Grace', username: 'grace' },
    });

    expect(result).toBe('pending');
    expect(harness.registerTelegramContributor).toHaveBeenCalledExactlyOnceWith(
      {
        telegramUserId: '999',
        firstName: 'Grace',
        username: 'grace',
      },
    );
    expect(harness.getFileLink).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it('keeps blocking a rejected contributor', async () => {
    const harness = createHarness('rejected');

    const result = await harness.handler(PHOTO_MESSAGE);

    expect(result).toBe('rejected');
    expect(harness.calls).toEqual(['register', 'reply']);
    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
  });

  it('registers a contributor that sends no media at all', async () => {
    const harness = createHarness('pending');

    const result = await harness.handler({
      chatId: PHOTO_MESSAGE.chatId,
      messageId: PHOTO_MESSAGE.messageId,
      from: PHOTO_MESSAGE.from,
    });

    expect(result).toBe('pending');
    expect(harness.registerTelegramContributor).toHaveBeenCalledOnce();
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it('retains the message when the contributor cannot be registered', async () => {
    const harness = createHarness();
    harness.registerTelegramContributor.mockRejectedValueOnce(
      new Error('API unavailable'),
    );

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('failed');

    expect(harness.getFileLink).not.toHaveBeenCalled();
    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message:
          'Could not register the Telegram contributor; the message was retained',
        fields: expect.objectContaining({ errorMessage: 'API unavailable' }),
      }),
    );
  });

  it('selects the highest-quality photo, uploads attribution, then deletes exactly once', async () => {
    const harness = createHarness();

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('uploaded');

    expect(harness.getFileLink).toHaveBeenCalledWith('large');
    expect(harness.uploadMedia).toHaveBeenCalledOnce();
    const upload = harness.uploadMedia.mock.calls[0]?.[0];
    expect(upload).toMatchObject({
      originalFilename: 'telegram-photo-42.jpg',
      source: 'telegram',
      sourceId: '123',
      authorName: 'Ada Lovelace',
    });
    expect(upload?.file).toBeInstanceOf(Blob);
    expect(upload?.file.type).toBe('image/jpeg');
    expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(-100987, 42);
    expect(harness.calls).toEqual([
      'register',
      'lookup:large',
      'download',
      'upload',
      'delete',
    ]);
  });

  it.each(SUPPORTED_UPLOAD_MIME_TYPES)(
    'accepts a %s image document',
    async (mimeType) => {
      const harness = createHarness();
      const message: TelegramMediaMessage = {
        chatId: PHOTO_MESSAGE.chatId,
        messageId: PHOTO_MESSAGE.messageId,
        from: PHOTO_MESSAGE.from,
        document: {
          fileId: `document-${mimeType}`,
          fileName: 'family-photo',
          mimeType,
        },
      };

      await expect(harness.handler(message)).resolves.toBe('uploaded');

      expect(harness.uploadMedia.mock.calls[0]?.[0].file.type).toBe(mimeType);
      expect(harness.deleteMessage).toHaveBeenCalledOnce();
    },
  );

  it('rejects an unsupported document without downloading it', async () => {
    const harness = createHarness();
    const result = await harness.handler({
      chatId: PHOTO_MESSAGE.chatId,
      messageId: PHOTO_MESSAGE.messageId,
      from: PHOTO_MESSAGE.from,
      document: {
        fileId: 'pdf-file',
        fileName: 'notes.pdf',
        mimeType: 'application/pdf',
      },
    });

    expect(result).toBe('unsupported');
    expect(harness.getFileLink).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'the Telegram limit when the configured one is higher',
      maxDownloadBytes: 25 * 1024 * 1024,
      fileSize: 21 * 1024 * 1024,
      limit: '20 MB',
    },
    {
      name: 'the Telegram limit by a single byte',
      maxDownloadBytes: 25 * 1024 * 1024,
      fileSize: TELEGRAM_LIMIT_BYTES + 1,
      limit: '20 MB',
    },
    {
      name: 'a lower configured limit',
      maxDownloadBytes: 5 * 1024 * 1024,
      fileSize: 6 * 1024 * 1024,
      limit: '5 MB',
    },
    {
      name: 'a fractional configured limit, which is not rounded up',
      maxDownloadBytes: 1_999_999,
      fileSize: 2_000_000,
      limit: '1.9 MB',
    },
    {
      name: 'the smallest configurable limit',
      maxDownloadBytes: 1_024,
      fileSize: 1_025,
      limit: '0.000976 MB',
    },
  ])(
    'refuses a document above $name',
    async ({ maxDownloadBytes, fileSize, limit }) => {
      const harness = createHarness('approved', maxDownloadBytes);

      await expect(harness.handler(jpegDocument(fileSize))).resolves.toBe(
        'too-large',
      );

      expect(harness.calls).toEqual(['register', 'reply']);
      expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
        PHOTO_MESSAGE.chatId,
        PHOTO_MESSAGE.messageId,
        expect.stringMatching(
          new RegExp(`too large.* ${limit.replace('.', '\\.')}\\.$`),
        ),
      );
      expect(harness.logs).toContainEqual(
        expect.objectContaining({
          level: 'info',
          message: 'Rejected Telegram media above the download limit',
        }),
      );
    },
  );

  it('refuses an oversized photo', async () => {
    const harness = createHarness();

    await expect(
      harness.handler({
        ...PHOTO_MESSAGE,
        photo: [{ fileId: 'huge', width: 10, height: 10, fileSize: 1_025 }],
      }),
    ).resolves.toBe('too-large');

    expect(harness.calls).toEqual(['register', 'reply']);
  });

  it.each([
    { name: 'exactly at the limit', fileSize: TELEGRAM_LIMIT_BYTES },
    { name: 'of unknown size', fileSize: undefined },
  ])('downloads a document $name', async ({ fileSize }) => {
    const harness = createHarness('approved', 25 * 1024 * 1024);

    await expect(harness.handler(jpegDocument(fileSize))).resolves.toBe(
      'uploaded',
    );

    expect(harness.getFileLink).toHaveBeenCalledOnce();
  });

  it.each(['pending', 'rejected'] as const)(
    'does not mention the size limit to a %s contributor',
    async (status) => {
      const harness = createHarness(status);

      await expect(harness.handler(jpegDocument(1_025))).resolves.toBe(status);

      expect(harness.calls).toEqual(['register', 'reply']);
      expect(harness.reply).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.stringContaining('too large'),
      );
    },
  );

  it('reports an oversized unsupported document as unsupported', async () => {
    const harness = createHarness();

    await expect(
      harness.handler({
        ...jpegDocument(),
        document: {
          fileId: 'pdf-file',
          mimeType: 'application/pdf',
          fileSize: 1_025,
        },
      }),
    ).resolves.toBe('unsupported');
  });

  it('retains the source message and reports a useful failure when upload fails', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockRejectedValueOnce(new Error('API unavailable'));

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('failed');

    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
    expect(harness.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message:
          'Telegram media ingestion failed; the source message was retained',
        fields: expect.objectContaining({ errorMessage: 'API unavailable' }),
      }),
    );
  });

  it('retains the source message when the Telegram download fails', async () => {
    const harness = createHarness();
    harness.fetchMock.mockResolvedValueOnce(
      new Response('unavailable', { status: 503 }),
    );

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('failed');

    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it('times out a stalled Home Gallery upload and retains the message', async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.uploadMedia.mockImplementationOnce(
      () => new Promise<MediaRecord>(() => undefined),
    );
    const handler = createTelegramIngestionHandler({
      homeGalleryClient: {
        registerTelegramContributor: harness.registerTelegramContributor,
        uploadMedia: harness.uploadMedia,
      },
      telegram: harness.telegram,
      conversionWatcher: harness.conversionWatcher,
      fetch: harness.fetchMock as unknown as typeof globalThis.fetch,
      logger: harness.logger,
      requestTimeoutMs: 1_000,
      maxDownloadBytes: 1_024,
    });

    const result = handler(PHOTO_MESSAGE);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toBe('failed');
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('times out a stalled Telegram API operation and retains the message', async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.getFileLink.mockImplementationOnce(
      () => new Promise<URL>(() => undefined),
    );
    const handler = createTelegramIngestionHandler({
      homeGalleryClient: {
        registerTelegramContributor: harness.registerTelegramContributor,
        uploadMedia: harness.uploadMedia,
      },
      telegram: harness.telegram,
      conversionWatcher: harness.conversionWatcher,
      fetch: harness.fetchMock as unknown as typeof globalThis.fetch,
      logger: harness.logger,
      requestTimeoutMs: 1_000,
      maxDownloadBytes: 1_024,
    });

    const result = handler(PHOTO_MESSAGE);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toBe('failed');
    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('redacts the bot and API tokens from failure logs', async () => {
    const harness = createHarness();
    const botToken = '123456789:super-secret-bot-token';
    const apiToken = 'super-secret-home-gallery-api-token';
    harness.uploadMedia.mockRejectedValueOnce(
      new Error(`Request ${botToken} failed with Bearer ${apiToken}`),
    );
    const handler = createTelegramIngestionHandler({
      homeGalleryClient: {
        registerTelegramContributor: harness.registerTelegramContributor,
        uploadMedia: harness.uploadMedia,
      },
      telegram: harness.telegram,
      conversionWatcher: harness.conversionWatcher,
      fetch: harness.fetchMock as unknown as typeof globalThis.fetch,
      logger: harness.logger,
      requestTimeoutMs: 100,
      maxDownloadBytes: 1_024,
      secrets: [botToken, apiToken],
    });

    await handler(PHOTO_MESSAGE);

    const output = JSON.stringify(harness.logs);
    expect(output).not.toContain(botToken);
    expect(output).not.toContain(apiToken);
    expect(output).toContain('[REDACTED]');
  });

  it('rejects a Telegram response whose declared size exceeds the limit', async () => {
    const harness = createHarness();
    harness.fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-length': '2048' },
      }),
    );

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('failed');

    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it('stops reading a Telegram response that streams beyond the limit', async () => {
    const harness = createHarness();
    harness.fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(1_025)),
    );

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('failed');

    expect(harness.uploadMedia).not.toHaveBeenCalled();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.logs).toContainEqual(
      expect.objectContaining({
        fields: expect.objectContaining({
          errorName: 'TelegramDownloadLimitError',
        }),
      }),
    );
  });
});

describe('Telegram video ingestion', () => {
  it('uploads a video, says so once, and leaves the message to the watcher', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);

    await expect(harness.handler(videoMessage())).resolves.toBe('processing');

    expect(harness.uploadMedia.mock.calls[0]?.[0]).toMatchObject({
      originalFilename: 'telegram-video-42.mp4',
      source: 'telegram',
      sourceId: '123',
      authorName: 'Ada Lovelace',
    });
    expect(harness.uploadMedia.mock.calls[0]?.[0].file.type).toBe('video/mp4');
    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      PHOTO_MESSAGE.chatId,
      42,
      expect.stringContaining('being processed'),
    );
    expect(harness.conversionWatcher.watch).toHaveBeenCalledExactlyOnceWith({
      mediaId: VIDEO_RECORD.id,
      chatId: PHOTO_MESSAGE.chatId,
      messageId: 42,
      processingReply: expect.any(Promise),
    });
    await expect(
      harness.conversionWatcher.watch.mock.calls[0]?.[0].processingReply,
    ).resolves.toBe(43);
    expect(harness.deleteMessage).not.toHaveBeenCalled();
  });

  it('watches a video even when the processing reply cannot be sent', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);
    harness.reply.mockRejectedValueOnce(new Error('unavailable'));

    await expect(harness.handler(videoMessage())).resolves.toBe('processing');

    expect(harness.reply).toHaveBeenCalledOnce();
    await expect(
      harness.conversionWatcher.watch.mock.calls[0]?.[0].processingReply,
    ).resolves.toBeUndefined();
  });

  it('hands over a processing reply that Telegram accepts too late', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);
    let accept = (): void => undefined;
    harness.reply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = () => resolve(43);
        }),
    );

    // The harness waits 100 ms for the reply and then finishes the handler.
    await expect(harness.handler(videoMessage())).resolves.toBe('processing');
    accept();

    await expect(
      harness.conversionWatcher.watch.mock.calls[0]?.[0].processingReply,
    ).resolves.toBe(43);
  });

  it.each(SUPPORTED_VIDEO_UPLOAD_MIME_TYPES)(
    'accepts a %s document and names one without a filename',
    async (mimeType) => {
      const harness = createHarness();
      harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);

      await expect(
        harness.handler({
          ...jpegDocument(),
          document: { fileId: 'clip', mimeType },
        }),
      ).resolves.toBe('processing');

      const upload = harness.uploadMedia.mock.calls[0]?.[0];
      expect(upload?.file.type).toBe(mimeType);
      expect(upload?.originalFilename).toBe(
        `telegram-document-42.${mimeType === 'video/mp4' ? 'mp4' : 'mov'}`,
      );
    },
  );

  it('leaves the type of a native video to the server', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);

    await expect(
      harness.handler(
        videoMessage({ mimeType: 'video/x-matroska', fileName: 'clip.mkv' }),
      ),
    ).resolves.toBe('processing');

    expect(harness.uploadMedia.mock.calls[0]?.[0].originalFilename).toBe(
      'clip.mkv',
    );
  });

  it.each([
    ['too-large', { fileSize: 21 * 1024 * 1024 }, /too large.* 20 MB\.$/],
    ['too-long', { durationSeconds: 11 * 60 }, /too long.* 10 minutes\.$/],
    ['too-long', { durationSeconds: 601 }, /too long.* 10 minutes\.$/],
  ] as const)(
    'refuses a video as %s without a download: %o',
    async (result, video, text) => {
      const harness = createHarness('approved', 25 * 1024 * 1024);

      await expect(harness.handler(videoMessage(video))).resolves.toBe(result);

      expect(harness.calls).toEqual(['register', 'reply']);
      expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
        PHOTO_MESSAGE.chatId,
        42,
        expect.stringMatching(text),
      );
    },
  );

  it('downloads a video of exactly ten minutes', async () => {
    const harness = createHarness();
    harness.uploadMedia.mockResolvedValueOnce(VIDEO_RECORD);

    await expect(
      harness.handler(videoMessage({ durationSeconds: 600 })),
    ).resolves.toBe('processing');
  });

  it('transfers one video at a time and lets a photo pass', async () => {
    const harness = createHarness();
    const uploads: { name: string; fail: () => void; finish: () => void }[] =
      [];
    harness.uploadMedia.mockImplementation(({ originalFilename, file }) => {
      if (file.type === 'image/jpeg') {
        return Promise.resolve(MEDIA_RECORD);
      }

      return new Promise((resolve, reject) => {
        uploads.push({
          name: originalFilename,
          finish: () => resolve(VIDEO_RECORD),
          fail: () => reject(new Error('API unavailable')),
        });
      });
    });
    const send = (messageId: number) =>
      harness.handler({ ...videoMessage(), messageId });

    const results = [send(1), send(2), send(3)];
    await vi.waitFor(() => expect(uploads).toHaveLength(1));

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('uploaded');
    // Waiting videos have not even been looked up, so they hold no memory.
    expect(harness.getFileLink.mock.calls).toEqual([['video-file'], ['large']]);

    uploads[0]!.fail();
    await expect(results[0]).resolves.toBe('failed');
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    uploads[1]!.finish();
    await expect(results[1]).resolves.toBe('processing');
    await vi.waitFor(() => expect(uploads).toHaveLength(3));
    uploads[2]!.finish();
    await expect(results[2]).resolves.toBe('processing');

    expect(uploads.map(({ name }) => name)).toEqual([
      'telegram-video-1.mp4',
      'telegram-video-2.mp4',
      'telegram-video-3.mp4',
    ]);
  });

  it('starts the timeouts of a video only when its turn comes', async () => {
    vi.useFakeTimers();

    try {
      const harness = createHarness();
      // The harness allows 100 ms for each operation.
      harness.uploadMedia.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(VIDEO_RECORD), 80);
          }),
      );

      const results = Promise.all(
        [1, 2, 3].map((messageId) =>
          harness.handler({ ...videoMessage(), messageId }),
        ),
      );
      await vi.advanceTimersByTimeAsync(240);

      await expect(results).resolves.toEqual([
        'processing',
        'processing',
        'processing',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  const STOPPED_REPLY =
    'The bot was stopped before it could add this video to the gallery. Send it again in a few minutes.';

  it('finishes an upload under way when stopped and refuses the rest', async () => {
    const stopping = new AbortController();
    const harness = createHarness('approved', 1_024, stopping.signal);
    let finishUpload = (): void => undefined;
    harness.uploadMedia.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = () => resolve(VIDEO_RECORD);
        }),
    );
    const results = [1, 2, 3].map((messageId) =>
      harness.handler({ ...videoMessage(), messageId }),
    );
    await vi.waitFor(() => expect(harness.uploadMedia).toHaveBeenCalled());

    stopping.abort();
    finishUpload();

    await expect(Promise.all(results)).resolves.toEqual([
      'processing',
      'interrupted',
      'interrupted',
    ]);
    expect(harness.uploadMedia).toHaveBeenCalledOnce();
    expect(harness.getFileLink).toHaveBeenCalledOnce();
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply.mock.calls.slice(1)).toEqual([
      [PHOTO_MESSAGE.chatId, 2, STOPPED_REPLY],
      [PHOTO_MESSAGE.chatId, 3, STOPPED_REPLY],
    ]);
  });

  it('does not ask for a video again when an upload under way fails', async () => {
    const stopping = new AbortController();
    const harness = createHarness('approved', 1_024, stopping.signal);
    harness.uploadMedia.mockImplementationOnce(async () => {
      stopping.abort();
      throw new Error('API unavailable');
    });

    await expect(harness.handler(videoMessage())).resolves.toBe('failed');

    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      PHOTO_MESSAGE.chatId,
      42,
      expect.stringContaining('The upload failed.'),
    );
  });

  it('still ingests a photo while stopping', async () => {
    const harness = createHarness('approved', 1_024, AbortSignal.abort());

    await expect(harness.handler(PHOTO_MESSAGE)).resolves.toBe('uploaded');
  });

  const refusal = (status: number, code: ApiErrorCode, text: string) =>
    new HomeGalleryApiError(status, text, createApiErrorBody(code, text));

  it.each([
    [
      refusal(413, 'payload_too_large', 'The uploaded file exceeds the limit'),
      'This video is larger than the gallery accepts. Your original message was kept; send a shorter or smaller copy.',
    ],
    [
      refusal(
        415,
        'unsupported_media_type',
        'The AV1 video format is not supported; use H.264, HEVC, or MPEG-4',
      ),
      'The gallery did not accept this video: The AV1 video format is not supported; use H.264, HEVC, or MPEG-4. Your original message was kept.',
    ],
    [
      refusal(
        422,
        'validation_failed',
        'The video is larger than 4096 pixels on one side',
      ),
      'The gallery did not accept this video: The video is larger than 4096 pixels on one side. Your original message was kept.',
    ],
  ])('explains a refusal by the server: %s', async (error, text) => {
    const harness = createHarness();
    harness.uploadMedia.mockRejectedValueOnce(error);

    await expect(harness.handler(videoMessage())).resolves.toBe('refused');

    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      PHOTO_MESSAGE.chatId,
      42,
      text,
    );
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.conversionWatcher.watch).not.toHaveBeenCalled();
  });

  it.each([
    ['a video after a server error', videoMessage(), 500],
    ['a video refused without a reason', videoMessage(), 415],
    ['a refused photo', PHOTO_MESSAGE, 413],
  ])('gives the general failure reply for %s', async (_name, message, code) => {
    const harness = createHarness();
    harness.uploadMedia.mockRejectedValueOnce(
      new HomeGalleryApiError(code, `Home Gallery request failed (${code})`),
    );

    await expect(harness.handler(message)).resolves.toBe('failed');

    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      PHOTO_MESSAGE.chatId,
      42,
      'The upload failed. Your original message was kept so it can be retried.',
    );
    expect(harness.deleteMessage).not.toHaveBeenCalled();
  });
});
