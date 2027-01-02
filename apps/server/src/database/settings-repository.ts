import {
  storedSettingsSchema,
  type GallerySettingsUpdateInput,
  type StoredSettings,
} from '@home-gallery/shared-types';

import type { DatabaseConnection } from './connection.js';

export interface SettingsRepository {
  read(): StoredSettings;
  update(update: GallerySettingsUpdateInput): StoredSettings;
}

interface SettingsRow {
  slide_duration_ms: number;
  fade_duration_ms: number;
  playback_mode: string;
  image_fit: string;
  video_sound: number;
  max_video_duration_ms: number;
  max_upload_bytes: number | null;
  show_author: number;
}

/** The settings row is seeded by a migration, so it is always present. */
export class MissingSettingsError extends Error {
  constructor() {
    super('Gallery settings row is missing; run the database migrations');
    this.name = 'MissingSettingsError';
  }
}

export const createSettingsRepository = (
  database: DatabaseConnection,
): SettingsRepository => {
  const selectStatement = database.prepare(
    `SELECT slide_duration_ms, fade_duration_ms, playback_mode, image_fit,
            show_author, video_sound, max_video_duration_ms, max_upload_bytes
     FROM gallery_settings WHERE id = 1`,
  );
  const updateStatement = database.prepare(
    `UPDATE gallery_settings
     SET slide_duration_ms = @slideDurationMs,
         fade_duration_ms = @fadeDurationMs,
         playback_mode = @playbackMode,
         image_fit = @imageFit,
         show_author = @showAuthor,
         video_sound = @videoSound,
         max_video_duration_ms = @maxVideoDurationMs,
         max_upload_bytes = @maxUploadBytes
     WHERE id = 1`,
  );

  const read = (): StoredSettings => {
    const row = selectStatement.get() as SettingsRow | undefined;

    if (row === undefined) {
      throw new MissingSettingsError();
    }

    return storedSettingsSchema.parse({
      slideDurationMs: row.slide_duration_ms,
      fadeDurationMs: row.fade_duration_ms,
      playbackMode: row.playback_mode,
      imageFit: row.image_fit,
      showAuthor: row.show_author === 1,
      videoSound: row.video_sound === 1,
      maxVideoDurationMs: row.max_video_duration_ms,
      maxUploadBytes: row.max_upload_bytes,
    });
  };

  const applyUpdate = database.transaction(
    (update: GallerySettingsUpdateInput): StoredSettings => {
      // An explicitly undefined field means "leave unchanged", so spreading the
      // raw update would otherwise overwrite a stored value with undefined.
      const changes = Object.fromEntries(
        Object.entries(update).filter(([, value]) => value !== undefined),
      );
      const merged = storedSettingsSchema.parse({ ...read(), ...changes });

      updateStatement.run({
        ...merged,
        showAuthor: Number(merged.showAuthor),
        videoSound: Number(merged.videoSound),
      });

      return merged;
    },
  );

  return {
    read,
    update: (update) => applyUpdate(update),
  };
};
