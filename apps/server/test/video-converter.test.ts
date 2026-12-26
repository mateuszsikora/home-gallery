import type * as ChildProcess from 'node:child_process';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, readFile, truncate, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createThumbnail } from '../src/media/thumbnails.js';
import {
  convertVideo,
  extractVideoFrame,
  identifyMediaBrand,
  InvalidVideoError,
  MissingVideoStreamError,
  probeVideo,
  UnsupportedVideoCodecError,
  VideoConversionTimeoutError,
  VideoFrameTooLargeError,
  VideoProbeTimeoutError,
  VideoTooLongError,
  VideoToolError,
} from '../src/media/video-converter.js';
import {
  createTemporaryDataDirectory,
  removeTemporaryDataDirectory,
} from './helpers.js';

// Real processes throughout, except where a test makes one fail to start.
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const execute = promisify(execFile);

/**
 * Homebrew's default ffmpeg is built without zscale, which only tone mapping
 * needs. CI must run that test, so there it fails instead of being skipped.
 */
const canToneMap =
  process.env['CI'] !== undefined ||
  spawnSync('ffmpeg', ['-hide_banner', '-filters'], {
    encoding: 'utf8',
  }).stdout?.includes(' zscale ');

const video = (size: string, seconds = 2, rate = 30): string[] => [
  '-f',
  'lavfi',
  '-i',
  `testsrc2=s=${size}:r=${rate}:d=${seconds}`,
];
const tone = (seconds = 2): string[] => [
  '-f',
  'lavfi',
  '-i',
  `sine=d=${seconds}`,
];
const h264 = [
  ...['-c:v', 'libx264', '-preset', 'ultrafast'],
  ...['-pix_fmt', 'yuv420p'],
];
const hevc10 = [
  ...['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params'],
  ...['log-level=none', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1'],
];

/** Every source clip, by file name. None of them is committed. */
const CLIPS: Record<string, string[]> = {
  'plain.mp4': [...video('640x360'), ...tone(), ...h264, '-c:a', 'aac'],
  'extended-aac.mp4': [...video('640x360', 1), ...tone(1), ...h264],
  'silent.mp4': [...video('640x360'), ...h264],
  'uhd.mp4': [...video('3840x2160', 1, 10), ...h264],
  'odd.mp4': [
    ...video('641x361', 1),
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p'],
  ],
  'fast.mp4': [...video('320x180', 1, 120), ...h264],
  'film.mp4': [...video('320x180', 1, 24), ...h264],
  'anamorphic.mp4': [
    ...video('720x576', 1, 25),
    ...['-vf', 'setsar=16/11', '-c:v', 'mpeg4'],
  ],
  // Displayed a quarter turn clockwise once its matrix is set below, so the
  // red left half of the frame belongs at the top.
  'sideways.mp4': [
    ...['-f', 'lavfi', '-i', 'color=red:s=320x360:r=30:d=1'],
    ...['-f', 'lavfi', '-i', 'color=blue:s=320x360:r=30:d=1'],
    ...['-filter_complex', 'hstack', ...h264],
  ],
  'hlg.mov': [
    // Mid grey as an HLG signal, where a missing conversion would show.
    ...['-f', 'lavfi', '-i', 'color=0x808080:s=640x360:r=30:d=1'],
    '-vf',
    'format=yuv420p10le,setparams=color_trc=arib-std-b67' +
      ':color_primaries=bt2020:colorspace=bt2020nc',
    ...hevc10,
  ],
  'untagged-10-bit.mov': [...video('640x360', 1), ...hevc10],
  'prores.mov': [...video('320x180', 1), '-c:v', 'prores_ks'],
  'alac.mov': [...video('640x360', 1), ...tone(1), ...h264, '-c:a', 'alac'],
  // The line separator starts a line for JavaScript, but not for ffmpeg.
  'forged-duration.mov': [
    ...[...video('320x180', 1), ...tone(1), ...h264, '-c:a', 'alac'],
    ...['-metadata', 'comment=\u2028  Duration: 00:00:30.00, start: 0'],
  ],
  'alac-then-aac.mov': [
    ...[...video('640x360', 1), ...tone(1), ...tone(1)],
    ...['-map', '0', '-map', '1', '-map', '2', ...h264],
    ...['-c:a:0', 'alac', '-c:a:1', 'aac'],
  ],
  'prores-alac.mov': [
    ...[...video('320x180', 1), ...tone(1)],
    ...['-c:v', 'prores_ks', '-c:a', 'alac'],
  ],
  'located.mov': [
    ...[...video('320x180', 1), ...tone(1), ...h264, '-c:a', 'aac'],
    ...['-metadata', 'location=+52.2297+021.0122/'],
    ...['-metadata', 'title=Private title'],
    ...['-metadata:s:v:0', 'handler_name=Private camera'],
  ],
  'audio-only.mp4': [...tone(), '-c:a', 'aac'],
  'audio-only-alac.mov': [...tone(), '-c:a', 'alac'],
  'too-long.mp4': [...video('64x64', 601, 1), ...h264],
  'too-large.mp4': [...video('5000x5000', 1, 2), ...h264],
  'too-wide.mp4': [...video('4098x64', 1, 5), ...h264],
  'streamable.mp4': [
    ...[...video('640x360'), ...h264, '-movflags', '+faststart'],
  ],
  // The sound decodes, and not one frame does.
  'noise.mp4': [
    ...[...video('640x360'), ...tone(20), ...h264],
    ...['-bsf:v', 'noise=amount=1', '-c:a', 'aac'],
  ],
  // The reverse. At this frame rate the damaged packets of sound outnumber the
  // intact ones of the picture by enough for every version to give up.
  'noisy-sound.mp4': [
    ...[...video('640x360', 2, 5), ...tone(), ...h264],
    ...['-c:a', 'aac', '-bsf:a', 'noise=amount=1'],
  ],
  'lengthy.mp4': [...video('320x180', 6), ...h264],
};

/** Sets the display matrix phones write for a portrait recording. */
const rotateQuarterTurn = async (path: string): Promise<void> => {
  const bytes = await readFile(path);
  // Skips the type and the 36 bytes of version 0 fields before the matrix.
  const matrix = bytes.indexOf('tkhd') + 4 + 36 + 4;

  for (const [index, value] of [0, 0x10000, 0, -0x10000, 0].entries()) {
    bytes.writeInt32BE(value, matrix + index * 4);
  }

  await writeFile(path, bytes);
};

/**
 * Makes the AAC track declare xHE-AAC, which the ffmpeg in the image cannot
 * open although its AAC decoder is the one in charge.
 */
const declareExtendedAac = async (path: string): Promise<void> => {
  const bytes = await readFile(path);
  const tag = Buffer.from([0x05, 0x80, 0x80, 0x80, 0x05]);
  const offset = bytes.indexOf(tag);
  expect(offset).toBeGreaterThan(0);
  bytes.set([0xf9, 0x48, 0x20], offset + tag.byteLength);
  await writeFile(path, bytes);
};

/** A still image's `ftyp` box, followed by nothing. */
const ftyp = (...brands: string[]): Buffer => {
  const [major = '', ...compatible] = brands;
  const body = Buffer.from(`ftyp${major}\0\0\0\0${compatible.join('')}`);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.byteLength + 4);
  return Buffer.concat([size, body]);
};

