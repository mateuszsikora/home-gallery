import type { TelegramBotConfig } from '@home-gallery/config';
import type {
  MediaRecord,
  TelegramContributor,
  TelegramContributorStatus,
} from '@home-gallery/shared-types';
import { Telegraf, Telegram } from 'telegraf';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const CHAT = { id: 123, type: 'private', first_name: 'Ada' };
const FILE = { file_id: 'file', file_unique_id: 'unique', file_size: 1_000 };
const VIDEO = {
  video: { ...FILE, width: 640, height: 480, duration: 3 },
};
const UNSUPPORTED_REPLY =
  'Send a JPEG, PNG, WebP, HEIC, or HEIF image to add it to the gallery.';

/** Feeds raw Telegram updates to the bot with every network call replaced. */
const createRuntime = async (
  status: TelegramContributorStatus = 'approved',
  config: Partial<TelegramBotConfig> = {},
) => {
  const launch = vi
    .spyOn(Telegraf.prototype, 'launch')
    .mockResolvedValue(undefined);
  const sendMessage = vi
    .spyOn(Telegram.prototype, 'sendMessage')
    .mockResolvedValue({} as never);
  const deleteMessage = vi
    .spyOn(Telegram.prototype, 'deleteMessage')
    .mockResolvedValue(true);
  const getFileLink = vi
    .spyOn(Telegram.prototype, 'getFileLink')
    .mockResolvedValue(new URL('https://telegram.example.test/file'));
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    requests.push(pathname);

    if (pathname === '/api/telegram/contributors') {
      return Response.json({ ...CONTRIBUTOR, status });
    }

    return pathname === '/api/media'
      ? Response.json(MEDIA_RECORD, { status: 201 })
      : new Response(new Uint8Array([1, 2, 3]));
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  await createTelegramBot({ ...CONFIG, ...config }, logger).launch();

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
    receive: (content: object) =>
      bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 42,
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
    reply_parameters: { message_id: 42 },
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
    ['video', VIDEO],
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
  ])(
    'answers a %s once with the accepted image types',
    async (_name, content) => {
      const runtime = await createRuntime();

      await runtime.receive(content);

      expectOnlyReply(runtime, UNSUPPORTED_REPLY);
      expect(runtime.logger.info).toHaveBeenCalledWith(
        { userId: 123, messageId: 42, chatId: CHAT.id },
        'Rejected unsupported Telegram media',
      );
    },
  );

  it.each([
    [
      'pending',
      'Your access request is waiting for the gallery administrator. You can send photos once it is approved.',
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
        `This file is too large. The gallery accepts images from Telegram up to ${limit}.`,
      );
    },
  );

  it.each([
    ['photo', { photo: [{ ...FILE, width: 1600, height: 900 }] }],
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
