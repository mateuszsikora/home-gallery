import type { TelegramBotConfig } from '@home-gallery/config';
import type {
  MediaRecord,
  MediaStatusResponse,
  TelegramContributor,
  TelegramContributorStatus,
} from '@home-gallery/shared-types';
import { Telegraf, Telegram } from 'telegraf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONVERSION_POLL_INTERVAL_MS } from '../src/conversion-watcher.js';
import type { BotLogger } from '../src/logger.js';
import { createTelegramBot } from '../src/runtime.js';

const CONFIG: TelegramBotConfig = {
  botToken: '123456789:abcdefghijklmnopqrstuvwxyz',
  apiUrl: 'http://server:3012',
  ingestionToken: '0123456789abcdef0123456789abcdef',
  requestTimeoutMs: 30_000,
  maxDownloadBytes: 25 * 1024 * 1024,
};

describe('Telegram runtime readiness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports readiness only after Telegram accepts the bot credentials', async () => {
    const events: string[] = [];
    const logger: BotLogger = {
      info: (_fields, message) => events.push(message),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const launch = vi
      .spyOn(Telegraf.prototype, 'launch')
      .mockImplementation(async (_config, onLaunch) => {
        onLaunch?.();
      });
    const onReady = vi.fn(() => events.push('ready'));

    await createTelegramBot(CONFIG, logger).launch(onReady);

    expect(launch).toHaveBeenCalledWith(
      { allowedUpdates: ['message'] },
      expect.any(Function),
    );
    expect(onReady).toHaveBeenCalledOnce();
    expect(events).toEqual(['ready', 'Telegram bot started']);
  });
});

const CONTRIBUTOR: TelegramContributor = {
  telegramUserId: '123',
  status: 'approved',
  firstName: 'Ada',
  requestedAt: '2026-07-31T09:00:00.000Z',
  updatedAt: '2026-07-31T09:30:00.000Z',
};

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
  authorName: 'Ada',
  enabled: true,
  sortOrder: 0,
  width: 1600,
  height: 900,
};

const VIDEO_RECORD: MediaRecord = {
  ...MEDIA_RECORD,
  storedFilename: `${MEDIA_RECORD.id}.mp4`,
  mediaType: 'video',
  mimeType: 'video/mp4',
  status: 'processing',
  durationMs: 3_000,
};
const STATUS_PATH = `/api/media/${MEDIA_RECORD.id}/status`;
const PROCESSING_REPLY_ID = 900;

const CHAT = { id: 123, type: 'private', first_name: 'Ada' };
const FILE = { file_id: 'file', file_unique_id: 'unique', file_size: 1_000 };
const VIDEO = {
  video: { ...FILE, width: 640, height: 480, duration: 3 },
};
const PHOTO = { photo: [{ ...FILE, width: 1600, height: 900 }] };
const REPLY_TO_MESSAGE = {
  message_id: 42,
  allow_sending_without_reply: true,
};
const UNSUPPORTED_REPLY =
  'Send a JPEG, PNG, WebP, HEIC, or HEIF image, or an MP4 or MOV video, to add it to the gallery.';

