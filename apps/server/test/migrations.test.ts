import { DEFAULT_ADMIN_SETTINGS } from '@home-gallery/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openDatabase,
  type DatabaseConnection,
} from '../src/database/connection.js';
import { createMediaRepository } from '../src/database/media-repository.js';
import { LATEST_SCHEMA_VERSION, migrate } from '../src/database/migrations.js';
import { createSettingsRepository } from '../src/database/settings-repository.js';

/** The `media` table exactly as version 5 left it, and how it was written to. */
const createVersion5Media = (database: DatabaseConnection): void => {
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (1, 'a', ''), (2, 'b', ''), (3, 'c', ''), (4, 'd', ''), (5, 'e', '');

    CREATE TABLE gallery_settings (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE media (
      id TEXT PRIMARY KEY,
      stored_filename TEXT NOT NULL UNIQUE,
      original_filename TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image')),
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/webp')),
      uploaded_at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('telegram', 'admin', 'api')),
      source_id TEXT,
      author_name TEXT,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
      width INTEGER NOT NULL CHECK (width > 0),
      height INTEGER NOT NULL CHECK (height > 0)
    ) STRICT;
    CREATE INDEX media_order_idx ON media (sort_order, id);
    CREATE INDEX media_enabled_order_idx ON media (enabled, sort_order, id);
  `);
};

const VERSION_5_INSERT = `
  INSERT INTO media (
    id, stored_filename, original_filename, media_type, mime_type, uploaded_at,
    source, source_id, author_name, enabled, sort_order, width, height
  ) VALUES (
    @id, @storedFilename, @originalFilename, @mediaType, @mimeType, @uploadedAt,
    @source, @sourceId, @authorName, @enabled, @sortOrder, @width, @height
  )
`;

const version5Photo = (index: number) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  storedFilename: `photo-${index}.webp`,
  originalFilename: `photo-${index}.jpg`,
  mediaType: 'image',
  mimeType: 'image/webp',
  uploadedAt: `2026-01-0${index}T00:00:00.000Z`,
  source: 'telegram',
  sourceId: `10${index}`,
  authorName: `Contributor ${index}`,
  enabled: 1,
  sortOrder: index,
  width: 1920,
  height: 1080,
});

const mediaSchema = (database: DatabaseConnection): unknown[] =>
  database
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'media' ORDER BY name",
    )
    .all();

describe('migrations', () => {
  let database: DatabaseConnection;

  beforeEach(() => {
    database = openDatabase(':memory:');
  });

  afterEach(() => {
    database.close();
  });

  it('applies every migration on a fresh database', () => {
    expect(migrate(database)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(LATEST_SCHEMA_VERSION).toBe(9);
  });

  it('is repeatable', () => {
    migrate(database);

    expect(migrate(database)).toEqual([]);
    expect(migrate(database)).toEqual([]);

    const rows = database
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all() as { version: number }[];

    expect(rows.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('seeds deterministic default gallery settings', () => {
    migrate(database);

    expect(createSettingsRepository(database).read()).toEqual(
      DEFAULT_ADMIN_SETTINGS,
    );
  });

  it('does not reseed settings that an administrator changed', () => {
    migrate(database);
    createSettingsRepository(database).update({ slideDurationMs: 12_000 });

    migrate(database);

    expect(createSettingsRepository(database).read().slideDurationMs).toBe(
      12_000,
    );
  });

  it('backfills the image fit of a gallery installed before the setting existed', () => {
    migrate(database);
    createSettingsRepository(database).update({ slideDurationMs: 12_000 });
    database.exec(`
      ALTER TABLE gallery_settings DROP COLUMN image_fit;
      DELETE FROM schema_migrations WHERE version = 4;
    `);

    expect(migrate(database)).toEqual([4]);
    expect(createSettingsRepository(database).read()).toEqual({
      ...DEFAULT_ADMIN_SETTINGS,
      slideDurationMs: 12_000,
    });
  });

  it('keeps contributor names hidden on a gallery installed before the setting existed', () => {
    migrate(database);
    createSettingsRepository(database).update({ slideDurationMs: 12_000 });
    database.exec(`
      ALTER TABLE gallery_settings DROP COLUMN show_author;
      DELETE FROM schema_migrations WHERE version = 9;
    `);

    expect(migrate(database)).toEqual([9]);
    expect(createSettingsRepository(database).read()).toEqual({
      ...DEFAULT_ADMIN_SETTINGS,
      slideDurationMs: 12_000,
      showAuthor: false,
    });
  });

  it('upgrades existing settings with muted, minute-long video playback', () => {
    migrate(database);
    database.exec(`
      UPDATE gallery_settings SET slide_duration_ms = 12000;
      ALTER TABLE gallery_settings DROP COLUMN video_sound;
      ALTER TABLE gallery_settings DROP COLUMN max_video_duration_ms;
      DELETE FROM schema_migrations WHERE version = 7;
    `);
    expect(migrate(database)).toEqual([7]);
    expect(createSettingsRepository(database).read()).toMatchObject({
      slideDurationMs: 12000,
      videoSound: false,
      maxVideoDurationMs: 60000,
    });
  });

  it('leaves the upload limit of an existing gallery to the environment', () => {
    migrate(database);
    database.exec(`
      ALTER TABLE gallery_settings DROP COLUMN max_upload_bytes;
      DELETE FROM schema_migrations WHERE version = 8;
    `);

    expect(migrate(database)).toEqual([8]);
    expect(createSettingsRepository(database).read().maxUploadBytes).toBeNull();
  });

  it('rejects an unknown image fit', () => {
    migrate(database);

    expect(() =>
      database
        .prepare(
          "UPDATE gallery_settings SET image_fit = 'stretch' WHERE id = 1",
        )
        .run(),
    ).toThrow();
  });

  it('rejects Telegram contributor rows with an unknown status', () => {
    migrate(database);

    expect(() =>
      database
        .prepare(
          `INSERT INTO telegram_contributors (
             telegram_user_id, status, first_name, last_name, username,
             requested_at, updated_at
           ) VALUES ('123', 'allowed', NULL, NULL, NULL,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();
  });

  it('rejects media rows that violate the schema constraints', () => {
    migrate(database);

    expect(() =>
      database
        .prepare(
          `INSERT INTO media (
             id, stored_filename, original_filename, media_type, mime_type,
             uploaded_at, source, source_id, author_name, enabled, sort_order,
             width, height
           ) VALUES ('id', 'a.webp', 'a.jpg', 'image', 'image/webp',
             '2026-01-01T00:00:00.000Z', 'telegram', NULL, NULL, 1, 0, 0, 10)`,
        )
        .run(),
    ).toThrow();
  });

  it('keeps the photos of a gallery installed before videos existed', () => {
    createVersion5Media(database);
    const insert = database.prepare(VERSION_5_INSERT);
    // Stored out of playlist order, and the second one hidden.
    insert.run({ ...version5Photo(1), sortOrder: 2 });
    insert.run({ ...version5Photo(2), sortOrder: 0, enabled: 0 });
    insert.run({ ...version5Photo(3), sortOrder: 1 });

    expect(migrate(database)).toEqual([6, 7, 8, 9]);

    const photo = (index: number) => ({
      ...version5Photo(index),
      enabled: true,
      status: 'ready',
    });
    expect(createMediaRepository(database).list().items).toEqual([
      { ...photo(2), sortOrder: 0, enabled: false },
      { ...photo(3), sortOrder: 1 },
      { ...photo(1), sortOrder: 2 },
    ]);
  });

  it('gives an upgraded database the schema of a fresh one', () => {
    createVersion5Media(database);
    migrate(database);
    const fresh = openDatabase(':memory:');

    try {
      migrate(fresh);
      expect(mediaSchema(database)).toEqual(mediaSchema(fresh));
      expect(mediaSchema(fresh)).toMatchObject([
        { type: 'table', name: 'media' },
        { type: 'index', name: 'media_enabled_order_idx' },
        { type: 'index', name: 'media_order_idx' },
        { type: 'index' },
        { type: 'index' },
      ]);
    } finally {
      fresh.close();
    }
  });

  it('still stores a photo the way the previous release does', () => {
    migrate(database);
    database.prepare(VERSION_5_INSERT).run(version5Photo(1));

    expect(
      createMediaRepository(database).findById(version5Photo(1).id)?.status,
    ).toBe('ready');
    expect(
      database.prepare('SELECT conversion_attempts FROM media').pluck().get(),
    ).toBe(0);
  });

  it('accepts a video and rejects an unknown media type', () => {
    migrate(database);
    const insert = database.prepare(VERSION_5_INSERT);

    insert.run({
      ...version5Photo(1),
      mediaType: 'video',
      mimeType: 'video/mp4',
    });
    expect(() =>
      insert.run({ ...version5Photo(2), mediaType: 'audio' }),
    ).toThrow('CHECK constraint failed');
  });
});
