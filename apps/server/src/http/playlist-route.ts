import {
  API_ROUTES,
  PLAYLIST_VIDEO_QUERY,
  toPlaylistItem,
  type PlaylistResponse,
} from '@home-gallery/shared-types';
import type { FastifyInstance } from 'fastify';

import { availableDisplayVariants } from '../media/display-variants.js';
import { NO_STORE_CACHE_CONTROL } from './cache.js';

/**
 * The slideshow polls this route, so it stays public and uncached: an operator
 * who disables a photo expects the next poll to drop it. Items are returned in
 * storage order; `settings.playbackMode` tells the client whether to shuffle,
 * which keeps the response deterministic and testable.
 *
 * Videos are left out unless the request asks for them: a page that predates
 * them rejects a whole playlist that contains one, and a wall display can keep
 * such a page open for weeks.
 */
export const registerPlaylistRoute = (app: FastifyInstance): void => {
  app.get<{
    Querystring: Record<string, string | string[] | undefined>;
  }>(API_ROUTES.playlist, async (request, reply) => {
    // A repeated parameter arrives as an array.
    const includeVideo = [request.query.include]
      .flat()
      .includes(PLAYLIST_VIDEO_QUERY.include);
    const stored = app.settingsRepository.read();
    const items = [];
    for (const record of app.mediaRepository.listEnabled()) {
      if (record.mediaType === 'video' && !includeVideo) continue;
      const variants =
        record.mediaType === 'image'
          ? await availableDisplayVariants(record, app.mediaStorage)
          : [];
      // Visibility may change while reading the filesystem.
      if (app.mediaRepository.findById(record.id)?.enabled !== true) continue;
      items.push({
        ...toPlaylistItem(record),
        // Administration uploads are labeled "Administrator", which names nobody.
        ...(stored.showAuthor &&
        record.source !== 'admin' &&
        record.authorName !== undefined
          ? { authorName: record.authorName }
          : {}),
        ...(variants.length > 0 ? { variants } : {}),
      });
    }
    const playlist: PlaylistResponse = {
      items,
      // Listed one by one, so that a new administrative setting stays private.
      settings: {
        slideDurationMs: stored.slideDurationMs,
        fadeDurationMs: stored.fadeDurationMs,
        playbackMode: stored.playbackMode,
        imageFit: stored.imageFit,
      },
      ...(includeVideo
        ? {
            video: {
              sound: stored.videoSound,
              maxDurationMs: stored.maxVideoDurationMs,
            },
          }
        : {}),
    };

    return reply.header('cache-control', NO_STORE_CACHE_CONTROL).send(playlist);
  });
};