/** Feeds raw Telegram updates to the bot with every network call replaced. */
const createRuntime = async (
  status: TelegramContributorStatus = 'approved',
  config: Partial<TelegramBotConfig> = {},
  polling: Promise<void> = Promise.resolve(),
) => {
  const launch = vi
    .spyOn(Telegraf.prototype, 'launch')
    .mockReturnValue(polling);
  vi.spyOn(Telegraf.prototype, 'stop').mockReturnValue(undefined);
  const sendMessage = vi
    .spyOn(Telegram.prototype, 'sendMessage')
    .mockResolvedValue({ message_id: PROCESSING_REPLY_ID } as never);
  const deleteMessage = vi
    .spyOn(Telegram.prototype, 'deleteMessage')
    .mockResolvedValue(true);
  const getFileLink = vi
    .spyOn(Telegram.prototype, 'getFileLink')
    .mockResolvedValue(new URL('https://telegram.example.test/file'));
  const requests: string[] = [];
  const conversion: Pick<MediaStatusResponse, 'status' | 'failureCode'> = {
    status: 'processing',
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    requests.push(pathname);

    if (pathname === '/api/telegram/contributors') {
      return Response.json({ ...CONTRIBUTOR, status });
    }

    if (pathname === STATUS_PATH) {
      return Response.json({ id: MEDIA_RECORD.id, ...conversion });
    }

    if (pathname === '/api/media') {
      const file = (init?.body as FormData).get('file') as File;

      return file.type.startsWith('video/')
        ? Response.json(VIDEO_RECORD, { status: 202 })
        : Response.json(MEDIA_RECORD, { status: 201 });
    }

    return new Response(new Uint8Array([1, 2, 3]));
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const running = createTelegramBot({ ...CONFIG, ...config }, logger);
  const launched = running.launch();

  const bot = launch.mock.contexts[0] as Telegraf;
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Gallery',
    username: 'gallery_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };

  return {
    logger,
    sendMessage,
    deleteMessage,
    getFileLink,
    requests,
    conversion,
    launched,
    stop: () => running.stop(),
    receive: (content: object, messageId = 42) =>
      bot.handleUpdate({
        update_id: messageId,
        message: {
          message_id: messageId,
          date: 1_785_000_000,
          chat: CHAT,
          from: { id: 123, is_bot: false, first_name: 'Ada' },
          ...content,
        },
      } as Parameters<Telegraf['handleUpdate']>[0]),
  };
};

type Runtime = Awaited<ReturnType<typeof createRuntime>>;

const expectOnlyReply = (runtime: Runtime, text: string): void => {
  expect(runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(CHAT.id, text, {
    reply_parameters: REPLY_TO_MESSAGE,
  });
  expect(runtime.getFileLink).not.toHaveBeenCalled();
  expect(runtime.deleteMessage).not.toHaveBeenCalled();
  expect(runtime.requests).toEqual(['/api/telegram/contributors']);
};

describe('Telegram runtime updates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['video note', { video_note: { ...FILE, length: 240, duration: 3 } }],
    ['voice message', { voice: { ...FILE, duration: 3 } }],
    ['audio file', { audio: { ...FILE, duration: 3 } }],
    [
      'sticker',
      { sticker: { ...FILE, type: 'regular', width: 512, height: 512 } },
    ],
    [
      'GIF, which Telegram also sends as a document,',
      {
        animation: { ...FILE, width: 320, height: 240, duration: 3 },
        document: { ...FILE, mime_type: 'video/mp4' },
      },
    ],
    ['text message', { text: 'Hello' }],
  ])('answers a %s once with the accepted types', async (_name, content) => {
    const runtime = await createRuntime();

    await runtime.receive(content);

    expectOnlyReply(runtime, UNSUPPORTED_REPLY);
    expect(runtime.logger.info).toHaveBeenCalledWith(
      { userId: 123, messageId: 42, chatId: CHAT.id },
      'Rejected unsupported Telegram media',
    );
  });

  it.each([
    [
      'pending',
      'Your access request is waiting for the gallery administrator. You can send photos and videos once it is approved.',
    ],
    ['rejected', 'You are not authorized to upload media to this gallery.'],
  ] as const)(
    'answers a video from a %s contributor with the access state',
    async (status, reply) => {
      const runtime = await createRuntime(status);

      await runtime.receive(VIDEO);

      expectOnlyReply(runtime, reply);
    },
  );

  it.each([
    [21 * 1024 * 1024, CONFIG.maxDownloadBytes, '20 MB'],
    [6 * 1024 * 1024, 5 * 1024 * 1024, '5 MB'],
  ])(
    'refuses a %i byte JPEG document when the configured limit is %i bytes',
    async (fileSize, maxDownloadBytes, limit) => {
      const runtime = await createRuntime('approved', { maxDownloadBytes });

      await runtime.receive({
        document: { ...FILE, file_size: fileSize, mime_type: 'image/jpeg' },
      });

      expectOnlyReply(
        runtime,
        `This file is too large. The gallery accepts images and videos from Telegram up to ${limit}.`,
      );
    },
  );

  it.each([
    [
      '21 MB video',
      { video: { ...VIDEO.video, file_size: 21 * 1024 * 1024 } },
      'This file is too large. The gallery accepts images and videos from Telegram up to 20 MB.',
    ],
    [
      '21 MB video document',
      {
        document: {
          ...FILE,
          file_size: 21 * 1024 * 1024,
          mime_type: 'video/mp4',
        },
      },
      'This file is too large. The gallery accepts images and videos from Telegram up to 20 MB.',
    ],
    [
      'video of 11 minutes',
      { video: { ...VIDEO.video, duration: 11 * 60 } },
      'This video is too long. The gallery accepts videos up to 10 minutes.',
    ],
  ])('refuses a %s without a download', async (_name, content, reply) => {
    const runtime = await createRuntime();

    await runtime.receive(content);

    expectOnlyReply(runtime, reply);
  });

  it.each([
    ['photo', PHOTO],
    ['image document', { document: { ...FILE, mime_type: 'image/jpeg' } }],
  ])('uploads and then deletes a %s', async (_name, content) => {
    const runtime = await createRuntime();

    await runtime.receive(content);

    expect(runtime.requests).toEqual([
      '/api/telegram/contributors',
      '/file',
      '/api/media',
    ]);
    expect(runtime.deleteMessage).toHaveBeenCalledExactlyOnceWith(CHAT.id, 42);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      'pinned message',
      {
        pinned_message: {
          message_id: 41,
          date: 1_785_000_000,
          chat: CHAT,
          ...VIDEO,
        },
      },
    ],
    [
      'new chat member',
      { new_chat_members: [{ id: 5, is_bot: false, first_name: 'Grace' }] },
    ],
  ])('ignores a %s service message', async (_name, content) => {
    const runtime = await createRuntime();

    await runtime.receive(content);

    expect(runtime.sendMessage).not.toHaveBeenCalled();
    expect(runtime.requests).toEqual([]);
  });
});

