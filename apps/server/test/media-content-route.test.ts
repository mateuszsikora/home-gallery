import { writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';

import { API_ROUTES, apiErrorBodySchema } from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { CreateMediaInput } from '../src/database/media-repository.js';
import { ADMIN_SESSION_COOKIE_NAME } from '../src/http/admin-session-routes.js';
import { thumbnailFilename } from '../src/media/thumbnails.js';
import type { OpenMediaFile } from '../src/storage/media-storage.js';
import {
  createTemporaryDataDirectory,
  createTestAdminSession,
  createTestConfig,
  removeTemporaryDataDirectory,
  storeTestImage,
  storeTestMedia,
  storeTestVideo,
} from './helpers.js';

const UNKNOWN_ID = '3f0f2c6c-2b1a-4a4f-9f2c-8f5a1d1c0f9b';

describe('GET /media/{id}', () => {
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

  const expectUnavailable = (statusCode: number, body: unknown) => {
    expect(statusCode).toBe(404);
    expect(apiErrorBodySchema.parse(body).error).toEqual({
      code: 'not_found',
      message: 'The requested media is not available',
    });
  };

  it('streams enabled media without a bearer token', async () => {
    const { record, bytes } = await storeTestMedia(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(record.id),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['content-length']).toBe(String(bytes.byteLength));
    expect(response.rawPayload.equals(bytes)).toBe(true);
  });

  it('marks normalized files as immutable and revalidates with an ETag', async () => {
    const { record } = await storeTestMedia(app);

    const first = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(record.id),
    });

    expect(first.headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(first.headers.etag).toBe(`"${record.id}"`);

    const revalidated = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(record.id),
      headers: { 'if-none-match': `"${record.id}"` },
    });

    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.rawPayload).toHaveLength(0);
  });

  it('hides disabled media from the public route', async () => {
    const { record } = await storeTestMedia(app, { enabled: false });

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(record.id),
    });

    expectUnavailable(response.statusCode, response.json());
  });

  it('reports a record whose file disappeared as unavailable', async () => {
    const { record } = await storeTestMedia(app);
    await app.mediaStorage.remove(record.storedFilename);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(record.id),
    });

    expectUnavailable(response.statusCode, response.json());
  });

  it('answers unknown and malformed identifiers identically', async () => {
    const unknown = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById(UNKNOWN_ID),
    });
    const malformed = await app.inject({
      method: 'GET',
      url: API_ROUTES.mediaContentById('not-a-uuid'),
    });

    expectUnavailable(unknown.statusCode, unknown.json());
    expectUnavailable(malformed.statusCode, malformed.json());
  });

  it('does not let a traversal attempt escape the media directory', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/media/..%2F..%2Fhome-gallery.db',
    });

    expectUnavailable(response.statusCode, response.json());
  });
});

