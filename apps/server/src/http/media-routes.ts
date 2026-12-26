import {
  API_ROUTES,
  DISPLAY_VARIANT_EDGES,
  mediaIdSchema,
  mediaListQuerySchema,
  mediaUpdateInputSchema,
  toApiErrorIssues,
  type MediaListQuery,
  type MediaListResponse,
  type MediaRecord,
  type MediaStatusResponse,
} from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';

import { InvalidCursorError } from '../database/media-repository.js';
import { displayVariantFilename } from '../media/display-variants.js';
import { thumbnailFilename } from '../media/thumbnails.js';
import { videoSourceFilename } from '../media/video-worker.js';
import { NO_STORE_CACHE_CONTROL } from './cache.js';
import { ApiError } from './errors.js';

/** Fastify parameter form of `API_ROUTES.mediaById`. */
const MEDIA_BY_ID_ROUTE = `${API_ROUTES.media}/:id`;

/** Fastify parameter form of `API_ROUTES.mediaStatusById`. */
const MEDIA_STATUS_ROUTE = `${MEDIA_BY_ID_ROUTE}/status`;

interface MediaIdParams {
  id: string;
}

/**
 * An unknown identifier and a malformed one are reported the same way: both
 * mean the caller asked for a record that does not exist.
 */
const requireMedia = (app: FastifyInstance, id: string): MediaRecord => {
  const parsedId = mediaIdSchema.safeParse(id);
  const record = parsedId.success
    ? app.mediaRepository.findById(parsedId.data)
    : undefined;

  if (record === undefined) {
    throw new ApiError('not_found', 'The requested media does not exist');
  }

  return record;
};

/** Query values arrive as strings, so `limit` is converted before validation. */
const parseListQuery = (query: Record<string, unknown>): MediaListQuery => {
  const rawLimit = query.limit;

  if (
    rawLimit !== undefined &&
    (typeof rawLimit !== 'string' || !/^\d+$/u.test(rawLimit))
  ) {
    throw new ApiError('validation_failed', 'Invalid media list query', [
      { path: 'limit', message: 'Must be a positive integer' },
    ]);
  }

  const parsed = mediaListQuerySchema.safeParse({
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
  });

  if (!parsed.success) {
    throw new ApiError(
      'validation_failed',
      'Invalid media list query',
      toApiErrorIssues(parsed.error),
    );
  }

  return parsed.data;
};

const listMedia = (
  app: FastifyInstance,
  query: MediaListQuery,
): MediaListResponse => {
  try {
    return app.mediaRepository.list(query);
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw new ApiError('validation_failed', 'Invalid media list query', [
        { path: 'cursor', message: error.message },
      ]);
    }

    throw error;
  }
};

/**
 * Administrative media routes. Every one of them requires the administration
 * session and exposes the full record, including contributor and storage
 * metadata that the public playlist deliberately omits. The status route is the
 * exception: an ingestion client uses it to learn how a conversion went, and it
 * says nothing else.
 */
export const registerMediaRoutes = (app: FastifyInstance): void => {
  const protectedRoute = { onRequest: app.requireAdministrationSession };

  app.get<{ Querystring: Record<string, unknown> }>(
    API_ROUTES.media,
    protectedRoute,
    async (request, reply) => {
      const page = listMedia(app, parseListQuery(request.query));

      return reply.header('cache-control', NO_STORE_CACHE_CONTROL).send(page);
    },
  );

  app.get<{ Params: MediaIdParams }>(
    MEDIA_BY_ID_ROUTE,
    protectedRoute,
    async (request, reply) =>
      reply
        .header('cache-control', NO_STORE_CACHE_CONTROL)
        .send(requireMedia(app, request.params.id)),
  );

  app.get<{ Params: MediaIdParams }>(
    MEDIA_STATUS_ROUTE,
    { onRequest: app.requireIngestionToken },
    async (request, reply) => {
      const { id, status, failureCode } = requireMedia(app, request.params.id);
      const body: MediaStatusResponse = {
        id,
        status,
        ...(failureCode === undefined ? {} : { failureCode }),
      };

      return reply.header('cache-control', NO_STORE_CACHE_CONTROL).send(body);
    },
  );

  app.patch<{ Params: MediaIdParams }>(
    MEDIA_BY_ID_ROUTE,
    protectedRoute,
    async (request, reply) => {
      const record = requireMedia(app, request.params.id);
      const parsed = mediaUpdateInputSchema.safeParse(request.body);

      if (!parsed.success) {
        throw new ApiError(
          'validation_failed',
          'Invalid media update',
          toApiErrorIssues(parsed.error),
        );
      }

      const updated = app.mediaRepository.update(record.id, parsed.data);

      if (updated === undefined) {
        throw new ApiError('not_found', 'The requested media does not exist');
      }

      return reply
        .header('cache-control', NO_STORE_CACHE_CONTROL)
        .send(updated);
    },
  );

  app.delete<{ Params: MediaIdParams }>(
    MEDIA_BY_ID_ROUTE,
    protectedRoute,
    async (request, reply) => {
      const record = requireMedia(app, request.params.id);

      // Hide the bytes with an atomic rename, then restore them if the database
      // write fails. Once the row is gone, failure to purge the staged file is
      // only a temporary orphan and startup cleanup removes it safely.
      const stagedRemoval = await app.mediaStorage.stageRemoval(
        record.storedFilename,
      );

      try {
        app.mediaRepository.delete(record.id);
      } catch (error) {
        await stagedRemoval?.restore();
        throw error;
      }

      try {
        await stagedRemoval?.commit();
      } catch (error) {
        request.log.warn(
          { err: error, mediaId: record.id },
          'Deleted media left a temporary file for startup cleanup',
        );
      }

      if (record.mediaType === 'video') {
        // Waits until ffmpeg is gone, so nothing it was writing comes back. The
        // conversion may also have published its result between the rename above
        // and the deletion of the row.
        await app.videoWorker.cancel(record.id);

        for (const filename of [
          videoSourceFilename(record.id),
          record.storedFilename,
        ]) {
          try {
            await app.mediaStorage.remove(filename);
          } catch (error) {
            request.log.warn(
              { err: error, mediaId: record.id, filename },
              'Deleted media left a video file behind',
            );
          }
        }
      }

      // The preview derivative is unreachable once the row is gone, so it is
      // removed after the deletion rather than staged alongside it.
      try {
        await app.mediaStorage.remove(thumbnailFilename(record.storedFilename));
      } catch (error) {
        request.log.warn(
          { err: error, mediaId: record.id },
          'Deleted media left its administration thumbnail behind',
        );
      }

      for (const edge of DISPLAY_VARIANT_EDGES) {
        try {
          await app.mediaStorage.remove(
            displayVariantFilename(record.storedFilename, edge),
          );
        } catch (error) {
          request.log.warn(
            { err: error, mediaId: record.id },
            'Could not remove a display variant',
          );
        }
      }

      return reply
        .status(204)
        .header('cache-control', NO_STORE_CACHE_CONTROL)
        .send();
    },
  );
};
