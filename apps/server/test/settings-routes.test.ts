import {
  API_ROUTES,
  apiErrorBodySchema,
  DEFAULT_ADMIN_SETTINGS,
  adminSettingsSchema,
  DEFAULT_GALLERY_SETTINGS,
  IMAGE_FIT_MODES,
  MAX_SLIDE_DURATION_MS,
  MIN_SLIDE_DURATION_MS,
} from '@home-gallery/shared-types';
import type {
  FastifyInstance,
  InjectOptions,
  LightMyRequestResponse,
} from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import {
  adminMutationHeaders,
  createTemporaryDataDirectory,
  createTestAdminSession,
  createTestConfig,
  removeTemporaryDataDirectory,
} from './helpers.js';

describe('gallery settings routes', () => {
  let dataDirectory: string;
  let app: FastifyInstance;
  let sessionCookie: string;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    app = await createApp(createTestConfig(dataDirectory));
    sessionCookie = await createTestAdminSession(app);
  });

  afterEach(async () => {
    await app.close();
    await removeTemporaryDataDirectory(dataDirectory);
  });

  /** A `null` cookie sends no administration session at all. */
  const patchSettings = (
    payload: Record<string, unknown>,
    cookie: string | null = sessionCookie,
  ): Promise<LightMyRequestResponse> => {
    const options: InjectOptions = {
      method: 'PATCH',
      url: API_ROUTES.settings,
      ...(cookie === null ? {} : { headers: adminMutationHeaders(cookie) }),
      payload,
    };

    return app.inject(options);
  };

  it('exposes saved video settings only in the opt-in playlist block', async () => {
    for (const maxVideoDurationMs of [5000, 600000, 120000]) {
      expect(
        (await patchSettings({ videoSound: true, maxVideoDurationMs }))
          .statusCode,
      ).toBe(200);
    }
    for (const query of ['', '?include=video']) {
      const response = await app.inject({
        method: 'GET',
        url: API_ROUTES.playlist + query,
      });
      expect(response.json()).toEqual({
        items: [],
        settings: DEFAULT_GALLERY_SETTINGS,
        ...(query ? { video: { sound: true, maxDurationMs: 120000 } } : {}),
      });
    }
  });

  it.each([
    { videoSound: 1 },
    { maxVideoDurationMs: 4999 },
    { maxVideoDurationMs: 600001 },
  ])('rejects invalid video settings %j', async (input) => {
    expect((await patchSettings(input)).statusCode).toBe(422);
  });

  it('returns the seeded defaults', async () => {
    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.settings,
      headers: { cookie: sessionCookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(adminSettingsSchema.parse(response.json())).toEqual(
      DEFAULT_ADMIN_SETTINGS,
    );
  });

  it('applies a partial update and leaves the other settings alone', async () => {
    const response = await patchSettings({ slideDurationMs: 12_000 });

    expect(response.statusCode).toBe(200);
    expect(adminSettingsSchema.parse(response.json())).toEqual({
      ...DEFAULT_ADMIN_SETTINGS,
      slideDurationMs: 12_000,
    });
    expect(app.settingsRepository.read().fadeDurationMs).toBe(
      DEFAULT_ADMIN_SETTINGS.fadeDurationMs,
    );
  });

  it('accepts the documented boundary values', async () => {
    expect(
      (await patchSettings({ slideDurationMs: MIN_SLIDE_DURATION_MS }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await patchSettings({
          slideDurationMs: MAX_SLIDE_DURATION_MS,
          fadeDurationMs: 0,
        })
      ).statusCode,
    ).toBe(200);
  });

  it('rejects a slide duration below the documented minimum', async () => {
    const response = await patchSettings({
      slideDurationMs: MIN_SLIDE_DURATION_MS - 1,
    });

    expect(response.statusCode).toBe(422);
    expect(apiErrorBodySchema.parse(response.json()).error).toMatchObject({
      code: 'validation_failed',
      issues: [{ path: 'slideDurationMs' }],
    });
    expect(app.settingsRepository.read()).toEqual(DEFAULT_ADMIN_SETTINGS);
  });

  it('rejects an unknown playback mode', async () => {
    const response = await patchSettings({ playbackMode: 'random' });

    expect(response.statusCode).toBe(422);
    expect(app.settingsRepository.read()).toEqual(DEFAULT_ADMIN_SETTINGS);
  });

  it('stores every documented image fit and rejects the rest', async () => {
    for (const imageFit of IMAGE_FIT_MODES) {
      const response = await patchSettings({ imageFit });

      expect(response.statusCode).toBe(200);
      expect(app.settingsRepository.read().imageFit).toBe(imageFit);
    }

    const rejected = await patchSettings({ imageFit: 'stretch' });

    expect(rejected.statusCode).toBe(422);
    expect(apiErrorBodySchema.parse(rejected.json()).error).toMatchObject({
      code: 'validation_failed',
      issues: [{ path: 'imageFit' }],
    });
  });

  it('rejects an empty update', async () => {
    expect((await patchSettings({})).statusCode).toBe(422);
  });

  it('rejects unknown settings fields', async () => {
    const response = await patchSettings({ transition: 'wipe' });

    expect(response.statusCode).toBe(422);
    expect(app.settingsRepository.read()).toEqual(DEFAULT_ADMIN_SETTINGS);
  });

  it('requires an administration session to read the settings', async () => {
    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.settings,
    });

    expect(response.statusCode).toBe(401);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'unauthorized',
    );
  });

  it('requires an administration session to update the settings', async () => {
    const response = await patchSettings({ playbackMode: 'shuffle' }, null);

    expect(response.statusCode).toBe(401);
    expect(app.settingsRepository.read()).toEqual(DEFAULT_ADMIN_SETTINGS);
  });
});
