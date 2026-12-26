import { Readable } from 'node:stream';

import {
  API_ROUTES,
  DISPLAY_VARIANT_EDGES,
  mediaIdSchema,
  type MediaRecord,
} from '@home-gallery/shared-types';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  IMMUTABLE_CACHE_CONTROL,
  NO_STORE_CACHE_CONTROL,
  PRIVATE_REVALIDATE_CACHE_CONTROL,
  PUBLIC_REVALIDATE_CACHE_CONTROL,
} from './cache.js';
import { ApiError } from './errors.js';
import { displayVariantFilename } from '../media/display-variants.js';
import { THUMBNAIL_MIME_TYPE, thumbnailFilename } from '../media/thumbnails.js';
import type { ByteRange, OpenMediaFile } from '../storage/media-storage.js';

/** Fastify parameter form of `API_ROUTES.mediaContentById`. */
const MEDIA_CONTENT_ROUTE = '/media/:id';

/** Fastify parameter form of `API_ROUTES.mediaPosterById`. */
const MEDIA_POSTER_ROUTE = `${MEDIA_CONTENT_ROUTE}/poster`;

/** Fastify parameter form of `API_ROUTES.adminMediaContentById`. */
const ADMIN_MEDIA_CONTENT_ROUTE = `${API_ROUTES.media}/:id/content`;

/** Fastify parameter form of `API_ROUTES.adminMediaThumbnailById`. */
const ADMIN_MEDIA_THUMBNAIL_ROUTE = `${API_ROUTES.media}/:id/thumbnail`;

/**
 * Every route here reports every failure the same way, so no caller can tell an
 * unknown identifier from a hidden photo, a video that is not converted, an
 * unreadable file, or a missing administration session.
 */
const unavailable = (): ApiError =>
  new ApiError('not_found', 'The requested media is not available');

type ContentRequest = FastifyRequest<{ Params: { id: string } }>;

/**
 * The identifier is enough to validate a cached copy because normalized bytes
 * never change once they are stored.
 */
const contentEtag = ({ id }: MediaRecord): string => `"${id}"`;

/**
 * Resolves the record a request asks for. `allowDisabled` is the only difference
 * between the public and the administrative route: the administration app
 * manages hidden photos, so it must be able to look at them. A video that is not
 * `ready` has no file to serve on either.
 */
const requireRecord = (
  app: FastifyInstance,
  request: ContentRequest,
  allowDisabled: boolean,
): MediaRecord => {
  const parsedId = mediaIdSchema.safeParse(request.params.id);
  const record = parsedId.success
    ? app.mediaRepository.findById(parsedId.data)
    : undefined;

  if (
    record === undefined ||
    record.status !== 'ready' ||
    (!record.enabled && !allowDisabled)
  ) {
    throw unavailable();
  }

  return record;
};

/** Opens the normalized file, which every ready record is required to have. */
const openStoredFile = async (
  app: FastifyInstance,
  request: ContentRequest,
  record: MediaRecord,
): Promise<OpenMediaFile> => {
  const file = await app.mediaStorage.openForRead(record.storedFilename);

  if (file === undefined) {
    request.log.error(
      { mediaId: record.id, storedFilename: record.storedFilename },
      'Stored media file is missing',
    );
    throw unavailable();
  }

  return file;
};

/**
 * Accepts every form a client may legitimately send a validator back in: a list
 * of them, a weak one, and `*` for "whatever you have". A literal comparison
 * against the one we issued would answer full bytes to all three.
 */
