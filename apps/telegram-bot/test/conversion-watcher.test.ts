import {
  HomeGalleryApiError,
  HomeGalleryResponseError,
} from '@home-gallery/api-client';
import {
  MEDIA_FAILURE_CODES,
  type MediaStatusResponse,
} from '@home-gallery/shared-types';
import { TelegramError } from 'telegraf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CONVERSION_POLL_INTERVAL_MS,
  createConversionWatcher,
  TELEGRAM_RETRY_DELAYS_MS,
  type WatchedConversion,
} from '../src/conversion-watcher.js';

const CONVERSION = {
  mediaId: '70f16fba-e1c2-40c6-a8c8-9f1acbe4155d',
  chatId: 123,
  messageId: 42,
  processingReply: Promise.resolve(43),
} satisfies WatchedConversion;

const status = (
  value: MediaStatusResponse['status'],
  failureCode?: MediaStatusResponse['failureCode'],
): MediaStatusResponse => ({
  id: CONVERSION.mediaId,
  status: value,
  ...(failureCode === undefined ? {} : { failureCode }),
});

const telegramError = (
  error_code: number,
  description: string,
  retry_after?: number,
) =>
  new TelegramError({
    error_code,
    description,
    ...(retry_after === undefined ? {} : { parameters: { retry_after } }),
  });

const createHarness = () => {
  const getMediaStatus = vi.fn(
    async (id: string): Promise<MediaStatusResponse> => ({
      ...status('processing'),
      id,
    }),
  );
  const deleteMessage = vi.fn(
    async (_chatId: number, _messageId: number): Promise<void> => {
      void [_chatId, _messageId];
    },
  );
  const reply = vi.fn(
    async (_chatId: number, _messageId: number, _text: string) => {
      void [_chatId, _messageId, _text];
      return 44;
    },
  );
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const watcher = createConversionWatcher({
    homeGalleryClient: { getMediaStatus },
    telegram: { deleteMessage, reply },
    logger,
    requestTimeoutMs: 1_000,
    secrets: ['secret-token'],
  });

  return { getMediaStatus, deleteMessage, reply, logger, watcher };
};

const poll = (times = 1) =>
  vi.advanceTimersByTimeAsync(CONVERSION_POLL_INTERVAL_MS * times);

