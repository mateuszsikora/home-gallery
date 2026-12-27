import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { API_ROUTES } from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { startThumbnailBackfill } from '../src/media/thumbnail-backfill.js';
import * as thumbnails from '../src/media/thumbnails.js';
import {
  THUMBNAIL_MAX_EDGE,
  thumbnailFilename,
} from '../src/media/thumbnails.js';
import {
  adminMutationHeaders,
  createShortTestClip,
  createTemporaryDataDirectory,
  createTestAdminSession,
  createTestConfig,
  removeTemporaryDataDirectory,
  storeTestImage,
  storeTestMedia,
  storeTestVideo,
} from './helpers.js';

describe('administration thumbnail backfill', () => {
  let dataDirectory: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    app = await createApp(createTestConfig(dataDirectory));
    // The pass started by this instance saw an empty library, so each test
    // drives its own against the records it stores.
    await app.thumbnailBackfill.finished;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await removeTemporaryDataDirectory(dataDirectory);
  });

  const backfill = () =>
    startThumbnailBackfill({
      log: app.log,
      mediaRepository: app.mediaRepository,
      mediaStorage: app.mediaStorage,
    });

  const readThumbnail = (storedFilename: string): Promise<Buffer> =>
    readFile(
      app.mediaStorage.resolveMediaPath(thumbnailFilename(storedFilename)),
    );

  it('writes a bounded thumbnail for media stored before the derivative existed', async () => {
    const { record } = await storeTestImage(app);

    await expect(backfill().finished).resolves.toEqual({
      created: 1,
      failed: 0,
      stopped: false,
    });

    const metadata = await sharp(
      await readThumbnail(record.storedFilename),
    ).metadata();
    expect(metadata.format).toBe('webp');
    expect(metadata.width).toBe(THUMBNAIL_MAX_EDGE);
    expect(metadata.height).toBe(360);
  });

  it('leaves an existing thumbnail untouched on a later pass', async () => {
    const { record } = await storeTestImage(app);

    await backfill().finished;
    const first = await readThumbnail(record.storedFilename);

    await expect(backfill().finished).resolves.toEqual({
      created: 0,
      failed: 0,
      stopped: false,
    });
    expect((await readThumbnail(record.storedFilename)).equals(first)).toBe(
      true,
    );
  });

  it('reports a record whose image cannot be read without failing the pass', async () => {
    // Stored bytes that are not a valid image stand in for a truncated or
    // unreadable file, which is the only per-record failure worth logging.
    await storeTestMedia(app);
    const readable = await storeTestImage(app);

    await expect(backfill().finished).resolves.toEqual({
      created: 1,
      failed: 1,
      stopped: false,
    });
    await expect(
      readThumbnail(readable.record.storedFilename),
    ).resolves.toBeDefined();
  });

  it('gives up instead of logging a line per photograph when storage fails', async () => {
    // A full volume or an unwritable media directory fails every record, which
    // unreadable stored bytes reproduce without touching the filesystem.
    for (let index = 0; index < 12; index += 1) {
      await storeTestMedia(app);
    }

    await expect(backfill().finished).resolves.toEqual({
      created: 0,
      failed: 10,
      stopped: true,
    });
  });

  it('is not stopped by unconverted videos ahead of a photograph', async () => {
    for (let index = 0; index < 12; index += 1) {
      const { record } = await storeTestVideo(app, { status: 'processing' });
      app.mediaRepository.markFailed(record.id, 'internal');
    }
    const { record } = await storeTestImage(app);

    await expect(backfill().finished).resolves.toEqual({
      created: 1,
      failed: 0,
      stopped: false,
    });
    await expect(readThumbnail(record.storedFilename)).resolves.toBeDefined();
  });

  it('rebuilds the missing preview of a converted video', async () => {
    const { record } = await storeTestVideo(app);
    await writeFile(
      app.mediaStorage.resolveMediaPath(record.storedFilename),
      await createShortTestClip(),
    );

    await expect(backfill().finished).resolves.toEqual({
      created: 1,
      failed: 0,
      stopped: false,
    });
    expect(
      await sharp(await readThumbnail(record.storedFilename)).metadata(),
    ).toMatchObject({ format: 'webp', width: 320, height: 180 });
    expect(await app.mediaStorage.pruneTemporaryFiles()).toBe(0);
  });

  it('kills ffmpeg when it is stopped while reading a video', async () => {
    const { record } = await storeTestVideo(app);
    const program = join(dataDirectory, 'ffmpeg');
    await writeFile(
      program,
      `#!/bin/sh\necho $$ > '${dataDirectory}/pid'\nexec sleep 30\n`,
    );
    await chmod(program, 0o755);
    vi.stubEnv('PATH', `${dataDirectory}${delimiter}${process.env['PATH']}`);

    try {
      const pass = backfill();
      const pid = await vi.waitFor(
        async () => {
          const value = Number(
            await readFile(join(dataDirectory, 'pid'), 'utf8'),
          );
          expect(value).toBeGreaterThan(0);
          return value;
        },
        { timeout: 5_000 },
      );
      await pass.stop();

      expect(() => process.kill(pid, 0)).toThrow('ESRCH');
      await expect(pass.finished).resolves.toEqual({
        created: 0,
        failed: 0,
        stopped: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(
      await app.mediaStorage.exists(thumbnailFilename(record.storedFilename)),
    ).toBe(false);
  });

  it('keeps going when bad files are spread through a healthy library', async () => {
    // Skips are the steady state once the first pass has run, so a threshold
    // that only reset on a creation would read eleven failures however far apart
    // as a broken volume and abandon the library at the same record on every
    // restart. No two failures here are adjacent.
    for (let index = 0; index < 11; index += 1) {
      await storeTestMedia(app);
      const settled = await storeTestMedia(app);
      await writeFile(
        app.mediaStorage.resolveMediaPath(
          thumbnailFilename(settled.record.storedFilename),
        ),
        'an existing derivative',
      );
    }

    const tail = await storeTestImage(app);

    await expect(backfill().finished).resolves.toEqual({
      created: 1,
      failed: 11,
      stopped: false,
    });
    await expect(
      app.mediaStorage.exists(thumbnailFilename(tail.record.storedFilename)),
    ).resolves.toBe(true);
  });

  it('skips a record deleted after the pass listed the library', async () => {
    const { record } = await storeTestImage(app);
    const survivor = await storeTestImage(app);

    const pass = backfill();
    app.mediaRepository.delete(record.id);

    await expect(pass.finished).resolves.toMatchObject({ stopped: false });
    await expect(
      app.mediaStorage.exists(
        thumbnailFilename(survivor.record.storedFilename),
      ),
    ).resolves.toBe(true);
    // Whichever side of the deletion the pass was on, it leaves no derivative
    // that nothing points at.
    await expect(
      app.mediaStorage.exists(thumbnailFilename(record.storedFilename)),
    ).resolves.toBe(false);
  });

  it('leaves no temporary files behind', async () => {
    await storeTestImage(app);
    await storeTestMedia(app);

    await backfill().finished;

    expect(await app.mediaStorage.pruneTemporaryFiles()).toBe(0);
  });

  it('starts no further work once shutdown asks it to stop', async () => {
    const first = await storeTestImage(app);
    const second = await storeTestImage(app);

    const pass = backfill();
    await pass.stop();

    // Not one downscale was started. A record whose turn had come but had not
    // begun encoding is abandoned rather than allowed to run into the shutdown
    // budget, and the next start picks it up.
    await expect(pass.finished).resolves.toEqual({
      created: 0,
      failed: 0,
      stopped: true,
    });
    for (const { record } of [first, second]) {
      await expect(
        app.mediaStorage.exists(thumbnailFilename(record.storedFilename)),
      ).resolves.toBe(false);
    }
    expect(await app.mediaStorage.pruneTemporaryFiles()).toBe(0);
  });

  it('leaves no thumbnail of a photo deleted while the server closes', async () => {
    const { record } = await storeTestImage(app);
    const gate = () => {
      let open = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    };
    const encode = gate();
    const variants = gate();
    const encoder = vi
      .spyOn(thumbnails, 'createThumbnail')
      .mockImplementation(async (_source, output) => {
        await encode.opened;
        await writeFile(output, 'a late thumbnail');
      });
    // An encode in flight, and a deletion that has got past its thumbnail.
    await app.close();
    app = await createApp(createTestConfig(dataDirectory));
    const storage = app.mediaStorage;
    const remove = storage.remove;
    vi.spyOn(storage, 'remove').mockImplementation(async (filename) => {
      if (filename.includes('.display-')) await variants.opened;
      return remove(filename);
    });
    await vi.waitFor(() => expect(encoder).toHaveBeenCalled());
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const session = await createTestAdminSession(app);
    const deletion = fetch(`${origin}${API_ROUTES.mediaById(record.id)}`, {
      method: 'DELETE',
      // An idle connection would keep the server from closing.
      headers: { ...adminMutationHeaders(session), connection: 'close' },
    });
    await vi.waitFor(() =>
      expect(storage.remove).toHaveBeenCalledWith(
        expect.stringContaining('.display-'),
      ),
    );

    const closing = app.close();
    try {
      await vi.waitFor(() => expect(app.server.listening).toBe(false), 4_000);
      encode.open();
      await app.thumbnailBackfill.finished;
    } finally {
      encode.open();
      variants.open();
    }

    expect((await deletion).status).toBe(204);
    await closing;
    expect(await readdir(storage.mediaDirectory)).toEqual([]);
  });

  it('resolves stop on its own deadline when a record will not finish', async () => {
    await storeTestMedia(app);
    // A downscale cannot be cancelled, so shutdown must not be held by one. A
    // storage call that never settles stands in for one that outlasts the grace
    // period.
    const hangingStorage = {
      ...app.mediaStorage,
      exists: () => new Promise<boolean>(() => undefined),
    };
    const pass = startThumbnailBackfill({
      log: app.log,
      mediaRepository: app.mediaRepository,
      mediaStorage: hangingStorage,
    });

    vi.useFakeTimers();

    try {
      const stopped = pass.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(stopped).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves the derivative it created after a restart', async () => {
    const { record, bytes } = await storeTestImage(app);

    await app.close();
    app = await createApp(createTestConfig(dataDirectory));
    await app.thumbnailBackfill.finished;

    const response = await app.inject({
      method: 'GET',
      url: API_ROUTES.adminMediaThumbnailById(record.id),
      headers: { cookie: await createTestAdminSession(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.byteLength).toBeLessThan(bytes.byteLength);
    expect((await sharp(response.rawPayload).metadata()).width).toBe(
      THUMBNAIL_MAX_EDGE,
    );
  });
});
