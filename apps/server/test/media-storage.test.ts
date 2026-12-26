import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createMediaStorage,
  MEDIA_DIRECTORY_NAME,
  TEMPORARY_DIRECTORY_NAME,
  UnsafeStoredFilenameError,
  type MediaStorage,
} from '../src/storage/media-storage.js';
import {
  createTemporaryDataDirectory,
  removeTemporaryDataDirectory,
} from './helpers.js';

describe('media storage', () => {
  let dataDirectory: string;
  let storage: MediaStorage;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
    storage = createMediaStorage(dataDirectory);
    await storage.initialize();
  });

  afterEach(async () => {
    await removeTemporaryDataDirectory(dataDirectory);
  });

  it('creates the media and temporary directories', async () => {
    expect(
      (await stat(join(dataDirectory, MEDIA_DIRECTORY_NAME))).isDirectory(),
    ).toBe(true);
    expect(
      (await stat(join(dataDirectory, TEMPORARY_DIRECTORY_NAME))).isDirectory(),
    ).toBe(true);
  });

  it('writes outside the media directory until the upload is committed', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');

    expect(temporary.path.startsWith(storage.temporaryDirectory)).toBe(true);
    expect(await readdir(storage.mediaDirectory)).toEqual([]);

    const target = await temporary.commit('committed.webp');

    expect(target).toBe(join(storage.mediaDirectory, 'committed.webp'));
    expect(await readdir(storage.mediaDirectory)).toEqual(['committed.webp']);
    expect(await readdir(storage.temporaryDirectory)).toEqual([]);
    expect(await readFile(target, 'utf8')).toBe('image-bytes');
  });

  it('leaves nothing behind when an upload is discarded', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'partial');
    await temporary.discard();

    expect(await readdir(storage.temporaryDirectory)).toEqual([]);
    expect(await readdir(storage.mediaDirectory)).toEqual([]);
  });

  it('allows discard to run after a successful commit', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('kept.webp');
    await temporary.discard();

    expect(await readdir(storage.mediaDirectory)).toEqual(['kept.webp']);
  });

  it('refuses to commit twice', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('once.webp');

    await expect(temporary.commit('twice.webp')).rejects.toThrow();
  });

  it('tolerates discarding an upload that never wrote a file', async () => {
    const temporary = await storage.createTemporaryFile();

    await expect(temporary.discard()).resolves.toBeUndefined();
  });

  it.each(['../escape.webp', 'nested/file.webp', '..', '.hidden.webp', ''])(
    'rejects the unsafe stored file name %j',
    async (storedFilename) => {
      expect(() => storage.resolveMediaPath(storedFilename)).toThrow(
        UnsafeStoredFilenameError,
      );
      await expect(storage.remove(storedFilename)).rejects.toThrow(
        UnsafeStoredFilenameError,
      );
    },
  );

  it('reports whether a stored file exists', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('present.webp');

    expect(await storage.exists('present.webp')).toBe(true);
    expect(await storage.exists('absent.webp')).toBe(false);
  });

  it('opens a stored file for reading with its size', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('readable.webp');

    const file = await storage.openForRead('readable.webp');

    expect(file?.size).toBe('image-bytes'.length);
    expect(file).toBeDefined();

    const chunks: Buffer[] = [];
    for await (const chunk of file?.stream() ?? []) {
      chunks.push(chunk as Buffer);
    }

    expect(Buffer.concat(chunks).toString()).toBe('image-bytes');
  });

  it('streams one part of a stored file, or none of it', async () => {
    await writeFile(storage.resolveMediaPath('partial.mp4'), '0123456789');

    const file = await storage.openForRead('partial.mp4');
    const chunks: Buffer[] = [];
    for await (const chunk of file?.stream({ start: 2, end: 4 }) ?? []) {
      chunks.push(chunk as Buffer);
    }

    expect(file?.size).toBe(10);
    expect(Buffer.concat(chunks).toString()).toBe('234');

    const unread = await storage.openForRead('partial.mp4');
    await expect(unread?.close()).resolves.toBeUndefined();
  });

  it('lists stored files by suffix', async () => {
    for (const name of ['a.source', 'a.mp4', 'b.source']) {
      await writeFile(storage.resolveMediaPath(name), 'bytes');
    }

    expect((await storage.listBySuffix('.source')).sort()).toEqual([
      'a.source',
      'b.source',
    ]);
  });

  it('reports a missing file instead of failing to open it', async () => {
    expect(await storage.openForRead('absent.webp')).toBeUndefined();
    await expect(storage.openForRead('../escape.webp')).rejects.toThrow(
      UnsafeStoredFilenameError,
    );
  });

  it('removes a stored file at most once', async () => {
    const temporary = await storage.createTemporaryFile();

    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('removable.webp');

    expect(await storage.remove('removable.webp')).toBe(true);
    expect(await storage.remove('removable.webp')).toBe(false);
  });

  it('stages a removal that can be restored after a database failure', async () => {
    const temporary = await storage.createTemporaryFile();
    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('restored.webp');

    const staged = await storage.stageRemoval('restored.webp');

    expect(staged).toBeDefined();
    expect(await storage.exists('restored.webp')).toBe(false);
    expect(await readdir(storage.temporaryDirectory)).toHaveLength(1);

    await staged?.restore();

    expect(await storage.exists('restored.webp')).toBe(true);
    expect(await readdir(storage.temporaryDirectory)).toEqual([]);
  });

  it('commits a staged removal without leaving a temporary file', async () => {
    const temporary = await storage.createTemporaryFile();
    await writeFile(temporary.path, 'image-bytes');
    await temporary.commit('deleted.webp');

    const staged = await storage.stageRemoval('deleted.webp');
    await staged?.commit();

    expect(await storage.exists('deleted.webp')).toBe(false);
    expect(await readdir(storage.temporaryDirectory)).toEqual([]);
  });

  it('prunes leftovers from interrupted uploads', async () => {
    const first = await storage.createTemporaryFile();
    const second = await storage.createTemporaryFile();

    await writeFile(first.path, 'partial');
    await writeFile(second.path, 'partial');

    expect(await storage.pruneTemporaryFiles()).toBe(2);
    expect(await readdir(storage.temporaryDirectory)).toEqual([]);
    expect(await storage.pruneTemporaryFiles()).toBe(0);
  });
});