describe('conversion watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls every five seconds and touches no message while converting', async () => {
    const harness = createHarness();

    harness.watcher.watch(CONVERSION);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(harness.getMediaStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.getMediaStatus).toHaveBeenCalledExactlyOnceWith(
      CONVERSION.mediaId,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(harness.getMediaStatus).toHaveBeenCalledTimes(3);
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).not.toHaveBeenCalled();
  });

  it('deletes the video message and the processing reply once ready', async () => {
    const harness = createHarness();
    harness.watcher.watch(CONVERSION);
    await poll();
    harness.getMediaStatus.mockResolvedValue(status('ready'));

    await poll(3);

    expect(harness.deleteMessage.mock.calls).toEqual([
      [123, 42],
      [123, 43],
    ]);
    expect(harness.reply).not.toHaveBeenCalled();
    expect(harness.getMediaStatus).toHaveBeenCalledTimes(2);
  });

  it('gives each failure code its own reply and keeps the video message', async () => {
    const replies = new Set<string>();

    for (const failureCode of MEDIA_FAILURE_CODES) {
      const harness = createHarness();
      harness.getMediaStatus.mockResolvedValue(status('failed', failureCode));
      harness.watcher.watch(CONVERSION);

      await poll(3);

      expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
        123,
        42,
        expect.stringContaining('Your video is not in the gallery'),
      );
      expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 43);
      expect(harness.getMediaStatus).toHaveBeenCalledOnce();
      replies.add(harness.reply.mock.calls[0]![2]);
    }

    expect(replies.size).toBe(MEDIA_FAILURE_CODES.length);
  });

  it('reports a failure without a code', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('failed'));
    harness.watcher.watch(CONVERSION);

    await poll();

    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      123,
      42,
      expect.stringContaining('problem on the server'),
    );
  });

  it('only removes the processing reply when an administrator deleted the video', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockRejectedValue(
      new HomeGalleryApiError(404, 'Media not found'),
    );
    harness.watcher.watch(CONVERSION);

    await poll(3);

    expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 43);
    expect(harness.reply).not.toHaveBeenCalled();
    expect(harness.getMediaStatus).toHaveBeenCalledOnce();
  });

  it('keeps watching through an outage and logs it once', async () => {
    const harness = createHarness();
    harness.getMediaStatus
      .mockRejectedValueOnce(new TypeError('fetch failed for secret-token'))
      .mockRejectedValueOnce(new HomeGalleryApiError(503, 'Unavailable'))
      .mockRejectedValueOnce(new HomeGalleryApiError(429, 'Too many requests'))
      .mockRejectedValueOnce(new HomeGalleryResponseError(200, 'Not JSON'));
    harness.watcher.watch(CONVERSION);

    await poll(4);

    expect(harness.getMediaStatus).toHaveBeenCalledTimes(4);
    expect(harness.deleteMessage).not.toHaveBeenCalled();
    expect(harness.reply).not.toHaveBeenCalled();
    expect(harness.logger.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(harness.logger.warn.mock.calls)).not.toContain(
      'secret-token',
    );

    harness.getMediaStatus.mockResolvedValue(status('ready'));
    await poll();

    expect(harness.deleteMessage).toHaveBeenCalledWith(123, 42);
  });

  it('polls again after a status request that never answers', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    harness.watcher.watch(CONVERSION);

    await poll();
    await vi.advanceTimersByTimeAsync(1_000);
    await poll();

    expect(harness.getMediaStatus).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ready', () => Promise.resolve(status('ready'))],
    ['failed', () => Promise.resolve(status('failed', 'timeout'))],
    [
      'deleted',
      () => Promise.reject(new HomeGalleryApiError(404, 'Media not found')),
    ],
  ])(
    'logs a processing reply it cannot delete after %s and serves other videos',
    async (_name, answer) => {
      const harness = createHarness();
      harness.getMediaStatus.mockImplementationOnce(answer);
      harness.deleteMessage.mockImplementation(async (_chatId, messageId) => {
        if (messageId === 43) {
          throw telegramError(400, "Bad Request: message can't be deleted");
        }
      });
      harness.watcher.watch(CONVERSION);
      await poll();

      expect(harness.logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          messageId: 42,
          errorMessage: "400: Bad Request: message can't be deleted",
        }),
        'Could not delete the processing reply of a video',
      );

      harness.getMediaStatus.mockResolvedValue(status('ready'));
      harness.watcher.watch({
        ...CONVERSION,
        messageId: 52,
        processingReply: Promise.resolve(53),
      });
      await poll();

      expect(harness.deleteMessage).toHaveBeenCalledWith(123, 52);
      expect(harness.deleteMessage).toHaveBeenCalledWith(123, 53);
    },
  );

  it('repeats a failure reply that Telegram rejects for the moment', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('failed', 'unreadable'));
    harness.reply
      .mockRejectedValueOnce(telegramError(429, 'Too Many Requests', 20))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    harness.watcher.watch(CONVERSION);
    await poll();

    // Telegram asked for more time than the bot would have waited by itself.
    await vi.advanceTimersByTimeAsync(19_999);
    expect(harness.reply).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.reply).toHaveBeenCalledTimes(2);
    expect(harness.deleteMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TELEGRAM_RETRY_DELAYS_MS[1]!);
    expect(harness.reply).toHaveBeenCalledTimes(3);
    expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 43);

    await vi.runAllTimersAsync();
    expect(harness.reply).toHaveBeenCalledTimes(3);
    expect(harness.getMediaStatus).toHaveBeenCalledOnce();
  });

  it('repeats the deletion of a converted video', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('ready'));
    harness.deleteMessage.mockRejectedValueOnce(
      telegramError(502, 'Bad Gateway'),
    );
    harness.watcher.watch(CONVERSION);
    await poll();
    expect(harness.deleteMessage.mock.calls).toEqual([[123, 42]]);

    await vi.runAllTimersAsync();

    expect(harness.deleteMessage.mock.calls).toEqual([
      [123, 42],
      [123, 42],
      [123, 43],
    ]);
    expect(harness.reply).not.toHaveBeenCalled();
  });

  it('gives up on a failure reply after a limited number of attempts', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('failed', 'internal'));
    harness.reply.mockRejectedValue(new TypeError('fetch failed'));
    harness.watcher.watch(CONVERSION);

    await vi.runAllTimersAsync();

    const attempts = TELEGRAM_RETRY_DELAYS_MS.length + 1;
    expect(harness.reply).toHaveBeenCalledTimes(attempts);
    expect(harness.logger.warn).toHaveBeenCalledTimes(attempts);
    expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 43);
  });

  it('says that a video is in the gallery when its message cannot be deleted', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('ready'));
    harness.deleteMessage.mockRejectedValueOnce(
      telegramError(400, "Bad Request: message can't be deleted"),
    );
    harness.watcher.watch(CONVERSION);

    await poll();

    expect(harness.reply).toHaveBeenCalledExactlyOnceWith(
      123,
      42,
      expect.stringContaining('Your video is in the gallery'),
    );
    expect(harness.deleteMessage.mock.calls).toEqual([
      [123, 42],
      [123, 43],
    ]);
  });

  it('is content with a video message that is already gone', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('ready'));
    harness.deleteMessage.mockRejectedValueOnce(
      telegramError(400, 'Bad Request: message to delete not found'),
    );
    harness.watcher.watch(CONVERSION);

    await poll();

    expect(harness.reply).not.toHaveBeenCalled();
    expect(harness.logger.warn).not.toHaveBeenCalled();
    expect(harness.deleteMessage).toHaveBeenLastCalledWith(123, 43);
  });

  it('cancels a pending repetition when stopped', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('failed', 'timeout'));
    harness.reply.mockRejectedValue(new TypeError('fetch failed'));
    harness.watcher.watch(CONVERSION);
    await poll();
    expect(vi.getTimerCount()).toBe(1);

    harness.watcher.stop();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(harness.reply).toHaveBeenCalledOnce();
  });

  it('follows a video whose processing reply could not be sent', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('ready'));
    harness.watcher.watch({
      mediaId: CONVERSION.mediaId,
      chatId: 123,
      messageId: 42,
      processingReply: Promise.resolve(undefined),
    });

    await poll();

    expect(harness.deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 42);
  });

  it('removes a processing reply that arrives after the conversion', async () => {
    const harness = createHarness();
    harness.getMediaStatus.mockResolvedValue(status('ready'));
    let arrive = (): void => undefined;
    harness.watcher.watch({
      ...CONVERSION,
      processingReply: new Promise((resolve) => {
        arrive = () => resolve(43);
      }),
    });
    await poll();
    expect(harness.deleteMessage.mock.calls).toEqual([[123, 42]]);

    arrive();
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.deleteMessage).toHaveBeenLastCalledWith(123, 43);
  });

  it('ends every watch when stopped and accepts no new one', async () => {
    const harness = createHarness();
    harness.watcher.watch(CONVERSION);
    harness.watcher.watch({ ...CONVERSION, messageId: 52 });

    harness.watcher.stop();
    harness.watcher.watch({ ...CONVERSION, messageId: 62 });

    expect(vi.getTimerCount()).toBe(0);
    await poll(3);
    expect(harness.getMediaStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['still converting', () => Promise.resolve(status('processing'))],
    ['finished', () => Promise.resolve(status('ready'))],
    ['failing', () => Promise.reject(new TypeError('fetch failed'))],
  ])(
    'ignores the answer of a poll under way when stopped: %s',
    async (_name, answer) => {
      const harness = createHarness();
      let release = (): void => undefined;
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      harness.getMediaStatus.mockImplementationOnce(async () => {
        await answered;
        return answer();
      });
      harness.watcher.watch(CONVERSION);
      await poll();

      harness.watcher.stop();
      release();
      await poll(3);

      expect(harness.getMediaStatus).toHaveBeenCalledOnce();
      expect(harness.deleteMessage).not.toHaveBeenCalled();
      expect(harness.logger.warn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
