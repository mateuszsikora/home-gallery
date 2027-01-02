import { z } from 'zod';

import { mediaIdSchema } from './common.js';
import {
  authorNameSchema,
  normalizedMediaMimeTypeSchema,
  type MediaRecord,
} from './media.js';
import { API_ROUTES } from './routes.js';
import { DEFAULT_ADMIN_SETTINGS, gallerySettingsSchema } from './settings.js';

/** Longest-edge bounds; the v1 recipe produces at most three derivatives. */
export const DISPLAY_VARIANT_EDGES = [1280, 1920, 2560] as const;

export const displayVariantSchema = z.object({
  contentUrl: z.string().min(1),
  width: z.int().positive().max(100_000),
  height: z.int().positive().max(100_000),
});
export type DisplayVariant = z.infer<typeof displayVariantSchema>;

/**
 * Public media metadata intentionally excludes storage details. The author is
 * included only while the `showAuthor` setting is on.
 */
export const playlistItemSchema = z.object({
  id: mediaIdSchema,
  authorName: authorNameSchema.optional(),
  contentUrl: z.string().min(1),
  mimeType: normalizedMediaMimeTypeSchema,
  variants: z.array(displayVariantSchema).max(3).optional(),
  width: z.int().positive().max(100_000),
  height: z.int().positive().max(100_000),
  /** Videos only: a still image, which answers `404` until one exists. */
  posterUrl: z.string().min(1).optional(),
  /** Videos only. */
  durationMs: z.int().positive().optional(),
});

export type PlaylistItem = z.infer<typeof playlistItemSchema>;

/**
 * The query parameter and value that ask for videos. They are opt-in because a
 * display can keep an old gallery page open for weeks, and such a page rejects
 * the whole playlist over one item it does not know.
 */
export const PLAYLIST_VIDEO_QUERY = { include: 'video' } as const;

/** How a gallery plays videos. Kept out of `settings`, whose schema is strict. */
export const videoPlaybackSchema = z.object({
  sound: z.boolean(),
  maxDurationMs: z.int().positive(),
});

export type VideoPlayback = z.infer<typeof videoPlaybackSchema>;

export const DEFAULT_VIDEO_PLAYBACK: VideoPlayback = {
  sound: DEFAULT_ADMIN_SETTINGS.videoSound,
  maxDurationMs: DEFAULT_ADMIN_SETTINGS.maxVideoDurationMs,
};

export const playlistResponseSchema = z.object({
  items: z.array(playlistItemSchema),
  settings: gallerySettingsSchema,
  /** Present only when the request asked for videos. */
  video: videoPlaybackSchema.optional(),
});

export type PlaylistResponse = z.infer<typeof playlistResponseSchema>;

export const toPlaylistItem = (
  media: Pick<
    MediaRecord,
    'id' | 'mediaType' | 'mimeType' | 'width' | 'height' | 'durationMs'
  >,
): PlaylistItem => ({
  id: media.id,
  contentUrl: API_ROUTES.mediaContentById(media.id),
  ...(media.mediaType === 'video'
    ? { posterUrl: API_ROUTES.mediaPosterById(media.id) }
    : {}),
  mimeType: media.mimeType,
  width: media.width,
  height: media.height,
  ...(media.durationMs === undefined ? {} : { durationMs: media.durationMs }),
});