describe('GET /api/media/{id}/content', () => {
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

  const expectUnavailable = (statusCode: number, body: unknown) => {
    expect(statusCode).toBe(404);
    expect(apiErrorBodySchema.parse(body).error).toEqual({
      code: 'not_found',
      message: 'The requested media is not available',
    });
  };

  it('streams hidden media to a browser session and forbids storing it', async () => {
    const { record, bytes } = await storeTestMedia(app, { enabled: false });

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['content-length']).toBe(String(bytes.byteLength));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.rawPayload.equals(bytes)).toBe(true);
  });

  it('streams visible media to the same session as well', async () => {
    const { record, bytes } = await storeTestMedia(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(bytes)).toBe(true);
  });

  it('answers an unauthenticated caller exactly like an unknown identifier', async () => {
    const { record } = await storeTestMedia(app, { enabled: false });

    const anonymous = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(record.id),
    });
    const unknown = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(UNKNOWN_ID),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expectUnavailable(anonymous.statusCode, anonymous.json());
    expectUnavailable(unknown.statusCode, unknown.json());
  });

  it('rejects an invalid session cookie', async () => {
    const { record } = await storeTestMedia(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(record.id),
      headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=not-a-session` },
    });

    expectUnavailable(response.statusCode, response.json());
  });

  it('reports a record whose file disappeared as unavailable', async () => {
    const { record } = await storeTestMedia(app);
    await app.mediaStorage.remove(record.storedFilename);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaContentById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expectUnavailable(response.statusCode, response.json());
  });
});

describe('GET /api/media/{id}/thumbnail', () => {
  let dataDirectory: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    app = await createApp(createTestConfig(dataDirectory));
    await app.thumbnailBackfill.finished;
  });

  afterEach(async () => {
    await app.close();
    await removeTemporaryDataDirectory(dataDirectory);
  });

  const expectUnavailable = (statusCode: number, body: unknown) => {
    expect(statusCode).toBe(404);
    expect(apiErrorBodySchema.parse(body).error).toEqual({
      code: 'not_found',
      message: 'The requested media is not available',
    });
  };

  /** The state a completed upload leaves behind: an image and its derivative. */
  const storeWithThumbnail = async (
    overrides: Partial<CreateMediaInput> = {},
  ) => {
    const stored = await storeTestImage(app, overrides);
    const thumbnail = Buffer.from(
      `thumbnail-of-${stored.record.storedFilename}`,
    );
    await writeFile(
      app.mediaStorage.resolveMediaPath(
        thumbnailFilename(stored.record.storedFilename),
      ),
      thumbnail,
    );

    return {
      ...stored,
      thumbnail,
      etag: `"${stored.record.id}-thumb-${thumbnail.byteLength}"`,
    };
  };

  it('serves the derivative instead of the full image', async () => {
    const { etag, record, thumbnail } = await storeWithThumbnail();

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['content-length']).toBe(
      String(thumbnail.byteLength),
    );
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.headers.vary).toBe('cookie');
    expect(response.headers.etag).toBe(etag);
    expect(response.rawPayload.equals(thumbnail)).toBe(true);
  });

  it('revalidates a stored preview instead of sending it again', async () => {
    const { etag, record } = await storeWithThumbnail();
    const cookie = await createTestAdminSession(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie, 'if-none-match': etag },
    });

    expect(response.statusCode).toBe(304);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.rawPayload).toHaveLength(0);
  });

  it.each([
    ['a weak validator', (etag: string) => `W/${etag}`],
    ['a list of validators', (etag: string) => `"other-copy", ${etag}`],
    ['any validator at all', () => '*'],
  ])('revalidates against %s', async (_name, toHeader) => {
    const { etag, record } = await storeWithThumbnail();
    const cookie = await createTestAdminSession(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie, 'if-none-match': toHeader(etag) },
    });

    expect(response.statusCode).toBe(304);
  });

  it('answers full bytes when the stored validator is stale', async () => {
    const { record, thumbnail } = await storeWithThumbnail();
    const cookie = await createTestAdminSession(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      // What a browser holds after an operator regenerated the derivatives:
      // the same file, different bytes.
      headers: { cookie, 'if-none-match': `"${record.id}-thumb-99"` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(thumbnail)).toBe(true);
  });

  it('refuses to revalidate a preview for a caller without a session', async () => {
    const { etag, record } = await storeWithThumbnail();

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { 'if-none-match': etag },
    });

    expectUnavailable(response.statusCode, response.json());
  });

  it('previews a hidden photo the same way', async () => {
    const { record, thumbnail } = await storeWithThumbnail({ enabled: false });

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.rawPayload.equals(thumbnail)).toBe(true);
  });

  it('falls back to the full image while the derivative is missing', async () => {
    const { record, bytes } = await storeTestImage(app);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.headers.etag).toBe(
      `"${record.id}-full-${bytes.byteLength}"`,
    );
    expect(response.rawPayload.equals(bytes)).toBe(true);
  });

  it('stops honouring a fallback validator once the derivative exists', async () => {
    const { bytes, record } = await storeTestImage(app);
    const cookie = await createTestAdminSession(app);
    const fallbackEtag = `"${record.id}-full-${bytes.byteLength}"`;

    await writeFile(
      app.mediaStorage.resolveMediaPath(
        thumbnailFilename(record.storedFilename),
      ),
      'thumbnail bytes',
    );

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie, 'if-none-match': fallbackEtag },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBe(`"${record.id}-thumb-15"`);
    expect(response.body).toBe('thumbnail bytes');
  });

  it('answers an unauthenticated caller exactly like an unknown identifier', async () => {
    const { record } = await storeWithThumbnail({ enabled: false });

    const anonymous = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
    });
    const unknown = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(UNKNOWN_ID),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expectUnavailable(anonymous.statusCode, anonymous.json());
    expectUnavailable(unknown.statusCode, unknown.json());
  });

  it('serves the still of a video as an image, and never the video', async () => {
    const { record } = await storeTestVideo(app);
    const read = async () =>
      app.inject({
        method: 'GET',
        url: API_ROUTES.adminMediaThumbnailById(record.id),
        headers: { cookie: await createTestAdminSession(app) },
      });

    const missing = await read();
    expectUnavailable(missing.statusCode, missing.json());

    await writeFile(
      app.mediaStorage.resolveMediaPath(
        thumbnailFilename(record.storedFilename),
      ),
      'thumbnail bytes',
    );

    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.body).toBe('thumbnail bytes');
  });

  it('rejects an invalid session cookie', async () => {
    const { record } = await storeWithThumbnail();

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=not-a-session` },
    });

    expectUnavailable(response.statusCode, response.json());
  });

  it('reports a record without either file as unavailable', async () => {
    const { record } = await storeTestImage(app);
    await app.mediaStorage.remove(record.storedFilename);

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expectUnavailable(response.statusCode, response.json());
  });
});

