import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { open, rm, stat, type FileHandle } from 'node:fs/promises';
import { availableParallelism } from 'node:os';

export const MAX_VIDEO_DURATION_MS = 10 * 60 * 1_000;

/** Longest side of a source frame; larger ones cost a small host too much. */
export const MAX_VIDEO_FRAME_EDGE = 4_096;

/** Bounds a probe, which runs while an upload request is waiting for it. */
export const VIDEO_PROBE_TIMEOUT_MS = 8_000;

/** How long a conversion may go without encoding anything new. */
export const VIDEO_STALL_TIMEOUT_MS = 5 * 60 * 1_000;

/**
 * The probe that opens a conversion runs in the background, possibly on a host
 * that is busy with something else, so it can afford to be patient.
 */
const BACKGROUND_PROBE_TIMEOUT_MS = 60_000;

/**
 * Decoder and encoder threads each hold whole frames, so an uncapped count
 * would let one 4K clip take gigabytes on a host with many cores.
 */
const MAX_THREADS = 4;

const DEMUXERS = 'mov,mp4,m4a,3gp,3g2,mj2';

/** Accepted codecs by the name ffprobe reports. */
const VIDEO_CODECS = new Set(['h264', 'hevc', 'mpeg4']);

/** AAC is what phones record today, and AMR what they put in 3GP files. */
const AUDIO_CODECS = new Set(['aac', 'amr_nb', 'amr_wb']);

/** The decoders of those codecs, which are not always named after them. */
const DECODERS = 'h264,hevc,mpeg4,aac,amrnb,amrwb';

/**
 * What every process that reads an untrusted file is started with. Without the
 * first two a playlist dressed up as a video could make ffmpeg read other files
 * or open connections; the third keeps dozens of old decoders out of reach. The
 * last is for a frame size that is not the declared one or grows on the way: a
 * file of a few hundred kilobytes could otherwise take gigabytes to decode.
 */
const inputGuards = (protocol: 'file' | 'pipe'): string[] => [
  '-format_whitelist',
  DEMUXERS,
  '-protocol_whitelist',
  protocol,
  '-codec_whitelist',
  DECODERS,
  '-max_pixels',
  String(MAX_VIDEO_FRAME_EDGE ** 2),
];

/** Names the protocol, so no path can be taken for an option or a URL. */
const fileUrl = (path: string): string => `file:${path}`;

/** The file is damaged, or is not an MP4 or QuickTime file to begin with. */
export class InvalidVideoError extends Error {
  constructor(options?: ErrorOptions) {
    super('The file is not a readable MP4 or QuickTime video', options);
    this.name = 'InvalidVideoError';
  }
}

export class MissingVideoStreamError extends Error {
  constructor() {
    super('The file contains no video, only sound or other data');
    this.name = 'MissingVideoStreamError';
  }
}

export class UnsupportedVideoCodecError extends Error {
  constructor(codec: string | undefined) {
    super(
      `${
        codec === undefined
          ? 'The video format is not supported'
          : `The ${codec.toUpperCase()} video format is not supported`
      }; use H.264, HEVC, or MPEG-4`,
    );
    this.name = 'UnsupportedVideoCodecError';
  }
}

export class UnsupportedVideoFormatError extends Error {
  constructor() {
    super('The video format is not supported; use MP4 or QuickTime');
    this.name = 'UnsupportedVideoFormatError';
  }
}

export class VideoTooLongError extends Error {
  constructor() {
    super(`The video is longer than ${MAX_VIDEO_DURATION_MS / 60_000} minutes`);
    this.name = 'VideoTooLongError';
  }
}

export class VideoFrameTooLargeError extends Error {
  constructor() {
    super(
      `The video is larger than ${MAX_VIDEO_FRAME_EDGE} pixels on one side`,
    );
    this.name = 'VideoFrameTooLargeError';
  }
}

export class VideoProbeTimeoutError extends Error {
  constructor() {
    super('Checking the video took too long');
    this.name = 'VideoProbeTimeoutError';
  }
}

export class VideoConversionTimeoutError extends Error {
  constructor() {
    super('The video conversion stopped making progress');
    this.name = 'VideoConversionTimeoutError';
  }
}

/** ffmpeg is missing or failed for a reason that is not the file's fault. */
export class VideoToolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VideoToolError';
  }
}

