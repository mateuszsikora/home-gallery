import { z } from 'zod';

/** Slides advance in storage order or in a shuffled order. */
export const PLAYBACK_MODES = ['sequential', 'shuffle'] as const;

export const playbackModeSchema = z.enum(PLAYBACK_MODES);

export type PlaybackMode = z.infer<typeof playbackModeSchema>;

/**
 * How a photo is laid out when its aspect ratio disagrees with the display:
 * `contain` letterboxes it, `blur` keeps it whole and fills the remaining area
 * with a blurred copy of the same photo, and `auto` crops to fill instead
 * whenever the crop would hide no more than about a quarter of the photo.
 */
export const IMAGE_FIT_MODES = ['contain', 'blur', 'auto'] as const;

export const imageFitSchema = z.enum(IMAGE_FIT_MODES);

export type ImageFit = z.infer<typeof imageFitSchema>;

export const MIN_SLIDE_DURATION_MS = 1_000;
export const MAX_SLIDE_DURATION_MS = 3_600_000;
export const MIN_FADE_DURATION_MS = 0;
export const MAX_FADE_DURATION_MS = 10_000;

export const gallerySettingsSchema = z
  .object({
    slideDurationMs: z
      .int()
      .min(MIN_SLIDE_DURATION_MS)
      .max(MAX_SLIDE_DURATION_MS),
    fadeDurationMs: z.int().min(MIN_FADE_DURATION_MS).max(MAX_FADE_DURATION_MS),
    playbackMode: playbackModeSchema,
    imageFit: imageFitSchema,
  })
  .strict();

export type GallerySettings = z.infer<typeof gallerySettingsSchema>;

export const DEFAULT_GALLERY_SETTINGS: GallerySettings = {
  slideDurationMs: 8_000,
  fadeDurationMs: 1_000,
  playbackMode: 'sequential',
  imageFit: 'blur',
};

/** `client_max_body_size` in `docker/web.conf` has to stay above the maximum. */
export const MIN_UPLOAD_LIMIT_BYTES = 1024 * 1024;
export const MAX_UPLOAD_LIMIT_BYTES = 1024 * 1024 * 1024;

/** Everything an administrator can change. */
export const storedSettingsSchema = gallerySettingsSchema.extend({
  /** Whether the gallery names the contributor of each photo and video. */
  showAuthor: z.boolean(),
  videoSound: z.boolean(),
  maxVideoDurationMs: z.int().min(5_000).max(600_000),
  /** `null` leaves the limit to the server's environment. */
  maxUploadBytes: z
    .int()
    .min(MIN_UPLOAD_LIMIT_BYTES)
    .max(MAX_UPLOAD_LIMIT_BYTES)
    .nullable(),
});

export type StoredSettings = z.infer<typeof storedSettingsSchema>;

/** What a new installation has stored. */
export const DEFAULT_ADMIN_SETTINGS: StoredSettings = {
  ...DEFAULT_GALLERY_SETTINGS,
  showAuthor: false,
  videoSound: false,
  maxVideoDurationMs: 60_000,
  maxUploadBytes: null,
};

/** The response of `/api/settings`. */
export const adminSettingsSchema = storedSettingsSchema.extend({
  /**
   * The limit now in force. It has no lower bound of its own, because the
   * environment may set less than an administrator can.
   */
  effectiveMaxUploadBytes: z.int().positive(),
});

export type AdminSettings = z.infer<typeof adminSettingsSchema>;

/** `PATCH /api/settings` accepts any non-empty subset of the settings. */
export const gallerySettingsUpdateInputSchema = storedSettingsSchema
  .partial()
  .refine(
    (update) => Object.values(update).some((value) => value !== undefined),
    {
      message: 'At least one setting must be provided',
    },
  );

export type GallerySettingsUpdateInput = z.infer<
  typeof gallerySettingsUpdateInputSchema
>;
