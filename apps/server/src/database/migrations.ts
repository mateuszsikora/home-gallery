import {
  DEFAULT_ADMIN_SETTINGS,
  DEFAULT_GALLERY_SETTINGS,
  IMAGE_FIT_MODES,
  PLAYBACK_MODES,
  TELEGRAM_CONTRIBUTOR_STATUSES,
} from '@home-gallery/shared-types';

import type { DatabaseConnection } from './connection.js';

interface Migration {
  version: number;
  name: string;
  apply: (database: DatabaseConnection) => void;
}

const quotedList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

/**
 * Ordered, append-only list of schema changes. A migration is applied at most
 * once; editing an applied migration has no effect, so corrections must be
 * added as a new version.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create_media',
    apply: (database) => {
      // The allowed values are literals rather than the shared constants, so
      // that extending a constant cannot change what an old migration creates.
      database.exec(`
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
    },
  },
  {
    version: 2,
    name: 'create_gallery_settings',
    apply: (database) => {
      database.exec(`
        CREATE TABLE gallery_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          slide_duration_ms INTEGER NOT NULL,
          fade_duration_ms INTEGER NOT NULL,
          playback_mode TEXT NOT NULL CHECK (playback_mode IN (${quotedList(PLAYBACK_MODES)}))
        ) STRICT;
      `);

      database
        .prepare(
          `INSERT INTO gallery_settings (id, slide_duration_ms, fade_duration_ms, playback_mode)
           VALUES (1, ?, ?, ?)`,
        )
        .run(
          DEFAULT_GALLERY_SETTINGS.slideDurationMs,
          DEFAULT_GALLERY_SETTINGS.fadeDurationMs,
          DEFAULT_GALLERY_SETTINGS.playbackMode,
        );
    },
  },
  {
    version: 3,
    name: 'create_telegram_contributors',
    apply: (database) => {
      database.exec(`
        CREATE TABLE telegram_contributors (
          telegram_user_id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN (${quotedList(TELEGRAM_CONTRIBUTOR_STATUSES)})),
          first_name TEXT,
          last_name TEXT,
          username TEXT,
          requested_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX telegram_contributors_status_idx
          ON telegram_contributors (status, requested_at);
      `);
    },
  },
  {
    version: 4,
    name: 'add_gallery_settings_image_fit',
    apply: (database) => {
      // The column default also backfills the existing settings row, so a
      // gallery that was installed before this migration adopts the same
      // screen-filling behavior as a fresh one.
      database.exec(`
        ALTER TABLE gallery_settings
          ADD COLUMN image_fit TEXT NOT NULL
            DEFAULT '${DEFAULT_GALLERY_SETTINGS.imageFit}'
            CHECK (image_fit IN (${quotedList(IMAGE_FIT_MODES)}));
      `);
    },
  },
  {
    version: 5,
    name: 'create_admin_credentials',
    apply: (database) => {
      // The table is deliberately left empty: an installation without a row has
      // no administration password, which is the documented default.
      database.exec(`
        CREATE TABLE admin_credentials (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          password_hash TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 6,
    name: 'add_video_media',
    apply: (database) => {
      // SQLite cannot alter a CHECK constraint, so the table is rebuilt. Status
      // and attempts need their defaults beyond this copy: after a rollback the
      // previous release inserts photos without naming the new columns.
      database.exec(`
        CREATE TABLE media_rebuilt (
          id TEXT PRIMARY KEY,
          stored_filename TEXT NOT NULL UNIQUE,
          original_filename TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
          mime_type TEXT NOT NULL CHECK (mime_type IN ('image/webp', 'video/mp4')),
          uploaded_at TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('telegram', 'admin', 'api')),
          source_id TEXT,
          author_name TEXT,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
          width INTEGER NOT NULL CHECK (width > 0),
          height INTEGER NOT NULL CHECK (height > 0),
          status TEXT NOT NULL DEFAULT 'ready'
            CHECK (status IN ('processing', 'ready', 'failed')),
          failure_code TEXT
            CHECK (failure_code IN ('unreadable', 'timeout', 'interrupted', 'internal')),
          duration_ms INTEGER CHECK (duration_ms > 0),
          conversion_attempts INTEGER NOT NULL DEFAULT 0
            CHECK (conversion_attempts >= 0),
          CHECK (media_type = 'video' OR status = 'ready'),
          CHECK (failure_code IS NULL OR status = 'failed'),
          CHECK (duration_ms IS NULL OR media_type = 'video')
        ) STRICT;

        INSERT INTO media_rebuilt (
          id, stored_filename, original_filename, media_type, mime_type,
          uploaded_at, source, source_id, author_name, enabled, sort_order,
          width, height
        )
        SELECT
          id, stored_filename, original_filename, media_type, mime_type,
          uploaded_at, source, source_id, author_name, enabled, sort_order,
          width, height
        FROM media
        ORDER BY rowid;

        DROP TABLE media;
        ALTER TABLE media_rebuilt RENAME TO media;

        CREATE INDEX media_order_idx ON media (sort_order, id);
        CREATE INDEX media_enabled_order_idx ON media (enabled, sort_order, id);
      `);
    },
  },
  {
    version: 7,
    name: 'add_video_playback_settings',
    apply(database) {
      database.exec(`
        ALTER TABLE gallery_settings
          ADD COLUMN video_sound INTEGER NOT NULL DEFAULT 0
            CHECK (video_sound IN (0, 1));
        ALTER TABLE gallery_settings
          ADD COLUMN max_video_duration_ms INTEGER NOT NULL DEFAULT 60000
            CHECK (max_video_duration_ms BETWEEN 5000 AND 600000);
      `);
    },
  },
  {
    version: 8,
    name: 'add_upload_limit_setting',
    apply(database) {
      // NULL, which passes the check, leaves the limit to the environment.
      database.exec(`
        ALTER TABLE gallery_settings
          ADD COLUMN max_upload_bytes INTEGER
            CHECK (max_upload_bytes BETWEEN 1048576 AND 1073741824);
      `);
    },
  },
  {
    version: 9,
    name: 'add_gallery_settings_show_author',
    apply: (database) => {
      // Contributor names stay private on an existing gallery until an
      // administrator opts in.
      database.exec(`
        ALTER TABLE gallery_settings
          ADD COLUMN show_author INTEGER NOT NULL
            DEFAULT ${DEFAULT_ADMIN_SETTINGS.showAuthor ? 1 : 0}
            CHECK (show_author IN (0, 1));
      `);
    },
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce(
  (latest, migration) => Math.max(latest, migration.version),
  0,
);

interface AppliedMigrationRow {
  version: number;
}

const ensureMigrationTable = (database: DatabaseConnection): void => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
};

/**
 * Applies every migration that has not run yet and returns the versions that
 * were applied. Running it again on the same database is a no-op, so startup
 * and tests can call it unconditionally.
 */
export const migrate = (
  database: DatabaseConnection,
  now: () => Date = () => new Date(),
): number[] => {
  ensureMigrationTable(database);

  const applied = new Set(
    database
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => (row as AppliedMigrationRow).version),
  );

  const record = database.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );

  const pending = MIGRATIONS.filter(
    (migration) => !applied.has(migration.version),
  );

  const runPending = database.transaction(
    (migrations: readonly Migration[]) => {
      for (const migration of migrations) {
        migration.apply(database);
        record.run(migration.version, migration.name, now().toISOString());
      }
    },
  );

  runPending(pending);

  return pending.map((migration) => migration.version);
};