const revalidates = (request: ContentRequest, etag: string): boolean => {
  const header = request.headers['if-none-match'];

  if (header === undefined) {
    return false;
  }

  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some(
      (candidate) =>
        candidate === '*' || candidate.replace(/^W\//u, '') === etag,
    );
};

/**
 * Picks the part of a file a request asks for, or `undefined` for all of it.
 * Several ranges at once, and anything malformed, are answered with the whole
 * file, which HTTP leaves to the server. So is `If-Range` with a validator that
 * is not ours: the client then holds the beginning of some other file.
 */
const requestedRange = (
  request: ContentRequest,
  size: number,
  etag: string,
): ByteRange | 'unsatisfiable' | undefined => {
  const { range, 'if-range': validator } = request.headers;

  if (
    request.method !== 'GET' ||
    range === undefined ||
    (validator !== undefined && validator !== etag)
  ) {
    return undefined;
  }

  const [, first = '', last = ''] = /^bytes=(\d*)-(\d*)$/iu.exec(range) ?? [];

  if (first === '') {
    if (last === '') return undefined;

    // A suffix: the given number of bytes from the end.
    return Number(last) === 0 || size === 0
      ? 'unsatisfiable'
      : { start: Math.max(0, size - Number(last)), end: size - 1 };
  }

  const start = Number(first);

  if (last !== '' && Number(last) < start) return undefined;

  return start >= size
    ? 'unsatisfiable'
    : { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
};

/** Sends an open file, or one part of it, with the headers set so far. */
const sendFile = async (
  app: FastifyInstance,
  request: ContentRequest,
  reply: FastifyReply,
  file: OpenMediaFile,
  mimeType: string,
  range?: ByteRange,
): Promise<FastifyReply> => {
  reply
    .header(
      'content-length',
      range === undefined ? file.size : range.end - range.start + 1,
    )
    .type(mimeType);

  if (request.method === 'HEAD') {
    // Fastify would read a stream to its end only to throw the bytes away.
    await file.close();
    return reply.send(Readable.from([]));
  }

  app.openMediaResponses.track(reply.raw);
  return reply.send(file.stream(range));
};

/**
 * Sends the normalized file of a record and honors a request for a part of it,
 * without which Safari does not play a video at all.
 */
const sendContent = async (
  app: FastifyInstance,
  request: ContentRequest,
  reply: FastifyReply,
  record: MediaRecord,
  file: OpenMediaFile,
): Promise<FastifyReply> => {
  const range = requestedRange(request, file.size, contentEtag(record));
  reply.header('accept-ranges', 'bytes');

  if (range === 'unsatisfiable') {
    await file.close();
    // The caller may have declared the file itself immutable.
    reply
      .header('cache-control', NO_STORE_CACHE_CONTROL)
      .header('content-range', `bytes */${file.size}`);
    throw new ApiError(
      'range_not_satisfiable',
      `The requested range is outside the ${file.size} bytes of the file`,
    );
  }

  if (range !== undefined) {
    reply
      .status(206)
      .header(
        'content-range',
        `bytes ${range.start}-${range.end}/${file.size}`,
      );
  }

  return sendFile(app, request, reply, file, record.mimeType, range);
};

/**
 * The public content routes. Unknown, disabled, unconverted, and unreadable
 * media all produce the same `not_found` response so an unauthenticated caller
 * cannot probe which identifiers exist or which photos are merely hidden.
 */
export const registerMediaContentRoute = (app: FastifyInstance): void => {
  app.get<{ Params: { id: string } }>(
    MEDIA_CONTENT_ROUTE,
    async (request, reply) => {
      const record = requireRecord(app, request, false);
      const file = await openStoredFile(app, request, record);
      const etag = contentEtag(record);
      reply
        .header('cache-control', IMMUTABLE_CACHE_CONTROL)
        .header('etag', etag);

      if (revalidates(request, etag)) {
        await file.close();
        return reply.status(304).send();
      }

      return sendContent(app, request, reply, record, file);
    },
  );
  // The still a gallery shows before the first frame and behind the video. It is
  // revalidated rather than immutable, because an operator may delete it to have
  // it made again, and the new one has the same URL.
  app.get<{ Params: { id: string } }>(
    MEDIA_POSTER_ROUTE,
    async (request, reply) => {
      const record = requireRecord(app, request, false);
      const file =
        record.mediaType === 'video'
          ? await app.mediaStorage.openForRead(
              thumbnailFilename(record.storedFilename),
            )
          : undefined;

      if (file === undefined) {
        throw unavailable();
      }

      const etag = `"${record.id}-thumb-${file.size}"`;
      reply
        .header('cache-control', PUBLIC_REVALIDATE_CACHE_CONTROL)
        .header('etag', etag);

      if (revalidates(request, etag)) {
        await file.close();
        return reply.status(304).send();
      }

      return sendFile(app, request, reply, file, THUMBNAIL_MIME_TYPE);
    },
  );
  app.get<{ Params: { id: string; edge: string } }>(
    '/media/:id/display/v1/:edge',
    async (request, reply) => {
      const record = requireRecord(app, request, false);
      // Only photos have display variants, and the fallback below would answer
      // for a video with the whole of it.
      if (
        record.mediaType !== 'image' ||
        !DISPLAY_VARIANT_EDGES.some(
          (edge) => String(edge) === request.params.edge,
        )
      )
        throw unavailable();
      let derivative: OpenMediaFile | undefined;
      try {
        derivative = await app.mediaStorage.openForRead(
          displayVariantFilename(
            record.storedFilename,
            Number(request.params.edge),
          ),
        );
      } catch (error) {
        request.log.warn(
          { err: error, mediaId: record.id },
          'Display variant unavailable; serving full-size media',
        );
      }
      const file = derivative ?? (await openStoredFile(app, request, record));
      // A fallback must never poison the immutable derivative URL in caches.
      const etag =
        derivative === undefined
          ? contentEtag(record)
          : `"${record.id}-display-v1-${request.params.edge}"`;
      reply
        .header(
          'cache-control',
          derivative === undefined
            ? NO_STORE_CACHE_CONTROL
            : IMMUTABLE_CACHE_CONTROL,
        )
        .header('etag', etag);
      if (revalidates(request, etag)) {
        await file.close();
        return reply.status(304).send();
      }
      return sendFile(app, request, reply, file, record.mimeType);
    },
  );
};

/**
 * The administrative content route. It serves hidden photos as well, so the
 * administration app can preview what it manages, and it authenticates through
 * the session cookie so a plain `<img src>` reaches it.
 *
 * Visibility is mutable, so the response must never be answered from a stored
 * copy: a cached preview is exactly what made a hidden photo look fine until
 * the browser evicted it.
 */
export const registerAdminMediaContentRoute = (app: FastifyInstance): void => {
  app.get<{ Params: { id: string } }>(
    ADMIN_MEDIA_CONTENT_ROUTE,
    async (request, reply) => {
      if (!app.hasAdministrationAuthentication(request)) {
        throw unavailable();
      }

      const record = requireRecord(app, request, true);
      const file = await openStoredFile(app, request, record);

      reply.header('cache-control', NO_STORE_CACHE_CONTROL);
      return sendContent(app, request, reply, record, file);
    },
  );
};

/**
 * The administration preview route. It answers with the small derivative stored
 * next to the normalized image, so listing a whole library transfers bytes
 * proportional to what a card can show rather than to the camera's resolution.
 *
 * The derivative is written after the upload and backfilled at startup, so it
 * can legitimately be absent; the full image is served in its place instead of
 * failing the card. A video has no such stand-in, because a card cannot show an
 * MP4 as an image, so without its still it is unavailable. Authentication and visibility behave exactly like the
 * administrative content route.
 *
 * Unlike that route this one revalidates instead of refusing to be stored. Both
 * answers are identical for a hidden and a visible photo, so no part of the
 * response depends on the mutable state that made `no-store` necessary there,
 * and `no-cache` still forces an authenticated round trip before a stored copy
 * is used. That turns a reload of a whole library into conditional requests
 * rather than the whole library again.
 *
 * The validator names which file answered and how large it is, so it changes
 * both when the backfill replaces the fallback with a derivative and when an
 * operator regenerates derivatives that a browser already holds.
 */
export const registerAdminMediaThumbnailRoute = (
  app: FastifyInstance,
): void => {
  app.get<{ Params: { id: string } }>(
    ADMIN_MEDIA_THUMBNAIL_ROUTE,
    async (request, reply) => {
      if (!app.hasAdministrationAuthentication(request)) {
        throw unavailable();
      }

      const record = requireRecord(app, request, true);
      const derivative = await app.mediaStorage.openForRead(
        thumbnailFilename(record.storedFilename),
      );

      if (derivative === undefined && record.mediaType === 'video') {
        throw unavailable();
      }

      const file = derivative ?? (await openStoredFile(app, request, record));
      const source = derivative === undefined ? 'full' : 'thumb';
      const etag = `"${record.id}-${source}-${file.size}"`;

      reply
        .header('cache-control', PRIVATE_REVALIDATE_CACHE_CONTROL)
        // The response depends on the session cookie. `private` already keeps a
        // shared cache out of it; this says so to a proxy an operator adds.
        .header('vary', 'cookie')
        .header('etag', etag);

      if (revalidates(request, etag)) {
        await file.close();
        return reply.status(304).send();
      }

      return sendFile(app, request, reply, file, THUMBNAIL_MIME_TYPE);
    },
  );
};