interface OutputStream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  color_transfer?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  channels?: number;
}

describe('video converter', { timeout: 60_000 }, () => {
  let directory: string;
  let outputs = 0;

  const clip = (name: string): string => join(directory, name);
  const nextOutput = (): string => join(directory, `output-${outputs++}.part`);

  const describeOutput = async (path: string): Promise<OutputStream[]> => {
    const { stdout } = await execute('ffprobe', [
      ...['-v', 'error', '-show_streams', '-of', 'json', path],
    ]);
    return (JSON.parse(stdout) as { streams: OutputStream[] }).streams;
  };

  const convert = async (name: string) => {
    const path = nextOutput();
    const result = await convertVideo(clip(name), path);
    return { path, result, streams: await describeOutput(path) };
  };

  /** A stand-in for ffmpeg or ffprobe, written as a shell script. */
  const program = async (name: string, script: string): Promise<string> => {
    const path = join(directory, name);
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
    return path;
  };

  beforeAll(async () => {
    directory = await createTemporaryDataDirectory();
    const pending = Object.entries(CLIPS);

    // A few at a time: together they would starve each other on a small host.
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let next = pending.pop(); next; next = pending.pop()) {
          const [name, args] = next;
          await execute('ffmpeg', [
            ...['-v', 'error', '-nostdin', '-y', ...args, clip(name)],
          ]);
        }
      }),
    );

    await rotateQuarterTurn(clip('sideways.mp4'));
    await declareExtendedAac(clip('extended-aac.mp4'));

    // Two raw streams in a row, so the container knows only the first size.
    const raw = await Promise.all(
      [video('640x360', 1, 5), video('5000x5000', 1, 2)].map(
        async (source, index) => {
          const path = clip(`part-${index}.h264`);
          await execute('ffmpeg', ['-v', 'error', ...source, ...h264, path]);
          return readFile(path);
        },
      ),
    );
    await writeFile(clip('growing.h264'), Buffer.concat(raw));
    await execute('ffmpeg', [
      ...['-v', 'error', '-r', '5', '-i', clip('growing.h264')],
      ...['-c', 'copy', clip('growing.mp4')],
    ]);
    await writeFile(
      clip('truncated.mp4'),
      (await readFile(clip('plain.mp4'))).subarray(0, 50_000),
    );
    await truncate(
      clip('streamable.mp4'),
      Math.floor((await stat(clip('streamable.mp4'))).size / 2),
    );
    await writeFile(
      clip('playlist.mp4'),
      `#EXTM3U\n#EXTINF:2,\nfile://${clip('plain.mp4')}\n#EXT-X-ENDLIST\n`,
    );

    // A 3GP recording from an older phone. ffmpeg has no AMR encoder, but the
    // format is simple enough to write a second of silence by hand.
    const frame = Buffer.alloc(32);
    frame[0] = 0x3c;
    await writeFile(
      clip('silence.amr'),
      Buffer.concat([
        Buffer.from('#!AMR\n'),
        ...Array.from({ length: 50 }, () => frame),
      ]),
    );
    await execute('ffmpeg', [
      ...['-v', 'error', ...video('176x144', 1, 15)],
      ...['-i', clip('silence.amr'), '-c:v', 'mpeg4', '-c:a', 'copy'],
      clip('phone.3gp'),
    ]);
  }, 120_000);

  afterAll(() => removeTemporaryDataDirectory(directory));

  describe('identification', () => {
    it('tells a video from an image by its brands', async () => {
      const cases: [string[], 'image' | 'video' | undefined][] = [
        [['heic', 'mif1', 'heic'], 'image'],
        [['mif1', 'mif1', 'heic', 'isom'], 'image'],
        [['msf1', 'hevc'], 'image'],
        [['avif', 'mif1', 'miaf'], 'image'],
        [['zzzz', 'isom', 'heic'], 'image'],
        [['qt  ', 'qt  '], 'video'],
        [['mp42', 'isom', 'mp42'], 'video'],
        [['3gp4', 'isom'], 'video'],
        [['zzzz', 'isom'], 'video'],
        [['jp2 ', 'jp2 '], undefined],
      ];

      for (const [brands, expected] of cases) {
        await writeFile(clip('brand'), ftyp(...brands));
        expect(await identifyMediaBrand(clip('brand')), brands.join()).toBe(
          expected,
        );
      }

      expect(await identifyMediaBrand(clip('plain.mp4'))).toBe('video');
      expect(await identifyMediaBrand(clip('alac.mov'))).toBe('video');
      expect(await identifyMediaBrand(clip('phone.3gp'))).toBe('video');
      expect(await identifyMediaBrand(clip('playlist.mp4'))).toBeUndefined();
      await writeFile(clip('empty'), '');
      expect(await identifyMediaBrand(clip('empty'))).toBeUndefined();
    });
  });

  describe('probe', () => {
    it('describes a clip as it is displayed', async () => {
      expect(await probeVideo(clip('plain.mp4'))).toMatchObject({
        width: 640,
        height: 360,
        audioTrack: 0,
      });
      expect(await probeVideo(clip('sideways.mp4'))).toEqual({
        width: 360,
        height: 640,
        durationMs: 1_000,
      });
      expect(await probeVideo(clip('hlg.mov'))).toMatchObject({
        hdrTransfer: 'arib-std-b67',
      });
    });

    it('gives each reason to refuse a file its own error', async () => {
      const cases: [string, new (...args: never[]) => Error][] = [
        ['playlist.mp4', InvalidVideoError],
        ['truncated.mp4', InvalidVideoError],
        // The index comes first here, so ffprobe alone sees nothing wrong.
        ['streamable.mp4', InvalidVideoError],
        ['audio-only.mp4', MissingVideoStreamError],
        ['audio-only-alac.mov', MissingVideoStreamError],
        ['prores.mov', UnsupportedVideoCodecError],
        ['prores-alac.mov', UnsupportedVideoCodecError],
        ['too-long.mp4', VideoTooLongError],
        ['too-wide.mp4', VideoFrameTooLargeError],
        // Over the limit ffprobe decodes within, which must not hide the reason.
        ['too-large.mp4', VideoFrameTooLargeError],
      ];

      for (const [name, expected] of cases) {
        await expect(probeVideo(clip(name)), name).rejects.toThrow(expected);
      }

      await expect(probeVideo(clip('prores.mov'))).rejects.toThrow(
        'The PRORES video format is not supported; use H.264, HEVC, or MPEG-4',
      );
    });

    it('accepts a clip whose sound it cannot decode', async () => {
      // ffprobe alone refuses both files, because it opens every decoder.
      expect(await probeVideo(clip('alac.mov'))).toEqual({
        width: 640,
        height: 360,
        durationMs: 1_000,
      });
      expect(await probeVideo(clip('alac-then-aac.mov'))).toMatchObject({
        audioTrack: 1,
      });
    });

    it('accepts AAC sound of a kind its decoder may not implement', async () => {
      expect(await probeVideo(clip('extended-aac.mp4'))).toMatchObject({
        width: 640,
        height: 360,
      });
    });

    it('takes the duration from ffmpeg and not from metadata', async () => {
      expect(await probeVideo(clip('forged-duration.mov'))).toMatchObject({
        durationMs: 1_000,
      });
    });

    it('survives a process that cannot be started', async () => {
      // What Node does when it has no file descriptors left: a child without
      // streams that reports the error later, or an exception right away.
      const failures = [
        () => {
          const child = new EventEmitter();
          process.nextTick(() => child.emit('error', new Error('EMFILE')));
          return child as ReturnType<typeof spawn>;
        },
        () => {
          throw new Error('EBADF');
        },
      ];

      for (const failure of failures) {
        vi.mocked(spawn).mockImplementationOnce(failure);
        await expect(probeVideo(clip('plain.mp4'))).rejects.toThrow(
          VideoToolError,
        );
      }
    });

    it('stops a probe that hangs', async () => {
      const ffprobePath = await program('hanging-probe', 'exec sleep 60');

      await expect(
        probeVideo(clip('plain.mp4'), { ffprobePath, timeoutMs: 300 }),
      ).rejects.toThrow(VideoProbeTimeoutError);
    });

    it('does not blame the file when a program is missing', async () => {
      await expect(
        probeVideo(clip('plain.mp4'), { ffprobePath: '/nonexistent/ffprobe' }),
      ).rejects.toThrow(VideoToolError);
      await expect(
        convertVideo(clip('plain.mp4'), nextOutput(), {
          ffmpegPath: '/nonexistent/ffmpeg',
        }),
      ).rejects.toThrow(VideoToolError);
    });
  });

  describe('conversion', () => {
    it('keeps the size and the length of a small clip with sound', async () => {
      const { path, result, streams } = await convert('plain.mp4');

      expect(result).toMatchObject({ width: 640, height: 360 });
      expect(Math.abs(result.durationMs - 2_000)).toBeLessThan(100);
      expect(streams).toMatchObject([
        { codec_name: 'h264', width: 640, height: 360, pix_fmt: 'yuv420p' },
        { codec_name: 'aac', channels: 2 },
      ]);

      // A browser can start playing before the whole file has arrived.
      const bytes = await readFile(path);
      expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat'));
    });

    it('scales down to 1080p and turns a sideways clip upright', async () => {
      expect((await convert('uhd.mp4')).result).toMatchObject({
        width: 1_920,
        height: 1_080,
      });

      const { path, result } = await convert('sideways.mp4');
      expect(result).toMatchObject({ width: 360, height: 640 });

      const frame = nextOutput();
      await extractVideoFrame(path, frame);
      const pixel = async (top: number): Promise<number[]> => [
        ...(await sharp(frame)
          .extract({ left: 180, top, width: 1, height: 1 })
          .removeAlpha()
          .raw()
          .toBuffer()),
      ];
      const [topRed = 0, , topBlue = 0] = await pixel(100);
      const [bottomRed = 0, , bottomBlue = 0] = await pixel(540);
      expect(topRed).toBeGreaterThan(topBlue + 100);
      expect(bottomBlue).toBeGreaterThan(bottomRed + 100);
    });

    it('converts odd, silent, and non-square sources', async () => {
      expect((await convert('odd.mp4')).result).toMatchObject({
        width: 640,
        height: 360,
      });
      expect((await convert('silent.mp4')).streams).toHaveLength(1);

      const { result, streams } = await convert('anamorphic.mp4');
      expect(result).toMatchObject({ width: 720, height: 396 });
      expect(streams[0]?.sample_aspect_ratio).toBe('1:1');
    });

    it('caps the frame rate without raising a lower one', async () => {
      expect((await convert('fast.mp4')).streams[0]?.r_frame_rate).toBe('30/1');
      expect((await convert('film.mp4')).streams[0]?.r_frame_rate).toBe('24/1');
    });

    it.skipIf(!canToneMap)('tone-maps a clip that declares HLG', async () => {
      const { path, streams } = await convert('hlg.mov');

      expect(streams[0]).toMatchObject({
        pix_fmt: 'yuv420p',
        color_transfer: 'bt709',
      });

      const frame = nextOutput();
      await extractVideoFrame(path, frame);
      const { channels } = await sharp(frame).stats();
      // Neutral stays neutral, and neither crushed nor blown out.
      const means = channels.slice(0, 3).map(({ mean }) => mean);
      expect(Math.max(...means) - Math.min(...means)).toBeLessThan(6);
      expect(Math.min(...means)).toBeGreaterThan(60);
      expect(Math.max(...means)).toBeLessThan(200);
    });

    it('converts a 10-bit clip that declares no color space', async () => {
      const { streams } = await convert('untagged-10-bit.mov');

      expect(streams[0]?.pix_fmt).toBe('yuv420p');
    });

    it('uses the first supported sound track or none', async () => {
      const codecs = async (name: string): Promise<string[]> =>
        (await convert(name)).streams.map(({ codec_name }) => codec_name);

      expect(await codecs('alac.mov')).toEqual(['h264']);
      expect(await codecs('alac-then-aac.mov')).toEqual(['h264', 'aac']);
      expect(await codecs('phone.3gp')).toEqual(['h264', 'aac']);
    });

    it('keeps the picture when AAC sound cannot be opened', async () => {
      // Whether a real file does this depends on the version of ffmpeg, so
      // these fail the way version 5 does on one with xHE-AAC.
      const ffprobePath = await program(
        'ffprobe-without-sound',
        `case "$*" in *pipe:0) exec ffprobe "$@";; esac; exit 1`,
      );
      const ffmpegPath = await program(
        'ffmpeg-without-sound',
        `case "$*" in *-frames:a*) exit 1;; esac; exec ffmpeg "$@"`,
      );
      const output = nextOutput();

      await convertVideo(clip('plain.mp4'), output, {
        ffmpegPath,
        ffprobePath,
      });
      expect(await describeOutput(output)).toMatchObject([
        { codec_name: 'h264' },
      ]);
    });

    it('drops sound too damaged to decode and keeps the picture', async () => {
      const { result, streams } = await convert('noisy-sound.mp4');

      expect(result).toMatchObject({ width: 640, height: 360 });
      expect(streams).toMatchObject([{ codec_name: 'h264' }]);
    });

    it('does not decode frames that outgrow the limit', async () => {
      const { path, result } = await convert('growing.mp4');
      expect(result).toMatchObject({ width: 640, height: 360 });

      // The large frames would otherwise be in there, scaled down.
      const { stdout } = await execute('ffprobe', [
        ...['-v', 'error', '-count_packets', '-select_streams', 'v'],
        ...['-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', path],
      ]);
      expect(Number(stdout.trim().replace(',', ''))).toBe(5);
    });

    it('names ffmpeg when it is killed', async () => {
      const ffmpegPath = await program('killed', 'kill -KILL $$');
      await expect(
        convertVideo(clip('plain.mp4'), nextOutput(), { ffmpegPath }),
      ).rejects.toThrow(`${ffmpegPath} was terminated by SIGKILL`);
    });

    it('drops the metadata of the source', async () => {
      const source = await readFile(clip('located.mov'), 'latin1');
      const { path } = await convert('located.mov');
      const output = await readFile(path, 'latin1');

      for (const secret of ['+52.2297', 'Private title', 'Private camera']) {
        expect(source).toContain(secret);
        expect(output).not.toContain(secret);
      }
    });

    it('refuses a clip of which no frame can be decoded', async () => {
      const output = nextOutput();

      await expect(convertVideo(clip('noise.mp4'), output)).rejects.toThrow(
        InvalidVideoError,
      );
      expect(existsSync(output)).toBe(false);

      // Depending on the damage, ffmpeg may instead succeed with sound alone.
      const ffmpegPath = await program(
        'sound-only',
        `for last; do :; done
         exec ffmpeg -v error -f lavfi -i sine=d=1 -c:a aac -f mp4 "$last"`,
      );
      await expect(
        convertVideo(clip('plain.mp4'), output, { ffmpegPath }),
      ).rejects.toThrow(InvalidVideoError);
      expect(existsSync(output)).toBe(false);
    });

    it('extracts a frame that becomes a thumbnail', async () => {
      const { path } = await convert('plain.mp4');
      const frame = nextOutput();
      const thumbnail = nextOutput();

      await extractVideoFrame(path, frame);
      await createThumbnail(frame, thumbnail);
      expect(await sharp(thumbnail).metadata()).toMatchObject({
        format: 'webp',
        width: 480,
        height: 270,
      });

      // Shorter than the point the frame is normally taken from.
      const short = await convert('odd.mp4');
      const firstFrame = nextOutput();
      await extractVideoFrame(short.path, firstFrame);
      expect((await sharp(firstFrame).metadata()).width).toBe(640);
    });

    it('restricts every process that reads the source', async () => {
      const log = clip('calls.log');
      const recorder = (name: string) =>
        program(
          `recording-${name}`,
          `echo "$*" >> '${log}'
           [ ${name} = ffprobe ] || { ps -o nice= -p $$; env; } > '${log}.context'
           exec ${name} "$@"`,
        );
      vi.stubEnv('HOME_GALLERY_INGESTION_TOKEN', 'must-not-be-inherited');

      try {
        await convertVideo(clip('alac.mov'), nextOutput(), {
          ffmpegPath: await recorder('ffmpeg'),
          ffprobePath: await recorder('ffprobe'),
        });
      } finally {
        vi.unstubAllEnvs();
      }

      const calls = (await readFile(log, 'utf8')).trim().split('\n');
      expect(calls).toHaveLength(6);

      for (const call of calls) {
        expect(call).toMatch(
          /-format_whitelist mov,mp4,m4a,3gp,3g2,mj2 -protocol_whitelist (?:file|pipe) -codec_whitelist h264,hevc,mpeg4,aac,amrnb,amrwb -max_pixels 16777216 /u,
        );
      }

      // The conversion is the last ffmpeg to run.
      const context = await readFile(`${log}.context`, 'utf8');
      expect(context).toMatch(/^\s*(?:19|20)\n/u);
      expect(context).not.toContain('must-not-be-inherited');
    });
  });

  // These wait for real time to pass, so they may as well do it together.
  describe.concurrent('interruption', () => {
    /** Reads its input no faster than it would play. */
    const slowFfmpeg = (name: string): Promise<string> =>
      program(name, `echo $$ > '${clip(name)}.pid'\nexec ffmpeg -re "$@"`);

    it('stops a conversion that makes no progress', async ({ expect }) => {
      const output = nextOutput();
      const ffmpegPath = await program(
        'stalled',
        `for last; do :; done
         echo partial > "\${last#file:}"
         while :; do echo frame=5; echo out_time_us=100; sleep 0.1; done`,
      );

      await expect(
        convertVideo(clip('plain.mp4'), output, {
          ffmpegPath,
          stallTimeoutMs: 1_000,
        }),
      ).rejects.toThrow(VideoConversionTimeoutError);
      expect(existsSync(output)).toBe(false);
    });

    it('lets a slow conversion finish that keeps progressing', async ({
      expect,
    }) => {
      const startedAt = Date.now();
      const stallTimeoutMs = 3_000;

      await expect(
        convertVideo(clip('lengthy.mp4'), nextOutput(), {
          ffmpegPath: await slowFfmpeg('slow'),
          stallTimeoutMs,
        }),
      ).resolves.toMatchObject({ durationMs: 6_000 });
      expect(Date.now() - startedAt).toBeGreaterThan(stallTimeoutMs);
    });

    it('kills the process and removes the output on request', async ({
      expect,
    }) => {
      const output = nextOutput();
      const controller = new AbortController();
      const reason = new Error('deleted');
      const conversion = convertVideo(clip('lengthy.mp4'), output, {
        ffmpegPath: await slowFfmpeg('cancelled'),
        signal: controller.signal,
      });
      const settled = expect(conversion).rejects.toBe(reason);

      await vi.waitFor(() => expect(existsSync(output)).toBe(true), 10_000);
      const pid = Number(await readFile(clip('cancelled.pid'), 'utf8'));
      expect(process.kill(pid, 0)).toBe(true);
      controller.abort(reason);
      await settled;

      expect(() => process.kill(pid, 0)).toThrow('ESRCH');
      expect(existsSync(output)).toBe(false);
    });

    it('starts nothing once it is cancelled', async ({ expect }) => {
      await expect(
        convertVideo(clip('plain.mp4'), nextOutput(), {
          signal: AbortSignal.abort(new Error('shutting down')),
        }),
      ).rejects.toThrow('shutting down');
    });
  });
});