export interface VideoToolOptions {
  /** Kills the running process; the call then rejects with its reason. */
  signal?: AbortSignal | undefined;
  /** Defaults to the program found on the path. */
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
}

export interface ProbeVideoOptions extends VideoToolOptions {
  timeoutMs?: number | undefined;
}

export interface ConvertVideoOptions extends VideoToolOptions {
  stallTimeoutMs?: number | undefined;
}

export interface VideoProbe {
  /** Dimensions as displayed, with any rotation applied. */
  width: number;
  height: number;
  durationMs: number;
  /** Set when the file declares a high dynamic range transfer function. */
  hdrTransfer?: HdrTransfer;
  /** Position of the first supported track among the audio tracks. */
  audioTrack?: number;
}

export interface ConvertedVideo {
  width: number;
  height: number;
  durationMs: number;
}

interface RunOptions {
  /** What errors call the program, where the command only launches it. */
  name?: string;
  signal: AbortSignal | undefined;
  /** Without a watchdog this bounds the total time. */
  timeoutMs: number;
  timeoutError: () => Error;
  input?: Buffer;
  /** Receives stdout instead of the result; returns true on progress. */
  watchdog?: (chunk: string) => boolean;
}

interface RunResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_CHARACTERS = 64 * 1024;

/**
 * Runs a program to its end and settles only once it is gone, so a caller may
 * delete the files it was writing. A non-zero exit code is a result, not an
 * error, because what it means depends on the program.
 */
const run = (
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const { name = command, signal, watchdog } = options;
    signal?.throwIfAborted();

    const failToStart = (error: unknown): void => {
      reject(new VideoToolError(`Could not run ${name}`, { cause: error }));
    };
    let child: ChildProcessWithoutNullStreams;

    try {
      // The environment holds the server's credentials, which a program that
      // parses untrusted files has no use for.
      child = spawn(command, args, {
        env: { PATH: process.env['PATH'] },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      failToStart(error);
      return;
    }

    child.on('error', failToStart);

    // Without a process the event above follows, and there may be no streams:
    // Node leaves them out when it has run out of file descriptors.
    if (child.pid === undefined) return;

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let failure: { reason: unknown } | undefined;

    const kill = (reason: unknown): void => {
      failure ??= { reason };
      child.kill('SIGKILL');
    };
    const onAbort = (): void => {
      kill(signal?.reason);
    };
    const timer = setTimeout(() => {
      kill(options.timeoutError());
    }, options.timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (watchdog !== undefined) {
        if (watchdog(chunk.toString('latin1'))) timer.refresh();
        return;
      }

      stdoutBytes += chunk.byteLength;

      if (stdoutBytes > MAX_STDOUT_BYTES) {
        kill(new InvalidVideoError());
      } else {
        stdout.push(chunk);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARACTERS);
    });
    // The program may exit without reading its input to the end.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);

    child.on('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);

      if (failure !== undefined) {
        // Whatever stopped the process is what the caller asked for or set up.
        reject(failure.reason as Error);
      } else if (exitCode === null) {
        reject(
          new VideoToolError(`${name} was terminated by ${exitSignal}`, {
            cause: stderr,
          }),
        );
      } else {
        resolve({ exitCode, stdout: Buffer.concat(stdout), stderr });
      }
    });
  });