describe('Telegram runtime video conversions', () => {
  const poll = (times = 1) =>
    vi.advanceTimersByTimeAsync(CONVERSION_POLL_INTERVAL_MS * times);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['video', VIDEO],
    [
      '.mov document',
      {
        document: {
          ...FILE,
          file_name: 'IMG_0001.MOV',
          mime_type: 'video/quicktime',
        },
      },
    ],
  ])(
    'finishes the handler of a %s at once and deletes the message once ready',
    async (_name, content) => {
      const runtime = await createRuntime();

      // Resolves although no timer has advanced, so nothing waited for a poll.
      await runtime.receive(content);

      expect(runtime.requests).toEqual([
        '/api/telegram/contributors',
        '/file',
        '/api/media',
      ]);
      expect(runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
        CHAT.id,
        'Your video is being processed. Both messages disappear once it is in the gallery.',
        { reply_parameters: REPLY_TO_MESSAGE },
      );

      await poll(2);
      expect(runtime.deleteMessage).not.toHaveBeenCalled();

      runtime.conversion.status = 'ready';
      await poll();

      expect(runtime.deleteMessage.mock.calls).toEqual([
        [CHAT.id, 42],
        [CHAT.id, PROCESSING_REPLY_ID],
      ]);
      expect(runtime.sendMessage).toHaveBeenCalledOnce();
    },
  );

  it('replies once to a failed conversion and keeps the video message', async () => {
    const runtime = await createRuntime();
    await runtime.receive(VIDEO);
    runtime.conversion.status = 'failed';
    runtime.conversion.failureCode = 'unreadable';

    await poll(3);

    expect(runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(runtime.sendMessage).toHaveBeenLastCalledWith(
      CHAT.id,
      expect.stringContaining('could not be decoded'),
      { reply_parameters: REPLY_TO_MESSAGE },
    );
    expect(runtime.deleteMessage).toHaveBeenCalledExactlyOnceWith(
      CHAT.id,
      PROCESSING_REPLY_ID,
    );
  });

  it('stores a photo and deletes its message while a video is converted', async () => {
    const runtime = await createRuntime();
    await runtime.receive(VIDEO, 42);
    await poll();

    await runtime.receive(PHOTO, 50);

    expect(runtime.deleteMessage).toHaveBeenCalledExactlyOnceWith(CHAT.id, 50);

    runtime.conversion.status = 'ready';
    await poll();
    expect(runtime.deleteMessage).toHaveBeenCalledWith(CHAT.id, 42);
  });

  it('uploads all six items of an album of four photos and two videos', async () => {
    const runtime = await createRuntime();
    const album = [PHOTO, VIDEO, PHOTO, PHOTO, VIDEO, PHOTO];

    // Telegraf handles the updates of one batch at the same time.
    await Promise.all(
      album.map((content, index) =>
        runtime.receive({ ...content, media_group_id: 'album' }, 42 + index),
      ),
    );

    expect(
      runtime.requests.filter((path) => path === '/api/media'),
    ).toHaveLength(6);
    expect(runtime.deleteMessage.mock.calls.map(([, id]) => id).sort()).toEqual(
      [42, 44, 45, 47],
    );

    runtime.conversion.status = 'ready';
    await poll();

    const deleted = new Set(
      runtime.deleteMessage.mock.calls.map(([, id]) => id),
    );
    expect(deleted).toEqual(
      new Set([42, 43, 44, 45, 46, 47, PROCESSING_REPLY_ID]),
    );
  });

  it('ends all watches when the bot stops', async () => {
    const runtime = await createRuntime();
    await runtime.receive(VIDEO, 42);
    await runtime.receive(VIDEO, 43);

    runtime.stop();
    runtime.conversion.status = 'ready';
    await poll(3);

    expect(runtime.requests).not.toContain(STATUS_PATH);
    expect(runtime.deleteMessage).not.toHaveBeenCalled();
  });

  it('ends all watches when polling breaks down, so the process can exit', async () => {
    let breakDown = (_error: Error): void => void _error;
    const polling = new Promise<void>((_resolve, reject) => {
      breakDown = reject;
    });
    const runtime = await createRuntime('approved', {}, polling);
    await runtime.receive(VIDEO);

    breakDown(new Error('409: Conflict'));

    await expect(runtime.launched).rejects.toThrow('409: Conflict');
    await poll(3);
    expect(runtime.requests).not.toContain(STATUS_PATH);
  });
});

