import type { FastifyInstance } from 'fastify';

/**
 * The largest file an upload may contain right now: what an administrator set,
 * or else the environment's value. It is read for every request, so a change
 * applies without a restart.
 */
export const effectiveMaxUploadBytes = (
  app: Pick<FastifyInstance, 'config' | 'settingsRepository'>,
): number =>
  app.settingsRepository.read().maxUploadBytes ?? app.config.maxUploadBytes;