/** Runs long work behind everything else, so the server stays responsive. */
const runInBackground = (
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> =>
  // `nice` rather than `os.setPriority`: on Linux the latter reaches only the
  // first thread, and ffmpeg may have started others by then.
  run('nice', ['-n', '19', command, ...args], { ...options, name: command });

const toolFailure = (tool: string, { exitCode, stderr }: RunResult): Error =>
  new VideoToolError(`${tool} failed with exit code ${exitCode}`, {
    cause: stderr,
  });

/** HEIC, HEIF, and AVIF stills and sequences share the `ftyp` box with MP4. */
const IMAGE_BRAND = /^(?:hei[cxms]|hev[cxms]|mi[fa][12f]|msf1|avi[fs])$/u;

const VIDEO_BRAND =
  /^(?:qt {2}|iso[m2-9a-c]|mp4[12v]|avc1|M4V.|3g[2egprs].|MSNV|dash)$/u;

/**
 * What a QuickTime file starts with if it has no `ftyp` box, which the format
 * came to know only later. No image format has any of these in that place.
 */
const QUICKTIME_ATOM = /^(?:moov|mdat|wide|free|skip|pnot)$/u;

/** More brands than any real file lists, and still a single small read. */
const MAX_FTYP_BYTES = 1_024;

/**
 * Tells a video from an image by the brands in the leading `ftyp` box. The file
 * name and the declared type come from the client and prove nothing. Old
 * QuickTime files have no such box and are known by the atom they start with.
 * Returns `undefined` for any other file without one, which most images are,
 * and for brands of neither kind.
 */
export const identifyMediaBrand = async (
  path: string,
): Promise<'image' | 'video' | undefined> => {
  const handle = await open(path, 'r');

  try {
    const header = Buffer.alloc(MAX_FTYP_BYTES);
    const { bytesRead } = await handle.read(header, 0, MAX_FTYP_BYTES, 0);

    if (bytesRead < 16) return undefined;

    const type = header.toString('latin1', 4, 8);

    if (QUICKTIME_ATOM.test(type)) return 'video';
    if (type !== 'ftyp') return undefined;

    const end = Math.min(header.readUInt32BE(0), bytesRead);
    // The major brand, then the compatible ones after a version number.
    const brands = [header.toString('latin1', 8, 12)];

    for (let offset = 16; offset + 4 <= end; offset += 4) {
      brands.push(header.toString('latin1', offset, offset + 4));
    }

    const kinds = brands.map((brand) =>
      IMAGE_BRAND.test(brand)
        ? 'image'
        : VIDEO_BRAND.test(brand)
          ? 'video'
          : undefined,
    );

    // The major brand decides. Where it is unfamiliar, an image brand wins,
    // because images also list general MP4 brands but not the reverse.
    return (
      kinds[0] ??
      (['image', 'video'] as const).find((kind) => kinds.includes(kind))
    );
  } finally {
    await handle.close();
  }
};

/** What files of the other common video formats start with, by position. */
const OTHER_VIDEO_SIGNATURES: readonly (readonly [number, string])[] = [
  [0, '\x1a\x45\xdf\xa3'], // Matroska and WebM
  [8, 'AVI '],
  [0, 'FLV\x01'],
  [0, '\x30\x26\xb2\x75\x8e\x66\xcf\x11'], // Windows Media
  [0, '\0\0\x01\xba'], // MPEG program stream
];

/**
 * Recognizes a video that is not an MP4 or QuickTime file, so that its sender
 * can be told so instead of that it is a broken image.
 */
export const isOtherVideoFormat = async (path: string): Promise<boolean> => {
  const handle = await open(path, 'r');

  try {
    const header = Buffer.alloc(16);
    await handle.read(header, 0, 16, 0);

    return OTHER_VIDEO_SIGNATURES.some(
      ([offset, signature]) =>
        header.toString('latin1', offset, offset + signature.length) ===
        signature,
    );
  } finally {
    await handle.close();
  }
};

/** Enough for a long fragmented file, without a hostile one stalling the scan. */
const MAX_SCANNED_BOXES = 10_000;

/**
 * Whether the index or the media data claims to extend past the end of the
 * file. ffmpeg converts what is left of such a file and reports success, so a
 * video whose transfer was cut short would be stored silently shortened.
 */
const isTruncated = async (
  handle: FileHandle,
  size: number,
): Promise<boolean> => {
  const header = Buffer.alloc(16);
  let offset = 0;

  for (let boxes = 0; boxes < MAX_SCANNED_BOXES; boxes += 1) {
    const { bytesRead } = await handle.read(header, 0, 16, offset);

    if (bytesRead < 8) return false;

    const type = header.toString('latin1', 4, 8);
    let boxSize = header.readUInt32BE(0);

    if (boxSize === 1 && bytesRead === 16) {
      boxSize = Number(header.readBigUInt64BE(8));
    }

    // Zero means "to the end of the file"; anything else this small is not a
    // box, and players ignore such a tail as well.
    if (boxSize < 8) return false;

    offset += boxSize;

    if (offset > size) return type === 'mdat' || type === 'moov';
  }

  return false;
};

/** Transfer functions as ffmpeg names them: HLG and PQ. */
const HDR_TRANSFERS = ['arib-std-b67', 'smpte2084'] as const;
type HdrTransfer = (typeof HDR_TRANSFERS)[number];

interface Track {
  type: string;
  codec: string | undefined;
  /** What is known about a video track. */
  stream?: ProbedStream;
}

interface Inspection {
  tracks: Track[];
  durationMs: number | undefined;
}

/** The parts of ffprobe's report that are asked for below. */
interface ProbedStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  color_transfer?: string;
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
}

