import { randomBytes } from 'node:crypto';
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  API_ROUTES,
  apiErrorBodySchema,
  mediaRecordSchema,
} from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createApp } from '../src/app.js';
import {
  THUMBNAIL_MAX_EDGE,
  thumbnailFilename,
} from '../src/media/thumbnails.js';
import * as converter from '../src/media/video-converter.js';
import {
  adminMutationHeaders,
  approveTestContributor,
  createShortTestClip,
  createTemporaryDataDirectory,
  createTestClip,
  createTestAdminSession,
  createTestConfig,
  removeTemporaryDataDirectory,
  TEST_INGESTION_TOKEN,
} from './helpers.js';

const APPROVED_TELEGRAM_USER_ID = '123456';

interface MultipartField {
  name: string;
  value: string;
}

interface MultipartFile {
  bytes: Buffer;
  fieldName?: string;
  filename?: string;
  mimeType?: string;
  first?: boolean;
}

const multipartBody = (
  fields: readonly MultipartField[],
  file?: MultipartFile,
): { boundary: string; payload: Buffer } => {
  const boundary = 'home-gallery-test-boundary';
  const chunks: Buffer[] = [];
  const append = (value: string | Buffer) => {
    chunks.push(typeof value === 'string' ? Buffer.from(value) : value);
  };

  const appendFile = () => {
    if (file === undefined) {
      return;
    }

    append(`--${boundary}\r\n`);
    append(
      `Content-Disposition: form-data; name="${file.fieldName ?? 'file'}"; filename="${file.filename ?? 'upload.bin'}"\r\n`,
    );
    append(
      `Content-Type: ${file.mimeType ?? 'application/octet-stream'}\r\n\r\n`,
    );
    append(file.bytes);
    append('\r\n');
  };

  if (file?.first) {
    appendFile();
  }

  for (const field of fields) {
    append(`--${boundary}\r\n`);
    append(`Content-Disposition: form-data; name="${field.name}"\r\n\r\n`);
    append(field.value);
    append('\r\n');
  }

  if (file !== undefined && !file.first) {
    appendFile();
  }

  append(`--${boundary}--\r\n`);

  return { boundary, payload: Buffer.concat(chunks) };
};

const validFields = (
  overrides: Partial<
    Record<'originalFilename' | 'source' | 'sourceId' | 'authorName', string>
  > = {},
): MultipartField[] =>
  Object.entries({
    originalFilename: 'family-photo.png',
    source: 'telegram',
    sourceId: APPROVED_TELEGRAM_USER_ID,
    authorName: 'Gallery contributor',
    ...overrides,
  }).map(([name, value]) => ({ name, value }));

const createImage = (
  format: 'gif' | 'jpeg' | 'png' | 'webp' = 'png',
): Promise<Buffer> => {
  const image = sharp({
    create: {
      width: 16,
      height: 9,
      channels: 3,
      background: { r: 15, g: 90, b: 180 },
    },
  });

  return image[format]().toBuffer();
};