describe('ranges and videos', () => {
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

  const bytes = Buffer.from(
    Array.from({ length: 1_000 }, (_value, index) => index % 251),
  );

  const storeVideo = async (overrides: Partial<CreateMediaInput> = {}) => {
    const { record } = await storeTestVideo(app, overrides);
    await writeFile(
      app.mediaStorage.resolveMediaPath(record.storedFilename),
      bytes,
    );
    return record;
  };

  const storePoster = (storedFilename: string) =>
    writeFile(
      app.mediaStorage.resolveMediaPath(thumbnailFilename(storedFilename)),
      'poster bytes',
    );

  const get = async (url: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url,
      headers: { cookie: await createTestAdminSession(app), ...headers },
    });

  const ROUTES = [
    ['public', API_ROUTES.mediaContentById],
    ['administration', API_ROUTES.adminMediaContentById],
  ] as const;

  describe.each(ROUTES)('on the %s content route', (_name, toUrl) => {
    it.each([
      ['bytes=0-99', 0, 99],
      ['bytes=100-', 100, 999],
      ['bytes=-100', 900, 999],
      ['bytes=990-5000', 990, 999],
      ['bytes=-5000', 0, 999],
      ['bytes=999-999', 999, 999],
    ])('answers %s with that part', async (range, start, end) => {
      const { id } = await storeVideo();

      const response = await get(toUrl(id), { range });

      expect(response.statusCode).toBe(206);
      expect(response.headers).toMatchObject({
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/1000`,
        'content-type': 'video/mp4',
      });
      expect(response.rawPayload.equals(bytes.subarray(start, end + 1))).toBe(
        true,
      );
    });

    it.each(['bytes=1000-', 'bytes=5000-6000', 'bytes=-0'])(
      'refuses %s, which is outside the file',
      async (range) => {
        const { id } = await storeVideo();

        const response = await get(toUrl(id), { range });

        expect(response.statusCode).toBe(416);
        expect(response.headers['content-range']).toBe('bytes */1000');
        expect(response.headers['cache-control']).toBe('no-store');
        expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
          'range_not_satisfiable',
        );
      },
    );

    it.each(['bytes=0-1,5-9', 'bytes=9-5', 'bytes=-', 'items=0-5', 'bytes'])(
      'answers %s with the whole file',
      async (range) => {
        const { id } = await storeVideo();

        const response = await get(toUrl(id), { range });

        expect(response.statusCode).toBe(200);
        expect(response.headers['accept-ranges']).toBe('bytes');
        expect(response.headers['content-range']).toBeUndefined();
        expect(response.rawPayload.equals(bytes)).toBe(true);
      },
    );

    it('honors If-Range only for the same file', async () => {
      const { id } = await storeVideo();
      const read = async (validator: string) =>
        (await get(toUrl(id), { range: 'bytes=0-9', 'if-range': validator }))
          .statusCode;

      expect(await read(`"${id}"`)).toBe(206);
      expect(await read(`"${UNKNOWN_ID}"`)).toBe(200);
      expect(await read(`W/"${id}"`)).toBe(200);
      expect(await read('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(200);
    });

    it('describes the whole file to a HEAD request', async () => {
      const { id } = await storeVideo();

      const response = await app.inject({
        method: 'HEAD',
        url: toUrl(id),
        headers: {
          cookie: await createTestAdminSession(app),
          range: 'bytes=0-9',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-length']).toBe('1000');
      expect(response.rawPayload).toHaveLength(0);
    });
  });

  it('keeps a part cacheable and revalidates before looking at the range', async () => {
    const { id } = await storeVideo();
    const url = API_ROUTES.mediaContentById(id);

    const part = await get(url, { range: 'bytes=0-9' });
    expect(part.headers.etag).toBe(`"${id}"`);
    expect(part.headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );

    const revalidated = await get(url, {
      range: 'bytes=0-9',
      'if-none-match': `"${id}"`,
    });
    expect(revalidated.statusCode).toBe(304);
  });

  it('serves a photo in parts as well', async () => {
    const { record, bytes: photo } = await storeTestMedia(app);

    const response = await get(API_ROUTES.mediaContentById(record.id), {
      range: 'bytes=0-4',
    });

    expect(response.statusCode).toBe(206);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.rawPayload.equals(photo.subarray(0, 5))).toBe(true);
  });

  it('answers for a hidden or unfinished video as for an unknown one', async () => {
    const hidden = await storeVideo({ enabled: false });
    const processing = await storeVideo({ status: 'processing' });
    const failed = await storeVideo({ status: 'processing' });
    app.mediaRepository.markFailed(failed.id, 'internal');
    for (const { storedFilename } of [hidden, processing, failed]) {
      await storePoster(storedFilename);
    }

    const publicUrls = (id: string) => [
      API_ROUTES.mediaContentById(id),
      API_ROUTES.mediaPosterById(id),
      API_ROUTES.mediaDisplayVariantById(id, 1280),
    ];
    const adminUrls = (id: string) => [
      API_ROUTES.adminMediaContentById(id),
      API_ROUTES.adminMediaThumbnailById(id),
    ];
    const unknown = await get(API_ROUTES.mediaContentById(UNKNOWN_ID));
    expect(unknown.statusCode).toBe(404);

    for (const url of [
      ...publicUrls(hidden.id),
      ...publicUrls(processing.id),
      ...adminUrls(processing.id),
      ...publicUrls(failed.id),
      ...adminUrls(failed.id),
    ]) {
      for (const headers of [{}, { range: 'bytes=0-9' }]) {
        const response = await get(url, headers);
        expect(response.statusCode, url).toBe(404);
        expect(response.json()).toEqual(unknown.json());
        expect(response.headers['accept-ranges']).toBeUndefined();
      }
    }

    // An administrator can still watch a video that is only hidden.
    expect(
      (await get(API_ROUTES.adminMediaContentById(hidden.id))).statusCode,
    ).toBe(200);
  });

  it('serves the poster of a video and revalidates it', async () => {
    const { id, storedFilename } = await storeVideo();
    const url = API_ROUTES.mediaPosterById(id);

    expect((await app.inject(url)).statusCode).toBe(404);

    await storePoster(storedFilename);

    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['cache-control']).toBe('public, no-cache');
    expect(response.body).toBe('poster bytes');

    const revalidated = await app.inject({
      url,
      headers: { 'if-none-match': String(response.headers.etag) },
    });
    expect(revalidated.statusCode).toBe(304);
  });

  it('lets go of a response whose client left before it started', async () => {
    const { id } = await storeVideo();
    let file: OpenMediaFile | undefined;
    let stream: Readable | undefined;
    let response: ServerResponse | undefined;
    app.server.prependListener('request', (_request, raw: ServerResponse) => {
      response = raw;
    });
    const openForRead = app.mediaStorage.openForRead;
    vi.spyOn(app.mediaStorage, 'openForRead').mockImplementation(
      async (filename) => {
        client.destroy();
        await vi.waitFor(() => expect(response?.closed).toBe(true));
        file = await openForRead(filename);
        return (
          file && {
            ...file,
            stream: (range) => (stream = file!.stream(range)),
          }
        );
      },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const client = connect(
      (app.server.address() as AddressInfo).port,
      '127.0.0.1',
    );
    client.write(
      `GET ${API_ROUTES.mediaContentById(id)} HTTP/1.1\r\nHost: gallery\r\n\r\n`,
    );

    // The file is closed, and shutdown finds nothing left to cut off.
    await vi.waitFor(() => expect(stream?.closed).toBe(true));
    const destroy = vi.spyOn(response!, 'destroy');
    app.openMediaResponses.destroyAll();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('has no poster or display variant of the wrong kind', async () => {
    const photo = (await storeTestMedia(app)).record;
    await storePoster(photo.storedFilename);
    const video = await storeVideo();

    for (const url of [
      API_ROUTES.mediaPosterById(photo.id),
      API_ROUTES.mediaDisplayVariantById(video.id, 1280),
    ]) {
      expect((await app.inject(url)).statusCode).toBe(404);
    }
  });
});
