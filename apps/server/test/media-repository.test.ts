import { mediaRecordSchema } from '@home-gallery/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DatabaseConnection } from '../src/database/connection.js';
import {
  createMediaRepository,
  InvalidCursorError,
  type CreateMediaInput,
  type MediaRepository,
} from '../src/database/media-repository.js';
import { createMigratedDatabase } from './helpers.js';

const uploadInput = (
  index: number,
  overrides: Partial<CreateMediaInput> = {},
): CreateMediaInput => ({
  storedFilename: `photo-${index}.webp`,
  originalFilename: `photo-${index}.jpg`,
  mediaType: 'image',
  mimeType: 'image/webp',
  status: 'ready',
  source: 'telegram',
  width: 1920,
  height: 1080,
  ...overrides,
});

const videoInput = (
  index: number,
  overrides: Partial<CreateMediaInput> = {},
): CreateMediaInput =>
  uploadInput(index, {
    storedFilename: `video-${index}.mp4`,
    originalFilename: `video-${index}.mov`,
    mediaType: 'video',
    mimeType: 'video/mp4',
    status: 'processing',
    ...overrides,
  });

describe('media repository', () => {
  let database: DatabaseConnection;
  let repository: MediaRepository;

  beforeEach(() => {
    database = createMigratedDatabase();
    repository = createMediaRepository(database);
  });

  afterEach(() => {
    database.close();
  });

  it('creates a record with generated defaults', () => {
    const record = repository.create(uploadInput(1));

    expect(mediaRecordSchema.parse(record)).toEqual(record);
    expect(record.enabled).toBe(true);
    expect(record.sortOrder).toBe(0);
    expect(record.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(record.sourceId).toBeUndefined();
    expect(repository.findById(record.id)).toEqual(record);
  });

  it('appends new media to the end of the playlist', () => {
    repository.create(uploadInput(1));
    repository.create(uploadInput(2));

    expect(repository.create(uploadInput(3)).sortOrder).toBe(2);
    expect(repository.count()).toBe(3);
  });

  it('round-trips optional attribution', () => {
    const record = repository.create(
      uploadInput(1, { sourceId: '123456', authorName: 'Contributor' }),
    );

    expect(repository.findById(record.id)).toMatchObject({
      sourceId: '123456',
      authorName: 'Contributor',
    });
  });

  it('finds a record by its stored file name', () => {
    const record = repository.create(uploadInput(7));

    expect(repository.findByStoredFilename('photo-7.webp')).toEqual(record);
    expect(repository.findByStoredFilename('missing.webp')).toBeUndefined();
  });

  it('rejects a duplicate stored file name', () => {
    repository.create(uploadInput(1));

    expect(() => repository.create(uploadInput(1))).toThrow();
    expect(repository.count()).toBe(1);
  });

  it('paginates in playlist order', () => {
    const created = Array.from({ length: 5 }, (_unused, index) =>
      repository.create(uploadInput(index)),
    );

    const firstPage = repository.list({ limit: 2 });

    expect(firstPage.items.map((item) => item.id)).toEqual([
      created[0]?.id,
      created[1]?.id,
    ]);
    expect(firstPage.nextCursor).not.toBeNull();

    const secondPage = repository.list({
      limit: 2,
      ...(firstPage.nextCursor === null
        ? {}
        : { cursor: firstPage.nextCursor }),
    });

    expect(secondPage.items.map((item) => item.id)).toEqual([
      created[2]?.id,
      created[3]?.id,
    ]);

    const lastPage = repository.list({
      limit: 2,
      ...(secondPage.nextCursor === null
        ? {}
        : { cursor: secondPage.nextCursor }),
    });

    expect(lastPage.items.map((item) => item.id)).toEqual([created[4]?.id]);
    expect(lastPage.nextCursor).toBeNull();
  });

  it('caps the page size at the documented maximum', () => {
    for (let index = 0; index < 3; index += 1) {
      repository.create(uploadInput(index));
    }

    expect(repository.list({ limit: 1000 }).items).toHaveLength(3);
    expect(() => repository.list({ limit: 0 })).toThrow(RangeError);
  });

  it('rejects an unreadable cursor', () => {
    expect(() => repository.list({ cursor: 'not-a-cursor' })).toThrow(
      InvalidCursorError,
    );
  });

  it('lists only enabled media in playlist order', () => {
    const first = repository.create(uploadInput(1));
    const second = repository.create(uploadInput(2, { enabled: false }));
    const third = repository.create(uploadInput(3));

    expect(repository.listEnabled().map((item) => item.id)).toEqual([
      first.id,
      third.id,
    ]);
    expect(repository.findById(second.id)?.enabled).toBe(false);
  });

  it('updates the mutable fields only', () => {
    const first = repository.create(uploadInput(1));
    repository.create(uploadInput(2));

    const updated = repository.update(first.id, {
      enabled: false,
      sortOrder: 1,
    });

    expect(updated).toMatchObject({
      id: first.id,
      enabled: false,
      sortOrder: 1,
      storedFilename: first.storedFilename,
    });
  });

  it('moves a record to the requested position and closes the gap', () => {
    const first = repository.create(uploadInput(1));
    const second = repository.create(uploadInput(2));
    const third = repository.create(uploadInput(3));
    const fourth = repository.create(uploadInput(4));

    repository.update(fourth.id, { sortOrder: 1 });

    expect(repository.list().items).toMatchObject([
      { id: first.id, sortOrder: 0 },
      { id: fourth.id, sortOrder: 1 },
      { id: second.id, sortOrder: 2 },
      { id: third.id, sortOrder: 3 },
    ]);
  });

  it('moves a record to the end when the position is past the last one', () => {
    const first = repository.create(uploadInput(1));
    const second = repository.create(uploadInput(2));
    const third = repository.create(uploadInput(3));

    expect(repository.update(first.id, { sortOrder: 999 })?.sortOrder).toBe(2);
    expect(repository.list().items.map((item) => item.id)).toEqual([
      second.id,
      third.id,
      first.id,
    ]);
  });

  it('keeps the playlist stable when the same move is repeated', () => {
    repository.create(uploadInput(1));
    repository.create(uploadInput(2));
    const third = repository.create(uploadInput(3));

    repository.update(third.id, { sortOrder: 0 });
    const afterFirstMove = repository.list().items;
    repository.update(third.id, { sortOrder: 0 });

    expect(repository.list().items).toEqual(afterFirstMove);
  });

  it('renumbers the remaining media after a deletion', () => {
    const first = repository.create(uploadInput(1));
    repository.create(uploadInput(2));
    repository.create(uploadInput(3));

    repository.delete(first.id);

    expect(repository.list().items.map((item) => item.sortOrder)).toEqual([
      0, 1,
    ]);
    expect(repository.create(uploadInput(4)).sortOrder).toBe(2);
  });

  it('leaves a record untouched for an empty update', () => {
    const record = repository.create(uploadInput(1));

    expect(repository.update(record.id, {})).toEqual(record);
  });

  it('reports a missing record instead of creating one', () => {
    expect(
      repository.update('9f5a6f0e-6d2f-4d5e-9a2b-2b6a2c1d4e5f', {
        enabled: false,
      }),
    ).toBeUndefined();
    expect(
      repository.findById('9f5a6f0e-6d2f-4d5e-9a2b-2b6a2c1d4e5f'),
    ).toBeUndefined();
    expect(repository.count()).toBe(0);
  });

  it('rejects a negative sort order', () => {
    const record = repository.create(uploadInput(1));

    expect(() => repository.update(record.id, { sortOrder: -1 })).toThrow(
      RangeError,
    );
    expect(repository.findById(record.id)?.sortOrder).toBe(0);
  });

  it('deletes a record once', () => {
    const record = repository.create(uploadInput(1));

    expect(repository.delete(record.id)).toBe(true);
    expect(repository.delete(record.id)).toBe(false);
    expect(repository.findById(record.id)).toBeUndefined();
  });

  describe('videos', () => {
    const converted = { width: 1_280, height: 720, durationMs: 14_200 };

    it('plays only what is ready and lists everything', () => {
      const photo = repository.create(uploadInput(1));
      const processing = repository.create(videoInput(2));
      const failed = repository.create(videoInput(3));
      const ready = repository.create(
        videoInput(4, { status: 'ready', durationMs: 1_000 }),
      );
      repository.markFailed(failed.id, 'timeout');

      const ids = (items: { id: string }[]) => items.map(({ id }) => id);
      expect(ids(repository.listEnabled())).toEqual([photo.id, ready.id]);
      expect(ids(repository.list().items)).toEqual([
        photo.id,
        processing.id,
        failed.id,
        ready.id,
      ]);
      expect(repository.findById(processing.id)).toEqual(processing);
      expect(repository.findById(ready.id)).toEqual(ready);
      expect(repository.count()).toBe(4);
    });

    it('lists videos to convert in upload order', () => {
      const uploadedAt = '2026-01-01T00:00:00.000Z';
      const second = repository.create(videoInput(1, { uploadedAt }));
      const third = repository.create(videoInput(2, { uploadedAt }));
      const first = repository.create(
        videoInput(3, { uploadedAt: '2025-12-31T00:00:00.000Z' }),
      );
      repository.create(uploadInput(4));
      // Reordering the playlist has no bearing on the queue.
      repository.update(third.id, { sortOrder: 0 });

      expect(repository.listProcessing().map(({ id }) => id)).toEqual([
        first.id,
        second.id,
        third.id,
      ]);
    });

    it('counts attempts and takes them back', () => {
      const { id } = repository.create(videoInput(1));

      expect(repository.countConversionAttempt(id)).toBe(1);
      expect(repository.countConversionAttempt(id)).toBe(2);
      repository.returnConversionAttempt(id);
      expect(repository.countConversionAttempt(id)).toBe(2);

      for (let index = 0; index < 5; index += 1) {
        repository.returnConversionAttempt(id);
      }
      expect(repository.countConversionAttempt(id)).toBe(1);
      expect(repository.findById(id)).not.toHaveProperty('conversionAttempts');
    });

    it('records how a conversion ended', () => {
      const first = repository.create(videoInput(1));
      const second = repository.create(videoInput(2));

      expect(repository.markReady(first.id, converted)).toEqual({
        ...first,
        ...converted,
        status: 'ready',
      });
      expect(repository.markFailed(second.id, 'unreadable')).toEqual({
        ...second,
        status: 'failed',
        failureCode: 'unreadable',
      });
      expect(repository.listProcessing()).toEqual([]);
    });

    it('changes nothing that is not being converted', () => {
      const photo = repository.create(uploadInput(1));
      const deleted = repository.create(videoInput(2));
      repository.delete(deleted.id);

      for (const { id } of [photo, deleted]) {
        expect(repository.countConversionAttempt(id)).toBeUndefined();
        expect(repository.markReady(id, converted)).toBeUndefined();
        expect(repository.markFailed(id, 'internal')).toBeUndefined();
      }
      expect(repository.findById(photo.id)).toEqual(photo);
    });
  });
});