interface ProbeReport {
  streams?: ProbedStream[];
  format?: { duration?: string };
}

/** Names ffmpeg uses for a codec it does not know. */
const knownCodec = (name: string | undefined): string | undefined =>
  name === undefined || name === 'unknown' || name === 'none'
    ? undefined
    : name;

const toMilliseconds = (seconds: number): number | undefined =>
  Number.isFinite(seconds) && seconds > 0
    ? Math.max(1, Math.round(seconds * 1_000))
    : undefined;

interface ProbeContext {
  ffmpeg: string;
  ffprobe: string;
  runOptions: () => RunOptions;
}

const createProbeContext = (
  options: ProbeVideoOptions,
  defaultTimeoutMs: number,
): ProbeContext => {
  // One deadline for however many processes the probe needs.
  const deadline = Date.now() + (options.timeoutMs ?? defaultTimeoutMs);

  return {
    ffmpeg: options.ffmpegPath ?? 'ffmpeg',
    ffprobe: options.ffprobePath ?? 'ffprobe',
    runOptions: () => ({
      signal: options.signal,
      timeoutMs: Math.max(1, deadline - Date.now()),
      timeoutError: () => new VideoProbeTimeoutError(),
    }),
  };
};

const runFfprobe = (
  context: ProbeContext,
  source: string | Buffer,
): Promise<RunResult> =>
  run(
    context.ffprobe,
    [
      '-v',
      'error',
      ...inputGuards(typeof source === 'string' ? 'file' : 'pipe'),
      '-show_entries',
      'stream=codec_type,codec_name,width,height,color_transfer' +
        ':stream_disposition=attached_pic:stream_side_data=rotation' +
        ':format=duration',
      '-of',
      'json',
      typeof source === 'string' ? fileUrl(source) : 'pipe:0',
    ],
    {
      ...context.runOptions(),
      ...(typeof source === 'string' ? {} : { input: source }),
    },
  );

const parseReport = ({ stdout }: RunResult): Inspection => {
  const report = JSON.parse(stdout.toString('utf8')) as ProbeReport;

  return {
    tracks: (report.streams ?? [])
      // Cover art is stored as a video stream, which ffmpeg's `V` leaves out.
      .filter(({ disposition }) => disposition?.attached_pic !== 1)
      .map((stream) => ({
        type: stream.codec_type ?? 'unknown',
        codec: knownCodec(stream.codec_name),
        stream,
      })),
    durationMs: toMilliseconds(Number(report.format?.duration)),
  };
};

/**
 * Reads a file that ffprobe gives up on. ffprobe insists on opening a decoder
 * for every track, so sound in an unsupported format, or a frame over the size
 * limit, leaves it with nothing to say about the rest. ffmpeg opens none for
 * streams it only copies: it lists the tracks, and then hands ffprobe a single
 * video frame without the others.
 */