describe('Telegram runtime shutdown', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('confirms a batch with waiting videos, so Telegram does not send it again', async () => {
    const updates = [1, 2, 3].map((id) => ({
      update_id: id,
      message: {
        message_id: id,
        date: 1_785_000_000,
        chat: CHAT,
        from: { id: 123, is_bot: false, first_name: 'Ada' },
        ...VIDEO,
      },
    }));
    const polls: object[] = [];
    const replies: string[] = [];
    // Everything below this call is Telegraf's own polling loop.
    vi.spyOn(Telegram.prototype, 'callApi').mockImplementation((async (
      method: string,
      payload: { text?: string },
      options?: { signal?: AbortSignal },
    ) => {
      switch (method) {
        case 'getMe':
          return { id: 1, is_bot: true, first_name: 'Gallery' };
        case 'getUpdates':
          polls.push(payload);
          options?.signal?.throwIfAborted?.();
          return polls.length === 1 ? updates : [];
        case 'getFile':
          return { file_path: 'video.mp4' };
        case 'sendMessage':
          replies.push(payload.text ?? '');
          return { message_id: PROCESSING_REPLY_ID };
        default:
          return true;
      }
    }) as never);
    let downloads = 0;
    let uploads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { hostname, pathname } = new URL(String(input));

      if (hostname === 'api.telegram.org') {
        downloads += 1;

        // The second download stalls until it is aborted.
        return new Response(
          downloads === 1
            ? new Uint8Array([1, 2, 3])
            : new ReadableStream({
                start: (controller) => {
                  init?.signal?.addEventListener('abort', () => {
                    controller.error(init.signal?.reason);
                  });
                },
              }),
        );
      }

      if (pathname === '/api/media') {
        uploads += 1;
        return Response.json(VIDEO_RECORD, { status: 202 });
      }

      return Response.json(CONTRIBUTOR);
    });
    const bot = createTelegramBot(CONFIG, {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    });

    const finished = bot.launch();
    await vi.waitFor(() => expect(downloads).toBe(2));
    expect(polls).toHaveLength(1);
    bot.stop('SIGTERM');
    await finished;

    expect(downloads).toBe(2);
    expect(uploads).toBe(1);
    expect(replies).toEqual([
      expect.stringContaining('being processed'),
      expect.stringContaining('Send it again'),
      expect.stringContaining('Send it again'),
    ]);
    // An offset above the last update is how a bot confirms it.
    expect(polls.at(-1)).toEqual({ offset: 4, limit: 1 });
  });
});
