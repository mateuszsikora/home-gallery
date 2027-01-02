import {
  API_ROUTES,
  DEFAULT_GALLERY_SETTINGS,
  playlistResponseSchema,
} from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../src/app.js';
import {
  createTemporaryDataDirectory,
  createTestConfig,
  removeTemporaryDataDirectory,
  storeTestMedia,
  storeTestVideo,
} from './helpers.js';

/** What a gallery page from before videos accepts, copied from that release. */
const previousPlaylistSchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      contentUrl: z.string().min(1),
      mimeType: z.enum(['image/webp']),
      width: z.int().positive(),
      height: z.int().positive(),
    }),
  ),
  settings: z
    .object({
      slideDurationMs: z.int(),
      fadeDurationMs: z.int(),
      playbackMode: z.enum(['sequential', 'shuffle']),
      imageFit: z.enum(['contain', 'blur', 'auto']),
    })
    .strict(),
});

describe('GET /api/playlist', () => {
  let dataDirectory: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    app = await createApp(createTestConfig(dataDirectory));
  });

  afterEach(async () => {
    await app.close();
    await removeTemporaryDataDirectory(dataDirectory);
  });

  const readPlaylist = async () => {
    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.playlist,
    });

    expect(response.statusCode).toBe(200);
    return {
      response,
      playlist: playlistResponseSchema.parse(response.json()),
    };
  };

  it('serves an empty playlist with the current settings', async () => {
    const { playlist } = await readPlaylist();

    expect(playlist.items).toEqual([]);
    expect(playlist.settings).not.toHaveProperty('showAuthor');
    expect(playlist.settings).toEqual(DEFAULT_GALLERY_SETTINGS);
  });

  it('exposes only enabled media, in playlist order', async () => {
    const first = await storeTestMedia(app);
    await storeTestMedia(app, { enabled: false });
    const third = await storeTestMedia(app);

    const { playlist } = await readPlaylist();

    expect(playlist.items.map((item) => item.id)).toEqual([
      first.record.id,
      third.record.id,
    ]);
  });

  it('follows a reorder', async () => {
    const first = await storeTestMedia(app);
    const second = await storeTestMedia(app);

    app.mediaRepository.update(second.record.id, { sortOrder: 0 });

    const { playlist } = await readPlaylist();

    expect(playlist.items.map((item) => item.id)).toEqual([
      second.record.id,
      first.record.id,
    ]);
  });

  it('omits contributor and storage metadata', async () => {
    const { record } = await storeTestMedia(app, {
      sourceId: '123456',
      authorName: 'Gallery contributor',
    });

    const { playlist } = await readPlaylist();

    expect(playlist.items[0]).toEqual({
      id: record.id,
      contentUrl: API_ROUTES.mediaContentById(record.id),
      mimeType: 'image/webp',
      width: record.width,
      height: record.height,
    });
  });

  it('names the contributor only while showAuthor is on', async () => {
    const named = await storeTestMedia(app, { authorName: 'Ada Lovelace' });
    const anonymous = await storeTestMedia(app);
    const admin = await storeTestMedia(app, {
      source: 'admin',
      authorName: 'Administrator',
    });

    expect((await readPlaylist()).playlist.items[0]).not.toHaveProperty(
      'authorName',
    );

    app.settingsRepository.update({ showAuthor: true });
    const { playlist } = await readPlaylist();

    expect(playlist.settings).not.toHaveProperty('showAuthor');
    expect(playlist.items.map((item) => [item.id, item.authorName])).toEqual([
      [named.record.id, 'Ada Lovelace'],
      [anonymous.record.id, undefined],
      [admin.record.id, undefined],
    ]);
    expect(playlist.items[1]).not.toHaveProperty('authorName');
    expect(playlist.items[2]).not.toHaveProperty('authorName');
  });

  it('reports the updated settings and is never cached', async () => {
    app.settingsRepository.update({ playbackMode: 'shuffle' });

    const { response, playlist } = await readPlaylist();

    expect(playlist.settings.playbackMode).toBe('shuffle');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('is public', async () => {
    await storeTestMedia(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.playlist,
      headers: { authorization: 'Bearer wrong-token' },
    });

    expect(response.statusCode).toBe(200);
  });

  it('leaves videos out unless they are asked for', async () => {
    const photo = await storeTestMedia(app);
    await storeTestVideo(app);

    for (const url of [
      API_ROUTES.playlist,
      `${API_ROUTES.playlist}?include=audio`,
    ]) {
      const body = (await app.inject(url)).json();

      expect(Object.keys(body)).toEqual(['items', 'settings']);
      expect(
        previousPlaylistSchema.parse(body).items.map(({ id }) => id),
      ).toEqual([photo.record.id]);
    }
  });

  it('includes ready videos in playlist order on request', async () => {
    const video = await storeTestVideo(app);
    const photo = await storeTestMedia(app);
    await storeTestVideo(app, { status: 'processing' });
    await storeTestVideo(app, { enabled: false });

    const response = await app.inject(`${API_ROUTES.playlist}?include=video`);
    const playlist = playlistResponseSchema.parse(response.json());

    expect(playlist.items).toEqual([
      {
        id: video.record.id,
        contentUrl: `/media/${video.record.id}`,
        posterUrl: `/media/${video.record.id}/poster`,
        mimeType: 'video/mp4',
        width: 1920,
        height: 1080,
        durationMs: 2_000,
      },
      {
        id: photo.record.id,
        contentUrl: `/media/${photo.record.id}`,
        mimeType: 'image/webp',
        width: 1920,
        height: 1080,
      },
    ]);
    expect(playlist.settings).toEqual(DEFAULT_GALLERY_SETTINGS);
    expect(playlist.video).toEqual({ sound: false, maxDurationMs: 60_000 });
  });
});