const inspectWithoutDecoding = async (
  context: ProbeContext,
  inputPath: string,
): Promise<Inspection> => {
  const input = [
    '-nostdin',
    '-nostats',
    ...inputGuards('file'),
    '-i',
    fileUrl(inputPath),
  ];
  const listing = await run(
    context.ffmpeg,
    [
      ...input,
      ...['-map', '0:V?', '-map', '0:a?', '-c', 'copy', '-t', '0'],
      ...['-f', 'framecrc', 'pipe:1'],
    ],
    context.runOptions(),
  );

  if (listing.exitCode !== 0) {
    throw new InvalidVideoError({ cause: listing.stderr });
  }

  const tracks: Track[] = [];

  for (const [, field, index, value] of listing.stdout
    .toString('utf8')
    .matchAll(/^#(media_type|codec_id|dimensions) (\d+): (\S+)$/gmu)) {
    const track = (tracks[Number(index)] ??= {
      type: 'unknown',
      codec: undefined,
    });

    if (field === 'media_type') {
      track.type = value ?? 'unknown';
    } else if (field === 'codec_id') {
      track.codec = knownCodec(value);
    } else {
      const [width = 0, height = 0] = (value ?? '').split('x').map(Number);
      track.stream = { width, height };
    }
  }

  // Metadata from the file cannot imitate this line: ffmpeg indents and pads
  // the names and the continuation lines of everything it prints from there.
  // The `m` flag would undo that, because it also takes the line separators for
  // line starts that ffmpeg prints as they are.
  const [, hours, minutes, seconds] =
    /(?:^|\n) {2}Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?),/u.exec(
      listing.stderr,
    ) ?? [];
  const durationMs = toMilliseconds(
    Number(hours) * 3_600 + Number(minutes) * 60 + Number(seconds),
  );
  const video = tracks.find(({ type }) => type === 'video');

  // Already enough to refuse the file, and to say why.
  if (
    video?.codec === undefined ||
    !VIDEO_CODECS.has(video.codec) ||
    isFrameTooLarge(video.stream)
  ) {
    return { tracks, durationMs };
  }

  const frame = await run(
    context.ffmpeg,
    [
      ...input,
      ...['-map', '0:V:0', '-c', 'copy', '-frames:v', '1'],
      ...['-movflags', '+frag_keyframe+empty_moov', '-f', 'mov', 'pipe:1'],
    ],
    context.runOptions(),
  );
  const report = await runFfprobe(context, frame.stdout);

  if (frame.exitCode !== 0 || report.exitCode !== 0) {
    throw new InvalidVideoError({ cause: frame.stderr + report.stderr });
  }

  const [frameTrack] = parseReport(report).tracks;

  if (frameTrack?.stream !== undefined) video.stream = frameTrack.stream;

  // A supported codec has variants its decoder does not implement. Such a track
  // is no more use than one in another format.
  for (const [index, track] of tracks
    .filter(({ type }) => type === 'audio')
    .entries()) {
    if (track.codec === undefined || !AUDIO_CODECS.has(track.codec)) continue;

    const { exitCode } = await run(
      context.ffmpeg,
      [
        ...input,
        ...['-map', `0:a:${index}`, '-frames:a', '1', '-f', 'null', '-'],
      ],
      context.runOptions(),
    );

    if (exitCode === 0) break;

    track.codec = undefined;
  }

  return { tracks, durationMs };
};

const inspect = async (
  context: ProbeContext,
  inputPath: string,
): Promise<Inspection> => {
  const report = await runFfprobe(context, inputPath);

  // Which of the many possible reasons it was is not always printed, so this is
  // also where a file that nothing can read ends up.
  return report.exitCode === 0
    ? parseReport(report)
    : inspectWithoutDecoding(context, inputPath);
};

const isFrameTooLarge = ({ width = 0, height = 0 }: ProbedStream = {}) =>
  Math.max(width, height) > MAX_VIDEO_FRAME_EDGE;

/** Checks an inspected file against the limits and picks what to convert. */
const toProbe = ({ tracks, durationMs }: Inspection): VideoProbe => {
  const video = tracks.find(({ type }) => type === 'video');

  if (video === undefined) throw new MissingVideoStreamError();

  if (video.codec === undefined || !VIDEO_CODECS.has(video.codec)) {
    throw new UnsupportedVideoCodecError(video.codec);
  }

  const { width = 0, height = 0, ...stream } = video.stream ?? {};

  if (durationMs === undefined || width <= 0 || height <= 0) {
    throw new InvalidVideoError();
  }

  if (durationMs > MAX_VIDEO_DURATION_MS) throw new VideoTooLongError();

  if (isFrameTooLarge(video.stream)) {
    throw new VideoFrameTooLargeError();
  }

  const rotation =
    stream.side_data_list?.find((data) => data.rotation !== undefined)
      ?.rotation ?? 0;
  const sideways = Math.round(Math.abs(rotation) / 90) % 2 === 1;
  const hdrTransfer = HDR_TRANSFERS.find(
    (transfer) => transfer === stream.color_transfer,
  );
  const audioTrack = tracks
    .filter(({ type }) => type === 'audio')
    .findIndex(({ codec }) => codec !== undefined && AUDIO_CODECS.has(codec));

  return {
    width: sideways ? height : width,
    height: sideways ? width : height,
    durationMs,
    ...(hdrTransfer === undefined ? {} : { hdrTransfer }),
    ...(audioTrack === -1 ? {} : { audioTrack }),
  };
};

