import { truncate } from 'node:fs/promises';
import { connect, type AddressInfo, type Socket } from 'node:net';

import { API_ROUTES } from '@home-gallery/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { shutdownApp } from '../src/shutdown.js';
import {
  createTemporaryDataDirectory,
  createTestConfig,
  removeTemporaryDataDirectory,
  storeTestVideo,
} from './helpers.js';

describe('server shutdown', () => {
  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await createTemporaryDataDirectory();
  });

  afterEach(async () => {
    await removeTemporaryDataDirectory(dataDirectory);
  });

  it('closes Fastify and the database cleanly after SIGTERM', async () => {
    const app = await createApp(createTestConfig(dataDirectory));

    await expect(shutdownApp(app, 'SIGTERM', 1_000)).resolves.toBe(0);

    expect(app.database.open).toBe(false);
  });

  it.each([
    ['is still being read', 64 * 1024 * 1024],
    // Read to the end long before the client takes it all.
    ['waits in the buffers', 8 * 1024 * 1024],
  ])('cuts off a paused video that %s', async (_name, size) => {
    const app = await createApp(createTestConfig(dataDirectory));
    const { record } = await storeTestVideo(app);
    await truncate(
      app.mediaStorage.resolveMediaPath(record.storedFilename),
      size,
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;

    const client = await new Promise<Socket>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(
          `GET ${API_ROUTES.mediaContentById(record.id)} HTTP/1.1\r\n` +
            'Host: gallery\r\n\r\n',
        );
      });
      socket.once('error', reject);
      socket.once('readable', () => {
        // Takes the beginning, and then nothing more.
        socket.read(1);
        resolve(socket);
      });
    });
    client.on('error', () => undefined);

    try {
      await expect(shutdownApp(app, 'SIGTERM', 5_000)).resolves.toBe(0);
      expect(app.database.open).toBe(false);
    } finally {
      client.destroy();
    }
  });
});
