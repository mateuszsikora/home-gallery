import { z } from 'zod';

import {
  isoTimestampSchema,
  mediaIdSchema,
  paginationCursorSchema,
} from './common.js';

export const MEDIA_TYPES = ['image', 'video'] as const;
export const mediaTypeSchema = z.enum(MEDIA_TYPES);
export type MediaType = z.infer<typeof mediaTypeSchema>;

export const SUPPORTED_UPLOAD_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;
export const supportedUploadMimeTypeSchema = z.enum(
  SUPPORTED_UPLOAD_MIME_TYPES,
);
export type SupportedUploadMimeType = z.infer<
  typeof supportedUploadMimeTypeSchema
>;

/**
 * Video types a client may upload. They are deliberately not part of
 * `SUPPORTED_UPLOAD_MIME_TYPES`: the Telegram bot accepts everything on that
 * list and deletes the source message as soon as the upload succeeds, which for
 * a video is before its conversion has.
 */
export const SUPPORTED_VIDEO_UPLOAD_MIME_TYPES = [
  'video/mp4',
  'video/quicktime',
] as const;
export const supportedVideoUploadMimeTypeSchema = z.enum(
  SUPPORTED_VIDEO_UPLOAD_MIME_TYPES,
);
export type SupportedVideoUploadMimeType = z.infer<
  typeof supportedVideoUploadMimeTypeSchema
>;

/** Types the server stores and serves, whatever was uploaded. */
export const NORMALIZED_MEDIA_MIME_TYPES = ['image/webp', 'video/mp4'] as const;
export const normalizedMediaMimeTypeSchema = z.enum(
  NORMALIZED_MEDIA_MIME_TYPES,
);
export type NormalizedMediaMimeType = z.infer<
  typeof normalizedMediaMimeTypeSchema
>;

/** An image is always `ready`; a video is once its conversion has succeeded. */
export const MEDIA_STATUSES = ['processing', 'ready', 'failed'] as const;
export const mediaStatusSchema = z.enum(MEDIA_STATUSES);
export type MediaStatus = z.infer<typeof mediaStatusSchema>;

export const MEDIA_FAILURE_CODES = [
  'unreadable',
  'timeout',
  'interrupted',
  'internal',
] as const;
export const mediaFailureCodeSchema = z.enum(MEDIA_FAILURE_CODES);
export type MediaFailureCode = z.infer<typeof mediaFailureCodeSchema>;

export const UPLOAD_SOURCES = ['telegram', 'admin', 'api'] as const;
export const uploadSourceSchema = z.enum(UPLOAD_SOURCES);
export type UploadSource = z.infer<typeof uploadSourceSchema>;

const filenameSchema = z.string().trim().min(1).max(255);
const sourceIdentifierSchema = z.string().trim().min(1).max(128);
const authorNameSchema = z.string().trim().min(1).max(256);
const mediaDimensionSchema = z.int().positive().max(100_000);

/** Metadata submitted alongside the multipart image body. */
export const mediaUploadMetadataSchema = z
  .object({
    originalFilename: filenameSchema,
    source: uploadSourceSchema,
    sourceId: sourceIdentifierSchema.optional(),
    authorName: authorNameSchema.optional(),
  })
  .strict();

export type MediaUploadMetadata = z.infer<typeof mediaUploadMetadataSchema>;

/** Administrative representation returned after an upload or mutation. */
export const mediaRecordSchema = z
  .object({
    id: mediaIdSchema,
    storedFilename: filenameSchema,
    originalFilename: filenameSchema,
    mediaType: mediaTypeSchema,
    mimeType: normalizedMediaMimeTypeSchema,
    /**
     * Absent from a server that predates videos, which a page that stayed open
     * or the bot can meet after a rollback. Everything it stores is ready.
     */
    status: mediaStatusSchema.default('ready'),
    /** Present only when `status` is `failed`. */
    failureCode: mediaFailureCodeSchema.optional(),
    uploadedAt: isoTimestampSchema,
    source: uploadSourceSchema,
    sourceId: sourceIdentifierSchema.optional(),
    authorName: authorNameSchema.optional(),
    enabled: z.boolean(),
    sortOrder: z.int().nonnegative(),
    width: mediaDimensionSchema,
    height: mediaDimensionSchema,
    /** Present only for videos. */
    durationMs: z.int().positive().optional(),
  })
  .refine(
    ({ mediaType, status }) => mediaType === 'video' || status === 'ready',
    { path: ['status'], message: 'An image is always ready' },
  )
  .refine(
    ({ failureCode, status }) =>
      failureCode === undefined || status === 'failed',
    { path: ['failureCode'], message: 'Only failed media has a failure code' },
  )
  .refine(
    ({ durationMs, mediaType }) =>
      durationMs === undefined || mediaType === 'video',
    { path: ['durationMs'], message: 'Only a video has a duration' },
  );

export type MediaRecord = z.infer<typeof mediaRecordSchema>;

/** What an ingestion client may learn about something it has uploaded. */
export const mediaStatusResponseSchema = z.object({
  id: mediaIdSchema,
  status: mediaStatusSchema,
  /** Present only when `status` is `failed`. */
  failureCode: mediaFailureCodeSchema.optional(),
});

export type MediaStatusResponse = z.infer<typeof mediaStatusResponseSchema>;

export const DEFAULT_MEDIA_LIST_LIMIT = 50;
export const MAX_MEDIA_LIST_LIMIT = 100;

export const mediaListQuerySchema = z
  .object({
    cursor: paginationCursorSchema.optional(),
    limit: z.int().min(1).max(MAX_MEDIA_LIST_LIMIT).optional(),
  })
  .strict();

export type MediaListQuery = z.infer<typeof mediaListQuerySchema>;

export const mediaListResponseSchema = z.object({
  items: z.array(mediaRecordSchema),
  nextCursor: paginationCursorSchema.nullable(),
});

export type MediaListResponse = z.infer<typeof mediaListResponseSchema>;

/** `PATCH /api/media/{id}` accepts any non-empty subset of mutable fields. */
export const mediaUpdateInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    sortOrder: z.int().nonnegative().optional(),
  })
  .strict()
  .refine(
    (update) => Object.values(update).some((value) => value !== undefined),
    {
      message: 'At least one media field must be provided',
    },
  );

export type MediaUpdateInput = z.infer<typeof mediaUpdateInputSchema>;
