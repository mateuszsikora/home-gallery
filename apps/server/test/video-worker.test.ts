import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import {
  API_ROUTES,
  mediaRecordSchema,
  type MediaRecord,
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
import { thumbnailFilename } from '../src/media/thumbnails.js';
import * as converter from '../src/media/video-converter.js';
import { videoSourceFilename } from '../src/media/video-worker.js';
import {
  adminMutationHeaders,
  createShortTestClip,
  createTemporaryDataDirectory,
  createTestAdminSession,
  createTestConfig,
  removeTemporaryDataDirectory,
  storeTestVideo,
  uploadTestFile,
} from './helpers.js';

const FFMPEG = execFileSync('/bin/sh', ['-c', 'command -v ffmpeg'], {
  encoding: 'utf8',
}).trim();

describe('video worker', { timeout: 60_000 }, () => {
  let clip: Buffer;
  let photo: Buffer;
  let root: string;
  let dataDirectory: string;
  let app: FastifyInstance;

  beforeAll(async () => {
    clip = await createShortTestClip();
    photo = await sharp({
      create: { width: 16, height: 9, channels: 3, background: '#5284a2' },
    })
      .png()
      .toBuffer();
  });

  /**
   * An ffmpeg that writes down each conversion it is asked for, waits while the
   * `hold` file exists, and then does the work, unless the `fail` file holds an
   * exit code. Previews fail while the `no-preview` file exists.
   */
  const installFfmpeg = async (): Promise<void> => {
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'ffmpeg'),
      `#!/bin/sh
case "$*" in
  *-progress*)
    echo "$$ $*" >> '${root}/conversions'
    while [ -e '${root}/hold' ]; do sleep 0.05; done
    [ -e '${root}/fail' ] && exit "$(cat '${root}/fail')";;
  *-frames:v*)
    [ -e '${root}/no-preview' ] && exit 1;;
esac
exec '${FFMPEG}' "$@"
`,
    );
    await chmod(join(bin, 'ffmpeg'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
  };

  const set = (name: string, content = ''): Promise<void> =>
    writeFile(join(root, name), content);
  const unset = (name: string): Promise<void> =>
    rm(join(root, name), { force: true });

  /** The process and the media ID of every conversion started so far. */
  const conversions = async (): Promise<{ pid: number; id: string }[]> => {
    const log = join(root, 'conversions');
    if (!existsSync(log)) return [];

    return (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => ({
        pid: Number(line.split(' ')[0]),
        id: /([0-9a-f-]{36})\.source/u.exec(line)?.[1] ?? '',
      }));
  };
  const waitForConversions = (count: number): Promise<void> =>
    vi.waitFor(async () => expect(await conversions()).toHaveLength(count), {
      timeout: 20_000,
      interval: 20,
    });

  const uploadVideo = async (): Promise<MediaRecord> => {
    const response = await uploadTestFile(app, clip, {
      originalFilename: 'clip.mp4',
    });
    expect(response.statusCode).toBe(202);
    return mediaRecordSchema.parse(response.json());
  };

  const restart = async (): Promise<void> => {
    await app.close();
    app = await createApp(createTestConfig(dataDirectory));
  };

  const mediaFiles = async (): Promise<string[]> =>
    (await readdir(app.mediaStorage.mediaDirectory)).sort();
  const filesOf = ({ storedFilename }: MediaRecord): string[] => [
    storedFilename,
    thumbnailFilename(storedFilename),
  ];

  /** Stores a video that waits for its conversion while no worker knows it. */
  const storeUnconverted = async (): Promise<MediaRecord> => {
    const { record } = await storeTestVideo(app, { status: 'processing' });
    await app.mediaStorage.remove(record.storedFilename);
    await writeFile(
      app.mediaStorage.resolveMediaPath(videoSourceFilename(record.id)),
      clip,
    );
    return record;
  };

  beforeEach(async () => {
    root = await createTemporaryDataDirectory();
    dataDirectory = join(root, 'data');
    await installFfmpeg();
    app = await createApp(createTestConfig(dataDirectory));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    vi.unstubAllEnvs();
    await removeTemporaryDataDirectory(root);
  });

  it('accepts a video at once and converts it without blocking the server', async () => {
    await set('hold');

    const record = await uploadVideo();
    expect(record).toMatchObject({
      storedFilename: `${record.id}.mp4`,
      originalFilename: 'clip.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      status: 'processing',
      width: 320,
      height: 180,
      durationMs: 1_000,
    });
    await waitForConversions(1);
    // Out of `tmp`, which startup empties.
    expect(await mediaFiles()).toEqual([videoSourceFilename(record.id)]);

    expect((await uploadTestFile(app, photo)).statusCode).toBe(201);
    expect((await app.inject(API_ROUTES.health)).statusCode).toBe(200);
    expect(app.mediaRepository.findById(record.id)?.status).toBe('processing');

    await unset('hold');
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)).toMatchObject({
      status: 'ready',
      width: 320,
      height: 180,
      durationMs: 1_000,
    });
    expect(await mediaFiles()).toEqual(expect.arrayContaining(filesOf(record)));
    expect(await mediaFiles()).not.toContain(videoSourceFilename(record.id));
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);

    const poster = await app.inject(API_ROUTES.mediaPosterById(record.id));
    expect(await sharp(poster.rawPayload).metadata()).toMatchObject({
      format: 'webp',
      width: 320,
      height: 180,
    });
  });

  it('converts one video at a time, in upload order', async () => {
    await set('hold');
    const first = await uploadVideo();
    const second = await uploadVideo();
    await waitForConversions(1);
    // Long enough for a second job to have started, were it allowed to.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await conversions()).toHaveLength(1);

    await unset('hold');
    await app.videoWorker.finished;

    expect((await conversions()).map(({ id }) => id)).toEqual([
      first.id,
      second.id,
    ]);
    expect(app.mediaRepository.findById(second.id)?.status).toBe('ready');
  });

  it('survives more restarts than it has attempts', async () => {
    await set('hold');
    const record = await uploadVideo();

    for (let restarts = 1; restarts <= 4; restarts += 1) {
      await waitForConversions(restarts);
      const { pid } = (await conversions()).at(-1)!;
      await restart();
      expect(() => process.kill(pid, 0)).toThrow('ESRCH');
      expect(app.mediaRepository.findById(record.id)?.status).toBe(
        'processing',
      );
    }

    await unset('hold');
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('ready');
    expect(await mediaFiles()).toEqual(filesOf(record));
  });

  it('gives up on a video that took the server down three times', async () => {
    const record = await storeUnconverted();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      app.mediaRepository.countConversionAttempt(record.id);
    }

    await restart();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)).toMatchObject({
      status: 'failed',
      failureCode: 'interrupted',
    });
    expect(await conversions()).toEqual([]);
    expect(await mediaFiles()).toEqual([]);
  });

  it.each([
    ['unreadable', '69'],
    ['internal', '1'],
  ])('fails as %s when ffmpeg exits with %s', async (code, exitCode) => {
    await set('fail', exitCode);
    const record = await uploadVideo();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)).toMatchObject({
      status: 'failed',
      failureCode: code,
    });
    expect(await mediaFiles()).toEqual([]);
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('fails as timeout when the conversion stops progressing', async () => {
    vi.spyOn(converter, 'convertVideo').mockRejectedValue(
      new converter.VideoConversionTimeoutError(),
    );
    const record = await uploadVideo();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.failureCode).toBe(
      'timeout',
    );
    expect(await mediaFiles()).toEqual([]);
  });

  it('stops converting a deleted video and starts the next one', async () => {
    await set('hold');
    const deleted = await uploadVideo();
    const queued = await uploadVideo();
    const next = await uploadVideo();
    await waitForConversions(1);
    const { pid } = (await conversions())[0]!;
    const headers = adminMutationHeaders(await createTestAdminSession(app));

    for (const { id } of [deleted, queued]) {
      const response = await app.inject({
        method: 'DELETE',
        url: API_ROUTES.mediaById(id),
        headers,
      });
      expect(response.statusCode).toBe(204);
    }

    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    expect(await mediaFiles()).toEqual([videoSourceFilename(next.id)]);

    await unset('hold');
    await app.videoWorker.finished;

    expect((await conversions()).map(({ id }) => id)).toEqual([
      deleted.id,
      next.id,
    ]);
    expect(await mediaFiles()).toEqual(filesOf(next));
    expect(await readdir(app.mediaStorage.temporaryDirectory)).toEqual([]);
  });

  it('leaves nothing behind for a video deleted while it is published', async () => {
    const createTemporaryFile = app.mediaStorage.createTemporaryFile;
    const record = await storeUnconverted();
    vi.spyOn(app.mediaStorage, 'createTemporaryFile').mockImplementation(
      async () => {
        const temporary = await createTemporaryFile();
        return {
          ...temporary,
          commit: async (filename) => {
            app.mediaRepository.delete(record.id);
            return temporary.commit(filename);
          },
        };
      },
    );

    app.videoWorker.enqueue(record);
    await app.videoWorker.finished;

    expect(await mediaFiles()).toEqual([]);
  });

  it('removes originals at startup that nothing will convert', async () => {
    const { record } = await storeTestVideo(app);
    const orphan = '3f0f2c6c-2b1a-4a4f-9f2c-8f5a1d1c0f9b';
    for (const id of [record.id, orphan]) {
      await writeFile(
        app.mediaStorage.resolveMediaPath(videoSourceFilename(id)),
        clip,
      );
    }

    await restart();

    expect(await mediaFiles()).toEqual([record.storedFilename]);
  });

  it('publishes a video without a preview and makes it at the next start', async () => {
    await set('no-preview');
    const record = await uploadVideo();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('ready');
    expect(await mediaFiles()).toEqual([record.storedFilename]);

    await unset('no-preview');
    await restart();
    await app.thumbnailBackfill.finished;

    expect(await mediaFiles()).toEqual(filesOf(record));
  });

  it('keeps a ready video when its temporary files cannot be removed', async () => {
    await set('no-preview');
    const createTemporaryFile = app.mediaStorage.createTemporaryFile;
    const record = await storeUnconverted();
    vi.spyOn(app.mediaStorage, 'createTemporaryFile').mockImplementation(
      async () => ({
        ...(await createTemporaryFile()),
        discard: () => Promise.reject(new Error('simulated I/O error')),
      }),
    );

    app.videoWorker.enqueue(record);
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('ready');
    expect(await mediaFiles()).toEqual([record.storedFilename]);

    const stored = await readFile(
      app.mediaStorage.resolveMediaPath(record.storedFilename),
    );
    const response = await app.inject({
      url: API_ROUTES.mediaContentById(record.id),
      headers: { range: 'bytes=0-99' },
    });
    expect(response.statusCode).toBe(206);
    expect(response.rawPayload.equals(stored.subarray(0, 100))).toBe(true);
  });

  it('converts again after a restart when success cannot be recorded', async () => {
    vi.spyOn(app.mediaRepository, 'markReady').mockImplementationOnce(() => {
      throw new Error('simulated SQLITE_BUSY');
    });
    const record = await uploadVideo();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('processing');
    expect(await mediaFiles()).toContain(videoSourceFilename(record.id));

    await restart();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('ready');
    expect(await mediaFiles()).toEqual(filesOf(record));
    expect(
      (await app.inject(API_ROUTES.mediaContentById(record.id))).statusCode,
    ).toBe(200);
  });

  it('fails a video whose result cannot be stored', async () => {
    const createTemporaryFile = app.mediaStorage.createTemporaryFile;
    const record = await storeUnconverted();
    vi.spyOn(app.mediaStorage, 'createTemporaryFile').mockImplementation(
      async () => ({
        ...(await createTemporaryFile()),
        commit: () => Promise.reject(new Error('simulated full disk')),
      }),
    );

    app.videoWorker.enqueue(record);
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.failureCode).toBe(
      'internal',
    );
    expect(await mediaFiles()).toEqual([]);
  });

  it('keeps the original when the outcome cannot be recorded', async () => {
    await set('fail', '1');
    vi.spyOn(app.mediaRepository, 'markFailed').mockImplementation(() => {
      throw new Error('simulated database failure');
    });
    const record = await uploadVideo();
    await app.videoWorker.finished;

    expect(app.mediaRepository.findById(record.id)?.status).toBe('processing');
    expect(await mediaFiles()).toEqual([videoSourceFilename(record.id)]);
  });
});