const probe = async (
  inputPath: string,
  options: ProbeVideoOptions,
  defaultTimeoutMs: number,
): Promise<VideoProbe> => {
  const context = createProbeContext(options, defaultTimeoutMs);

  if ((await identifyMediaBrand(inputPath)) !== 'video') {
    throw new InvalidVideoError();
  }

  const handle = await open(inputPath, 'r');

  try {
    if (await isTruncated(handle, (await handle.stat()).size)) {
      throw new InvalidVideoError();
    }
  } finally {
    await handle.close();
  }

  return toProbe(await inspect(context, inputPath));
};

/**
 * Verifies that a file is a video the server can convert, and describes it.
 * Each reason to refuse has its own error, whose message is meant for the
 * person who sent the file.
 */
export const probeVideo = (
  inputPath: string,
  options: ProbeVideoOptions = {},
): Promise<VideoProbe> => probe(inputPath, options, VIDEO_PROBE_TIMEOUT_MS);

/**
 * Builds the filter chain. ffmpeg rotates the pixels before it starts, so width
 * and height are already the displayed ones here.
 */
const videoFilters = (hdrTransfer: HdrTransfer | undefined): string => {
  const steps = [
    // First, so the frames it drops cost nothing further on.
    "fps='if(between(source_fps,0.001,30),source_fps,30)'",
    // Makes non-square pixels square by shrinking the longer side of them.
    "scale=w='max(2,iw*min(1,sar))':h='max(2,ih/max(1,sar))'",
    'setsar=1',
    "scale=w='min(iw,if(gte(iw,ih),1920,1080))'" +
      ":h='min(ih,if(gte(iw,ih),1080,1920))'" +
      ':force_original_aspect_ratio=decrease:force_divisible_by=2' +
      ':out_range=tv',
  ];

  if (hdrTransfer !== undefined) {
    steps.push(
      // Both transfer functions are defined for BT.2020 only, and a file that
      // leaves the rest unsaid would give zscale no path between colorspaces.
      `zscale=tin=${hdrTransfer}:pin=bt2020:min=bt2020nc:rin=tv` +
        ':t=linear:npl=100',
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
    );
  }

  // Side data attached to frames can carry metadata from the camera.
  steps.push('format=yuv420p', 'sidedata=mode=delete');

  return steps.join(',');
};

/**
 * Whether ffmpeg gave up because of the file. It has an exit code for too many
 * decoding errors, but version 5 can also find out only at the end of a track
 * that it never decoded anything, which is reported like any other failure.
 */
const isUndecodable = ({ exitCode, stderr }: RunResult): boolean =>
  exitCode === 69 ||
  (exitCode !== 0 &&
    stderr.includes('Cannot determine format of input stream'));

/**
 * Follows ffmpeg's `-progress` report, which repeats the same values while
 * nothing happens. Returns whether a chunk shows that something did.
 */
const createProgressDetector = (): ((chunk: string) => boolean) => {
  const latest = new Map<string, string>();
  let remainder = '';

  return (chunk) => {
    const lines = (remainder + chunk).split('\n');
    remainder = lines.pop() ?? '';
    let advanced = false;

    for (const line of lines) {
      const [, key, value] =
        /^(frame|total_size|out_time_us)=\s*(\d+)/u.exec(line) ?? [];

      if (key !== undefined && value !== undefined) {
        advanced ||= latest.get(key) !== value;
        latest.set(key, value);
      }
    }

    return advanced;
  };
};

const threadOptions = (): string[] => [
  '-threads',
  String(Math.min(availableParallelism(), MAX_THREADS)),
];

const isMissingOrEmpty = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).size === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
};

/** Never leaves a file behind that the caller could take for a result. */
const removingOutputOnFailure = async <Result>(
  outputPath: string,
  work: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await work();
  } catch (error) {
    await rm(outputPath, { force: true });
    throw error;
  }
};

/**
 * Converts a video to the one format every browser plays: MP4 with H.264 and
 * stereo AAC, at most 1080p and 30 frames per second. The total time is not
 * limited, because a slow host may need many times what a fast one does; only
 * a conversion that has stopped advancing is given up.
 */