describe('POST /api/media', () => {
  let dataDirectory: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    app = await createApp(createTestConfig(dataDirectory));
    approveTestContributor(app, APPROVED_TELEGRAM_USER_ID);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await removeTemporaryDataDirectory(dataDirectory);
  });

  const upload = async (
    fields: readonly MultipartField[],
    file?: MultipartFile,
    token: string | null = TEST_INGESTION_TOKEN,
  ) => {
    const { boundary, payload } = multipartBody(fields, file);

    return app.inject({
      method: 'POST',
      url: API_ROUTES.media,
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      payload,
    });
  };

  const expectEmptyStorage = async () => {
    expect(await readdir(app.mediaStorage.mediaDirectory)).toEqual([]);
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
    expect(app.mediaRepository.count()).toBe(0);
  };

  it('queues display variants after a successful upload', async () => {
    const bytes = await sharp({
      create: { width: 1600, height: 1200, channels: 3, background: '#5284a2' },
    })
      .jpeg()
      .toBuffer();
    const response = await upload(validFields(), { bytes });
    expect(response.statusCode).toBe(201);
    await app.displayVariantWorker.finished;
    const playlist = (await app.inject(API_ROUTES.playlist)).json();
    expect(playlist.items[0].variants).toEqual([
      {
        contentUrl: API_ROUTES.mediaDisplayVariantById(
          response.json().id,
          1280,
        ),
        width: 1280,
        height: 960,
      },
    ]);
  });

  it('stores a verified image as normalized WebP and returns its metadata', async () => {
    const response = await upload(validFields(), {
      bytes: await createImage('png'),
      filename: 'untrusted-name.jpg',
      mimeType: 'image/jpeg',
      first: true,
    });

    expect(response.statusCode).toBe(201);
    const record = mediaRecordSchema.parse(response.json());
    expect(record).toMatchObject({
      originalFilename: 'family-photo.png',
      mediaType: 'image',
      mimeType: 'image/webp',
      status: 'ready',
      source: 'telegram',
      sourceId: '123456',
      authorName: 'Gallery contributor',
      enabled: true,
      sortOrder: 0,
      width: 16,
      height: 9,
    });
    expect(record.storedFilename).toBe(`${record.id}.webp`);
    expect(app.mediaRepository.findById(record.id)).toEqual(record);

    const storedPath = app.mediaStorage.resolveMediaPath(record.storedFilename);
    const metadata = await sharp(await readFile(storedPath)).metadata();
    expect(metadata.format).toBe('webp');
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('stores a bounded preview thumbnail next to the normalized image', async () => {
    const response = await upload(validFields(), {
      // Noise stands in for photographic detail, so the stored image is
      // measurably larger than the thumbnail derived from it.
      bytes: await sharp({
        create: {
          width: 1_200,
          height: 900,
          channels: 3,
          background: { r: 15, g: 90, b: 180 },
          noise: { type: 'gaussian', mean: 128, sigma: 30 },
        },
      })
        .webp()
        .toBuffer(),
      filename: 'large.webp',
      mimeType: 'image/webp',
    });

    expect(response.statusCode).toBe(201);
    const record = mediaRecordSchema.parse(response.json());
    const thumbnailPath = app.mediaStorage.resolveMediaPath(
      thumbnailFilename(record.storedFilename),
    );
    const thumbnail = await readFile(thumbnailPath);
    const metadata = await sharp(thumbnail).metadata();

    expect(metadata.format).toBe('webp');
    expect(metadata.width).toBe(THUMBNAIL_MAX_EDGE);
    expect(metadata.height).toBe(360);
    expect(thumbnail.byteLength).toBeLessThan(
      (await readFile(app.mediaStorage.resolveMediaPath(record.storedFilename)))
        .byteLength,
    );
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('keeps an upload whose thumbnail cannot be written', async () => {
    const thumbnails = await import('../src/media/thumbnails.js');
    vi.spyOn(thumbnails, 'createThumbnail').mockRejectedValue(
      new Error('simulated encoder failure'),
    );

    const response = await upload(validFields(), {
      bytes: await createImage('png'),
    });

    expect(response.statusCode).toBe(201);
    const record = mediaRecordSchema.parse(response.json());
    expect(app.mediaRepository.findById(record.id)).toEqual(record);
    expect(await readdir(app.mediaStorage.mediaDirectory)).toEqual([
      record.storedFilename,
    ]);
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('trusts verified bytes instead of the claimed filename or content type', async () => {
    const escapedName = `escaped-${crypto.randomUUID()}.png`;
    const escapedPath = join(dataDirectory, '..', escapedName);
    const response = await upload(
      validFields({ originalFilename: `../../${escapedName}`, source: 'api' }),
      {
        bytes: await createImage('webp'),
        filename: '../../not-an-image.txt',
        mimeType: 'text/plain',
      },
    );

    expect(response.statusCode).toBe(201);
    const record = mediaRecordSchema.parse(response.json());
    expect(record.mimeType).toBe('image/webp');
    expect(record.storedFilename).toMatch(/^[0-9a-f-]+\.webp$/u);
    await expect(access(escapedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects the request before reading media when authorization is missing', async () => {
    const response = await upload(
      validFields(),
      { bytes: await createImage() },
      null,
    );

    expect(response.statusCode).toBe(401);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'unauthorized',
    );
    await expectEmptyStorage();
  });

  it('bounds authenticated upload attempts without limiting playlist reads', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, {
        uploadRateLimit: { max: 2, windowMs: 60_000 },
      }),
    );

    expect((await upload(validFields())).statusCode).toBe(422);
    expect((await upload(validFields())).statusCode).toBe(422);

    const limited = await upload(validFields());
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect(apiErrorBodySchema.parse(limited.json()).error.code).toBe(
      'rate_limited',
    );
    expect(
      (await app.inject({ method: 'GET', url: API_ROUTES.playlist }))
        .statusCode,
    ).toBe(200);
  });

  it('rejects missing or invalid upload metadata and removes temporary files', async () => {
    const response = await upload(validFields({ source: 'unknown-source' }), {
      bytes: await createImage(),
    });

    expect(response.statusCode).toBe(422);
    const body = apiErrorBodySchema.parse(response.json());
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.issues).toContainEqual(
      expect.objectContaining({ path: 'source' }),
    );
    await expectEmptyStorage();
  });

  it('requires exactly one file field', async () => {
    const response = await upload(validFields());

    expect(response.statusCode).toBe(422);
    expect(apiErrorBodySchema.parse(response.json()).error).toMatchObject({
      code: 'validation_failed',
      issues: [{ path: 'file' }],
    });
    await expectEmptyStorage();
  });

  it.each([
    ['a pending contributor', '654321'],
    ['an unknown contributor', '999999'],
    ['an unidentified sender', undefined],
  ])('refuses Telegram media from %s', async (_case, sourceId) => {
    app.telegramContributorRepository.register({ telegramUserId: '654321' });

    const response = await upload(
      validFields()
        .filter((field) => sourceId !== undefined || field.name !== 'sourceId')
        .map((field) =>
          field.name === 'sourceId' && sourceId !== undefined
            ? { ...field, value: sourceId }
            : field,
        ),
      {
        bytes: await createImage('png'),
        filename: 'family-photo.png',
        mimeType: 'image/png',
      },
    );

    expect(response.statusCode).toBe(403);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'contributor_not_approved',
    );
    await expectEmptyStorage();
  });

  it('accepts Telegram media once the contributor is approved', async () => {
    app.telegramContributorRepository.register({ telegramUserId: '654321' });

    const pending = await upload(validFields({ sourceId: '654321' }), {
      bytes: await createImage('png'),
      filename: 'family-photo.png',
      mimeType: 'image/png',
    });
    expect(pending.statusCode).toBe(403);

    app.telegramContributorRepository.decide('654321', 'approved');

    const approved = await upload(validFields({ sourceId: '654321' }), {
      bytes: await createImage('png'),
      filename: 'family-photo.png',
      mimeType: 'image/png',
    });

    expect(approved.statusCode).toBe(201);
    expect(mediaRecordSchema.parse(approved.json()).sourceId).toBe('654321');
  });

  it('stores an administration upload without a Telegram contributor', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { allowAdministrationUploads: true }),
    );

    const response = await upload(
      [
        { name: 'originalFilename', value: 'family-photo.png' },
        { name: 'source', value: 'admin' },
      ],
      {
        bytes: await createImage('png'),
        filename: 'family-photo.png',
        mimeType: 'image/png',
      },
    );

    expect(response.statusCode).toBe(201);
  });

  it('names the deployment setting when a browser upload is refused', async () => {
    const { boundary, payload } = multipartBody(
      [
        { name: 'originalFilename', value: 'family-photo.png' },
        { name: 'source', value: 'admin' },
      ],
      {
        bytes: await createImage('png'),
        filename: 'family-photo.png',
        mimeType: 'image/png',
      },
    );

    const response = await app.inject({
      method: 'POST',
      url: API_ROUTES.media,
      headers: {
        ...adminMutationHeaders(await createTestAdminSession(app)),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });

    // 401 would tell the administration app the session expired, which it has
    // not; the deployment simply does not accept uploads from a browser. The
    // code says which of this route's several 403 guards refused, so the app
    // does not have to read that cause out of the status.
    expect(response.statusCode).toBe(403);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'administration_ingestion_disabled',
    );
    await expectEmptyStorage();
  });

  it('separates a missing CSRF header from a disabled upload capability', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { allowAdministrationUploads: true }),
    );

    const { boundary, payload } = multipartBody(
      [
        { name: 'originalFilename', value: 'family-photo.png' },
        { name: 'source', value: 'admin' },
      ],
      {
        bytes: await createImage('png'),
        filename: 'family-photo.png',
        mimeType: 'image/png',
      },
    );

    const response = await app.inject({
      method: 'POST',
      url: API_ROUTES.media,
      headers: {
        cookie: await createTestAdminSession(app),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });

    // Both guards answer 403 on this route, so a client that told them apart by
    // status would report a missing header as a capability the server withdrew.
    expect(response.statusCode).toBe(403);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'csrf_required',
    );
    await expectEmptyStorage();
  });

  it('rejects supported-by-Sharp formats outside the upload allowlist', async () => {
    const response = await upload(validFields(), {
      bytes: await createImage('gif'),
      filename: 'animation.gif',
      mimeType: 'image/gif',
    });

    expect(response.statusCode).toBe(415);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'unsupported_media_type',
    );
    await expectEmptyStorage();
  });

  it('rejects corrupt image data with a stable validation error', async () => {
    const response = await upload(validFields(), {
      bytes: Buffer.from('corrupt image data'),
      filename: 'corrupt.jpg',
      mimeType: 'image/jpeg',
    });

    expect(response.statusCode).toBe(422);
    expect(apiErrorBodySchema.parse(response.json()).error).toMatchObject({
      code: 'validation_failed',
      issues: [{ path: 'file' }],
    });
    await expectEmptyStorage();
  });

  it('enforces the configured byte limit and cleans up a partial upload', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { maxUploadBytes: 50 }),
    );

    const response = await upload(validFields(), {
      bytes: await createImage('png'),
      filename: 'too-large.png',
      mimeType: 'image/png',
    });

    expect(response.statusCode).toBe(413);
    expect(apiErrorBodySchema.parse(response.json()).error).toEqual({
      code: 'payload_too_large',
      message: 'The uploaded file exceeds the 50 byte limit',
    });
    await expectEmptyStorage();
  });

  it('applies a changed limit to photos and videos without a restart', async () => {
    const mebibyte = 1024 * 1024;
    vi.spyOn(converter, 'convertVideo').mockRejectedValue(new Error('no'));
    // Bytes after the end of a PNG, and a `free` atom after the movie, make a
    // file larger without changing what it shows.
    const padding = Buffer.alloc(mebibyte);
    const freeAtom = Buffer.alloc(mebibyte);
    freeAtom.writeUInt32BE(freeAtom.length);
    freeAtom.write('free', 4, 'latin1');
    const files = [
      { bytes: Buffer.concat([await createImage(), padding]), accepted: 201 },
      {
        bytes: Buffer.concat([await createShortTestClip(), freeAtom]),
        accepted: 202,
      },
    ];

    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { maxUploadBytes: 3 * mebibyte }),
    );

    for (const { bytes, accepted } of files) {
      app.settingsRepository.update({ maxUploadBytes: mebibyte });
      const refused = await upload(validFields(), { bytes });
      expect(refused.statusCode).toBe(413);
      expect(refused.json().error.message).toContain(`${mebibyte} byte limit`);

      app.settingsRepository.update({ maxUploadBytes: 2 * mebibyte });
      expect((await upload(validFields(), { bytes })).statusCode).toBe(
        accepted,
      );

      // Above the stored limit, so only the restored default accepts it.
      const larger = { bytes: Buffer.concat([bytes, freeAtom]) };
      expect((await upload(validFields(), larger)).statusCode).toBe(413);
      app.settingsRepository.update({ maxUploadBytes: null });
      expect((await upload(validFields(), larger)).statusCode).toBe(accepted);
    }

    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  }, 60_000);

  it("streams files larger than Fastify's default one-megabyte body limit", async () => {
    const width = 640;
    const height = 640;
    const bytes = await sharp(randomBytes(width * height * 3), {
      raw: { width, height, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(bytes.length).toBeGreaterThan(1024 * 1024);

    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { maxUploadBytes: bytes.length + 1 }),
    );

    const response = await upload(validFields(), {
      bytes,
      filename: 'large.png',
      mimeType: 'image/png',
    });

    expect(response.statusCode).toBe(201);
    expect(mediaRecordSchema.parse(response.json())).toMatchObject({
      width,
      height,
    });
  });

  it('rejects uploads when the configured stored-file limit is exhausted', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { maxStoredFiles: 1 }),
    );
    const file = { bytes: await createImage(), filename: 'photo.png' };

    expect((await upload(validFields(), file)).statusCode).toBe(201);
    const response = await upload(validFields(), file);

    expect(response.statusCode).toBe(409);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'conflict',
    );
    expect(app.mediaRepository.count()).toBe(1);
    // The normalized image and its preview thumbnail.
    expect(await readdir(app.mediaStorage.mediaDirectory)).toHaveLength(2);
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('reserves capacity across concurrent uploads', async () => {
    await app.close();
    app = await createApp(
      createTestConfig(dataDirectory, { maxStoredFiles: 1 }),
    );
    const file = { bytes: await createImage('jpeg'), filename: 'photo.jpg' };

    const responses = await Promise.all([
      upload(validFields(), file),
      upload(validFields(), file),
    ]);

    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([
      201, 409,
    ]);
    expect(app.mediaRepository.count()).toBe(1);
    // The normalized image and its preview thumbnail.
    expect(await readdir(app.mediaStorage.mediaDirectory)).toHaveLength(2);
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('removes the normalized file and its thumbnail when the database write fails', async () => {
    vi.spyOn(app.mediaRepository, 'create').mockImplementation(() => {
      throw new Error('simulated database failure');
    });

    const response = await upload(validFields(), {
      bytes: await createImage(),
      filename: 'photo.png',
    });

    expect(response.statusCode).toBe(500);
    expect(apiErrorBodySchema.parse(response.json()).error.code).toBe(
      'internal_error',
    );
    await expectEmptyStorage();
  });

  describe('videos', { timeout: 60_000 }, () => {
    let clip: Buffer;
    const refused: Record<string, Buffer> = {};

    beforeAll(async () => {
      const source = (size: string): string[] => [
        ...['-i', `testsrc2=s=${size}:r=2:d=1`],
      ];
      const h264 = ['-c:v', 'libx264', '-preset', 'ultrafast'];
      const entries = await Promise.all([
        createTestClip([...source('64x64'), '-c:v', 'prores_ks'], 'mov'),
        createTestClip([...source('64x64'), '-c:v', 'mjpeg'], 'mkv'),
        createTestClip(['-i', 'sine=d=1', '-c:a', 'aac']),
        // A still picture, to stay below the upload limit of these tests.
        createTestClip(['-i', 'color=gray:s=64x64:r=1:d=601', ...h264]),
        createTestClip([...source('4098x64'), ...h264]),
      ]);
      clip = await createShortTestClip();
      ['prores', 'matroska', 'sound', 'long', 'wide'].forEach((name, index) => {
        refused[name] = entries[index]!;
      });
      refused['truncated'] = clip.subarray(0, clip.byteLength / 2);
    });

    it.each([
      ['prores', 415, 'PRORES video format is not supported'],
      ['matroska', 415, 'use MP4 or QuickTime'],
      ['sound', 415, 'contains no video'],
      ['truncated', 422, 'not a readable MP4 or QuickTime video'],
      ['long', 422, 'longer than 10 minutes'],
      ['wide', 422, 'larger than 4096 pixels'],
    ])('refuses a %s file and says why', async (name, status, reason) => {
      const response = await upload(validFields(), { bytes: refused[name]! });

      expect(response.statusCode).toBe(status);
      const { error } = apiErrorBodySchema.parse(response.json());
      expect(error.code).toBe(
        status === 415 ? 'unsupported_media_type' : 'validation_failed',
      );
      expect(error.message).toContain(reason);
      await expectEmptyStorage();
    });

    it.each(['free', 'wide'])(
      'accepts a QuickTime file that starts with a %s atom',
      async (type) => {
        vi.spyOn(converter, 'convertVideo').mockRejectedValue(new Error('no'));
        // As old cameras wrote them. The atom keeps its size, so that the
        // offsets in the index stay right.
        const bytes = Buffer.from(clip);
        expect(bytes.toString('latin1', 4, 8)).toBe('ftyp');
        bytes.write(type, 4, 'latin1');

        const response = await upload(validFields(), { bytes });

        expect(response.statusCode).toBe(202);
        expect(mediaRecordSchema.parse(response.json())).toMatchObject({
          mediaType: 'video',
          width: 320,
          height: 180,
        });
      },
    );

    it('refuses an unapproved contributor before probing the file', async () => {
      const identify = vi.spyOn(converter, 'identifyMediaBrand');
      const probe = vi.spyOn(converter, 'probeVideo');

      const response = await upload(validFields({ sourceId: '999999' }), {
        bytes: clip,
      });

      expect(response.statusCode).toBe(403);
      expect(identify).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      await expectEmptyStorage();
    });

    it('removes the original when the database write fails', async () => {
      vi.spyOn(app.mediaRepository, 'create').mockImplementation(() => {
        throw new Error('simulated database failure');
      });

      const response = await upload(validFields(), { bytes: clip });

      expect(response.statusCode).toBe(500);
      await expectEmptyStorage();
    });

    it('does not blame the file when ffmpeg is unavailable', async () => {
      vi.spyOn(converter, 'probeVideo').mockRejectedValue(
        new converter.VideoToolError('Could not run ffprobe'),
      );

      const response = await upload(validFields(), { bytes: clip });

      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('ffprobe');
      await expectEmptyStorage();
    });

    it('counts videos in every state toward the stored-file limit', async () => {
      await app.close();
      app = await createApp(
        createTestConfig(dataDirectory, { maxStoredFiles: 1 }),
      );
      vi.spyOn(converter, 'convertVideo').mockRejectedValue(new Error('no'));

      expect((await upload(validFields(), { bytes: clip })).statusCode).toBe(
        202,
      );
      expect((await upload(validFields(), { bytes: clip })).statusCode).toBe(
        409,
      );
      await app.videoWorker.finished;
      expect(app.mediaRepository.list().items[0]?.status).toBe('failed');
      expect(
        (await upload(validFields(), { bytes: await createImage() }))
          .statusCode,
      ).toBe(409);
    });
  });
});
