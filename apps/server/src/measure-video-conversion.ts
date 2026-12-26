import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  convertVideo,
  extractVideoFrame,
  probeVideo,
} from './media/video-converter.js';

/**
 * Converts one file the way the server does and prints how long it took, so an
 * operator can judge a host before anybody sends it a video. The result is
 * discarded. `docs/VALIDATION.md` documents how to run it.
 */
const measure = async (inputPath: string): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'home-gallery-measure-'));

  try {
    const source = await probeVideo(inputPath);
    const outputPath = join(directory, 'converted.mp4');
    const startedAt = performance.now();
    const converted = await convertVideo(inputPath, outputPath);
    await extractVideoFrame(outputPath, join(directory, 'frame.png'));
    const elapsedMs = performance.now() - startedAt;

    const describe = (video: typeof converted): string =>
      `${video.width}x${video.height}, ${(video.durationMs / 1_000).toFixed(1)} s`;

    console.log(
      `Source:    ${describe(source)}${source.hdrTransfer === undefined ? '' : ', HDR'}`,
    );
    console.log(`Converted: ${describe(converted)}`);
    console.log(
      `Elapsed:   ${(elapsedMs / 1_000).toFixed(1)} s ` +
        `(${(elapsedMs / source.durationMs).toFixed(2)} s per second of video)`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const [inputPath] = process.argv.slice(2);

if (inputPath === undefined) {
  console.error('Usage: node dist/measure-video-conversion.js <video file>');
  process.exitCode = 1;
} else {
  try {
    await measure(inputPath);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