export const convertVideo = async (
  inputPath: string,
  outputPath: string,
  options: ConvertVideoOptions = {},
): Promise<ConvertedVideo> => {
  const { hdrTransfer, audioTrack } = await probe(
    inputPath,
    options,
    BACKGROUND_PROBE_TIMEOUT_MS,
  );
  const threads = threadOptions();

  const encode = (soundTrack: number | undefined): Promise<RunResult> =>
    runInBackground(
      options.ffmpegPath ?? 'ffmpeg',
      [
        ...['-v', 'error', '-nostdin', '-y', '-nostats'],
        ...['-progress', 'pipe:1'],
        ...['-filter_threads', threads[1] ?? '1'],
        ...threads,
        ...inputGuards('file'),
        ...['-i', fileUrl(inputPath)],
        ...['-map', '0:V:0'],
        ...(soundTrack === undefined ? [] : ['-map', `0:a:${soundTrack}`]),
        ...['-map_metadata', '-1', '-map_chapters', '-1'],
        ...['-vf', videoFilters(hdrTransfer)],
        ...['-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryfast'],
        ...['-crf', '23', '-maxrate', '6M', '-bufsize', '12M'],
        ...threads,
        // Damaged sound can decode to values that are not numbers, over which
        // the encoder would abandon the video too. Integers have no such values.
        ...['-af', 'aformat=sample_fmts=s16'],
        ...['-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000'],
        // The probe has checked the declared duration; this holds a file that
        // understates it to the same limit.
        ...['-t', String(MAX_VIDEO_DURATION_MS / 1_000)],
        ...['-movflags', '+faststart', '-f', 'mp4', fileUrl(outputPath)],
      ],
      {
        signal: options.signal,
        timeoutMs: options.stallTimeoutMs ?? VIDEO_STALL_TIMEOUT_MS,
        timeoutError: () => new VideoConversionTimeoutError(),
        watchdog: createProgressDetector(),
      },
    );

  return removingOutputOnFailure(outputPath, async () => {
    let result = await encode(audioTrack);

    // The probe sees only the size the video starts with. ffmpeg drops frames
    // that outgrow the limit later on and still reports success, which would
    // store the video without them.
    if (result.stderr.includes('exceeds specified max pixel count')) {
      throw new VideoFrameTooLargeError();
    }

    // ffmpeg does not say whether it gave up over the picture or the sound, and
    // damaged sound is no reason to refuse a good picture.
    if (audioTrack !== undefined && isUndecodable(result)) {
      result = await encode(undefined);
    }

    if (isUndecodable(result)) {
      throw new InvalidVideoError({ cause: result.stderr });
    }

    if (result.exitCode !== 0) throw toolFailure('ffmpeg', result);

    const output = await inspect(
      createProbeContext(
        { ...options, timeoutMs: undefined },
        BACKGROUND_PROBE_TIMEOUT_MS,
      ),
      outputPath,
    );

    // Where the sound is intact but not one frame could be decoded, ffmpeg may
    // still report success and write the sound alone.
    if (!output.tracks.some(({ type }) => type === 'video')) {
      throw new InvalidVideoError({ cause: result.stderr });
    }

    const { width, height, durationMs } = toProbe(output);

    return { width, height, durationMs };
  });
};

/**
 * Writes one frame of a converted video as a PNG, from which `createThumbnail`
 * makes the preview. Recordings often open dark or blurred, so the frame is
 * taken one second in where the video lasts that long.
 */
export const extractVideoFrame = (
  videoPath: string,
  outputPath: string,
  options: ConvertVideoOptions = {},
): Promise<void> =>
  removingOutputOnFailure(outputPath, async () => {
    const threads = threadOptions();

    for (const seconds of ['1', '0']) {
      const result = await runInBackground(
        options.ffmpegPath ?? 'ffmpeg',
        [
          ...['-v', 'error', '-nostdin', '-y'],
          ...threads,
          ...inputGuards('file'),
          ...['-ss', seconds, '-i', fileUrl(videoPath)],
          ...['-map', '0:V:0', '-frames:v', '1', '-map_metadata', '-1'],
          ...['-c:v', 'png', '-f', 'image2', '-update', '1'],
          fileUrl(outputPath),
        ],
        {
          signal: options.signal,
          timeoutMs: options.stallTimeoutMs ?? VIDEO_STALL_TIMEOUT_MS,
          timeoutError: () => new VideoConversionTimeoutError(),
        },
      );

      if (result.exitCode !== 0) throw toolFailure('ffmpeg', result);
      if (!(await isMissingOrEmpty(outputPath))) return;
    }

    throw new InvalidVideoError();
  });
