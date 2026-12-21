// Frame capture and replay (docs/reference/api/devtools.md#frame-capture-and-replay): a bounded sequence of frames with
// their time, camera, scene revision and state hash, the input recording that drove them, and pictures of chosen
// frames. A replay draws the same sequence from a known reset and compares those pictures. Anything that could make
// the two runs differ for a reason other than the code under test is refused, so that it never counts as a pass.
import { fail } from '../core/assert.ts';

/** The `format` field of a capture file. */
export const REPLAY_FORMAT = 'zorzajs.replay';
/** The `version` field this build writes and reads. */
export const REPLAY_VERSION = 1;

const UNREPRODUCIBLE = ['video', 'callback', 'clock', 'random', 'network', 'device', 'other'] as const;
/** Why a frame cannot be drawn again. */
export type UnreproducibleKind = typeof UNREPRODUCIBLE[number];

/** What a capture was taken of. A replay of another scene, scene content, backend or size is refused. */
export interface ReplayMeta {
  readonly scene: string;
  /** A hash or version of the scene's content, the caller's own. */
  readonly sceneHash: string;
  readonly backend: 'webgpu' | 'webgl2';
  readonly width: number;
  readonly height: number;
  /** The application's build or commit. It may differ: comparing builds is what a replay is for. */
  readonly build?: string | null;
  readonly adapter?: string | null;
  readonly browser?: string | null;
}

/** One recorded frame. */
export interface ReplayFrame {
  /** Time handed to the frame, in milliseconds. */
  readonly now: number;
  /** The scene's revision, the caller's own count of edits and loads. */
  readonly revision: number;
  /** The camera as the caller wrote it: a matrix, or a pose. */
  readonly camera: readonly number[];
  /** A hash of the state the input drives, such as `input.stateHash()`; `null` when there is none. */
  readonly state: number | null;
  /** A camera cut, which resets temporal history. */
  readonly cut: boolean;
}

/** An 8-bit RGBA picture. */
export interface ReplayImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** A picture of one recorded frame. */
export interface ReplayCheckpoint {
  /** Index in `frames`. */
  readonly frame: number;
  readonly width: number;
  readonly height: number;
  /** Hash of the RGBA bytes. */
  readonly hash: string;
  /** The bytes in base64, when the capture kept them for an image difference. */
  readonly pixels: string | null;
}

/** A capture file. */
export interface ReplayFile {
  readonly format: typeof REPLAY_FORMAT;
  readonly version: typeof REPLAY_VERSION;
  readonly meta: ReplayMeta;
  /** Frames at the start that only build temporal history; no checkpoint is among them. */
  readonly warmupFrames: number;
  readonly frames: readonly ReplayFrame[];
  readonly checkpoints: readonly ReplayCheckpoint[];
  /** The input recording in base64 (`recordingBytes` of zorzajs/input), or `null`. */
  readonly input: string | null;
  readonly unreproducible: readonly { readonly kind: UnreproducibleKind; readonly name: string }[];
  /** What did not fit; empty for a whole capture. */
  readonly truncated: readonly string[];
  /** Hash of everything above, so that an edited file is refused. */
  readonly digest: string;
}

/** Options of `createCapture`. */
export interface CaptureOptions {
  readonly meta: ReplayMeta;
  /** @default 30 */
  readonly warmupFrames?: number;
  /** Frames kept; further ones mark the capture truncated. @default 600 */
  readonly maxFrames?: number;
  /** Numbers of one camera. @default 16 */
  readonly maxCameraValues?: number;
  /** @default 8 */
  readonly maxCheckpoints?: number;
}

/** A capture being recorded. */
export interface Capture {
  readonly length: number;
  /** Adds a frame. Call it with the values the frame was drawn from. Allocates nothing. */
  frame(now: number, camera: ArrayLike<number>, revision?: number, state?: number | null, cut?: boolean): void;
  /** Takes a picture of the frame added last, read from the canvas in the same task as its draw. */
  checkpoint(image: ReplayImage, options?: { readonly keepPixels?: boolean }): void;
  /** Keeps the input recording; `full` is the recorder's flag for input that did not fit. */
  input(bytes: Uint8Array, full?: boolean): void;
  /** Says that something the frames depend on is not in this capture. Every replay of it is then refused. */
  unreproducible(kind: UnreproducibleKind, name: string): void;
  /** `callback`, which marks the capture unreproducible when it runs, as its effect is not recorded. */
  guard<A extends unknown[], R>(name: string, callback: (...args: A) => R): (...args: A) => R;
  /** The capture file as JSON. */
  finish(): string;
}

/** What drives a replay. */
export interface ReplayHost {
  readonly meta: ReplayMeta;
  /** Puts the scene and its temporal history back to the state the capture started from. */
  reset(input: Uint8Array | null): void | Promise<void>;
  /** Draws one recorded frame and returns the revision and state hash it was drawn at. */
  frame(recorded: ReplayFrame, index: number): { readonly revision: number; readonly state?: number | null }
    | Promise<{ readonly revision: number; readonly state?: number | null }>;
  /** The picture of the frame just drawn. */
  image(): ReplayImage | Promise<ReplayImage>;
}

/** One compared picture. */
export interface CheckpointResult {
  readonly frame: number;
  readonly match: boolean;
  readonly recordedHash: string;
  readonly replayedHash: string;
}

/** What a replay came to. Only `'match'` is a pass. */
export interface ReplayResult {
  readonly status: 'match' | 'different' | 'refused';
  /** Why it was refused, or which frames differ. */
  readonly reasons: readonly string[];
  /** Differences of build, adapter and browser, which do not refuse a replay. */
  readonly notes: readonly string[];
  /** Empty for a refused replay: nothing it drew is a comparison. */
  readonly checkpoints: readonly CheckpointResult[];
}

/** FNV-1a over bytes, in two lanes of 32 bits: an equality check of pictures and files, not a defence. */
function hashBytes(bytes: ArrayLike<number>): string {
  let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = Math.imul(b ^ bytes[i] ^ (i & 0xff), 0x01000193);
  }
  return [a, b].map(lane => (lane >>> 0).toString(16).padStart(8, '0')).join('');
}

function base64(bytes: ArrayLike<number> & { subarray(a: number, b: number): ArrayLike<number> }): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as number[]);
  return btoa(text);
}

const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), c => c.charCodeAt(0));

const digestOf = (body: Omit<ReplayFile, 'digest'>): string => hashBytes(new TextEncoder().encode(JSON.stringify(body)));

function checkImage(image: ReplayImage, what: string): void {
  const { width, height, data } = image;
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) || data?.length !== width * height * 4) {
    fail(`${what}: a picture is width × height × 4 bytes`);
  }
}

function whole(value: number, least: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < least) fail(`createCapture: ${what} must be a whole number from ${least}`);
  return value;
}

/** Starts an empty capture. Its frame storage is allocated here. */
export function createCapture(options: CaptureOptions): Capture {
  const meta = options.meta;
  checkMeta(meta, 'createCapture: meta');
  const warmupFrames = whole(options.warmupFrames ?? 30, 0, 'warmupFrames');
  const maxFrames = whole(options.maxFrames ?? 600, 1, 'maxFrames');
  const width = whole(options.maxCameraValues ?? 16, 1, 'maxCameraValues');
  const maxCheckpoints = whole(options.maxCheckpoints ?? 8, 1, 'maxCheckpoints');
  const now = new Float64Array(maxFrames), revision = new Float64Array(maxFrames), state = new Float64Array(maxFrames);
  const cameras = new Float64Array(maxFrames * width), lengths = new Uint32Array(maxFrames), cuts = new Uint8Array(maxFrames);
  const checkpoints: ReplayCheckpoint[] = [];
  const unreproducible: { kind: UnreproducibleKind; name: string }[] = [];
  const truncated = new Set<string>();
  let length = 0, input: string | null = null, refused = false;

  const mark = (kind: UnreproducibleKind, name: string): void => {
    if (!UNREPRODUCIBLE.includes(kind)) fail(`capture.unreproducible: unknown kind '${kind}'`);
    if (!unreproducible.some(u => u.kind === kind && u.name === name)) unreproducible.push({ kind, name });
  };

  return {
    get length() { return length; },
    frame(time, camera, rev = 0, hash = null, cut = false) {
      if (length === maxFrames) { refused = true; truncated.add(`more than maxFrames (${maxFrames}) frames`); return; }
      if (camera.length > width) fail(`capture.frame: a camera of ${camera.length} numbers, maxCameraValues is ${width}`);
      let finite = Number.isFinite(time) && Number.isFinite(rev) && (hash === null || Number.isFinite(hash));
      for (let i = 0; i < camera.length; i++) {
        finite &&= Number.isFinite(camera[i]);
        cameras[length * width + i] = camera[i];
      }
      if (!finite) fail(`capture.frame: frame ${length} has a value that is not a finite number`);
      now[length] = time;
      revision[length] = rev;
      state[length] = hash === null ? NaN : hash;
      cuts[length] = cut ? 1 : 0;
      lengths[length] = camera.length;
      length++;
    },
    checkpoint(image, { keepPixels = false } = {}) {
      checkImage(image, 'capture.checkpoint');
      // The frame it would belong to was not kept.
      if (refused) return;
      const frame = length - 1;
      if (frame < warmupFrames) fail(`capture.checkpoint: frame ${frame} is part of the warm-up of ${warmupFrames} frames`);
      if (checkpoints.at(-1)?.frame === frame) fail(`capture.checkpoint: frame ${frame} already has one`);
      if (checkpoints.length === maxCheckpoints) { truncated.add(`more than maxCheckpoints (${maxCheckpoints}) pictures`); return; }
      const bytes = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
      checkpoints.push({
        frame, width: image.width, height: image.height, hash: hashBytes(bytes), pixels: keepPixels ? base64(bytes) : null,
      });
    },
    input(bytes, full = false) {
      input = base64(bytes);
      if (full) truncated.add('the input recorder ran out of space');
    },
    unreproducible: mark,
    guard(name, callback) {
      return (...args) => {
        mark('callback', name);
        return callback(...args);
      };
    },
    finish() {
      const frames = Array.from({ length }, (_, i): ReplayFrame => ({
        now: now[i], revision: revision[i], camera: Array.from(cameras.subarray(i * width, i * width + lengths[i])),
        state: Number.isNaN(state[i]) ? null : state[i], cut: cuts[i] === 1,
      }));
      const body: Omit<ReplayFile, 'digest'> = {
        format: REPLAY_FORMAT, version: REPLAY_VERSION, meta, warmupFrames, frames, checkpoints, input, unreproducible,
        truncated: [...truncated],
      };
      // Through JSON once, so that the digest is over exactly what a reader parses.
      const plain = JSON.parse(JSON.stringify(body)) as typeof body;
      return JSON.stringify({ ...plain, digest: digestOf(plain) });
    },
  };
}

function bad(path: string, expected: string): never {
  return fail(`readReplay: ${path} must be ${expected}`);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) bad(path, 'an object');
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string): unknown[] {
  return Array.isArray(value) ? value : bad(path, 'an array');
}

const isWhole = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;

function checkMeta(value: unknown, path: string): void {
  const meta = object(value, path);
  for (const key of ['scene', 'sceneHash'] as const) {
    if (typeof meta[key] !== 'string' || meta[key] === '') fail(`${path}.${key} must be a string that is not empty`);
  }
  if (meta.backend !== 'webgpu' && meta.backend !== 'webgl2') fail(`${path}.backend must be 'webgpu' or 'webgl2'`);
  for (const key of ['width', 'height'] as const) {
    if (!isWhole(meta[key]) || meta[key] === 0) fail(`${path}.${key} must be a whole number from 1`);
  }
}

/**
 * Reads and checks a capture file, from its text or from the parsed value.
 * @throws {EngineError} naming the field, for another format or version, a wrong type, or a file whose content no
 * longer matches its digest.
 */
export function readReplay(json: unknown): ReplayFile {
  let value = json;
  if (typeof json === 'string') {
    try { value = JSON.parse(json); } catch { fail('readReplay: the capture is not JSON'); }
  }
  const file = object(value, 'capture');
  if (file.format !== REPLAY_FORMAT) bad('capture.format', `'${REPLAY_FORMAT}'`);
  if (file.version !== REPLAY_VERSION) fail(`readReplay: capture.version ${String(file.version)} is not version ${REPLAY_VERSION}`);
  checkMeta(file.meta, 'readReplay: capture.meta');
  if (!isWhole(file.warmupFrames)) bad('capture.warmupFrames', 'a whole number from 0');
  const frames = list(file.frames, 'capture.frames');
  frames.forEach((item, i) => {
    const f = object(item, `capture.frames[${i}]`);
    if (!Number.isFinite(f.now) || !Number.isFinite(f.revision) || (f.state !== null && !Number.isFinite(f.state))
      || typeof f.cut !== 'boolean' || !list(f.camera, `capture.frames[${i}].camera`).every(Number.isFinite)) {
      bad(`capture.frames[${i}]`, 'a frame with finite now, revision, camera and state, and a boolean cut');
    }
  });
  let previous = -1;
  list(file.checkpoints, 'capture.checkpoints').forEach((item, i) => {
    const c = object(item, `capture.checkpoints[${i}]`);
    if (!isWhole(c.frame) || (c.frame as number) <= previous || (c.frame as number) < (file.warmupFrames as number)
      || (c.frame as number) >= frames.length) bad(`capture.checkpoints[${i}].frame`, 'a frame after the warm-up, in order');
    if (!isWhole(c.width) || !isWhole(c.height) || typeof c.hash !== 'string' || (c.pixels !== null && typeof c.pixels !== 'string')) {
      bad(`capture.checkpoints[${i}]`, 'a checkpoint');
    }
    previous = c.frame as number;
  });
  if (file.input !== null && typeof file.input !== 'string') bad('capture.input', 'a string or null');
  list(file.unreproducible, 'capture.unreproducible');
  list(file.truncated, 'capture.truncated');
  const { digest, ...body } = file as unknown as ReplayFile;
  if (digestOf(body) !== digest) fail('readReplay: the capture was changed after it was written (its digest differs)');
  return file as unknown as ReplayFile;
}

/** Reads a canvas as a picture. Call it in the same task as the draw, before the browser takes the canvas away. */
export function readCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): ReplayImage {
  const { width, height } = canvas;
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
    ?? fail('readCanvas: no 2d context');
  context.drawImage(canvas, 0, 0);
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}

/**
 * Draws a capture again and compares its checkpoints.
 * @param capture Text or value of a capture file; a bad one is refused, not thrown.
 * @param compare Decides whether two pictures match, for an image difference with a tolerance. It gets `null` for a
 * checkpoint recorded without pixels. Without it, the hashes must be equal.
 */
export async function replayCapture(capture: unknown, host: ReplayHost, compare?: (
  recorded: ReplayImage | null, replayed: ReplayImage, checkpoint: ReplayCheckpoint,
) => boolean): Promise<ReplayResult> {
  const notes: string[] = [];
  const refuse = (...reasons: string[]): ReplayResult => ({ status: 'refused', reasons, notes, checkpoints: [] });
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  let file: ReplayFile;
  try { file = readReplay(capture); } catch (error) { return refuse(message(error)); }

  const reasons = [
    ...file.unreproducible.map(u => `unreproducible ${u.kind}: ${u.name}`),
    ...file.truncated.map(t => `the capture is incomplete: ${t}`),
  ];
  for (const key of ['scene', 'sceneHash', 'backend', 'width', 'height'] as const) {
    if (file.meta[key] !== host.meta[key]) reasons.push(`${key} differs: captured ${file.meta[key]}, replaying ${host.meta[key]}`);
  }
  if (file.checkpoints.length === 0) reasons.push('the capture has no checkpoint, so there is nothing to compare');
  if (reasons.length > 0) return refuse(...reasons);
  for (const key of ['build', 'adapter', 'browser'] as const) {
    if ((file.meta[key] ?? null) !== (host.meta[key] ?? null)) notes.push(`${key} differs: ${file.meta[key] ?? 'unknown'} and ${host.meta[key] ?? 'unknown'}`);
  }

  const results: CheckpointResult[] = [];
  try {
    await host.reset(file.input === null ? null : fromBase64(file.input));
    let next = 0;
    // The frames after the last checkpoint change no comparison.
    for (let i = 0; next < file.checkpoints.length; i++) {
      const recorded = file.frames[i];
      const drawn = await host.frame(recorded, i);
      if (drawn.revision !== recorded.revision) return refuse(`frame ${i}: scene revision ${drawn.revision}, captured ${recorded.revision}`);
      if (recorded.state !== null && drawn.state !== recorded.state) {
        return refuse(`frame ${i}: state hash ${drawn.state ?? 'not reported'}, captured ${recorded.state}: the replay ran on other input`);
      }
      const checkpoint = file.checkpoints[next];
      if (checkpoint.frame !== i) continue;
      next++;
      const image = await host.image();
      checkImage(image, `frame ${i}`);
      if (image.width !== checkpoint.width || image.height !== checkpoint.height) {
        return refuse(`frame ${i}: the picture is ${image.width}x${image.height}, captured ${checkpoint.width}x${checkpoint.height}`);
      }
      const replayedHash = hashBytes(image.data);
      const match = compare
        ? compare(checkpoint.pixels === null ? null : { width: checkpoint.width, height: checkpoint.height, data: fromBase64(checkpoint.pixels) },
          image, checkpoint) === true
        : replayedHash === checkpoint.hash;
      results.push({ frame: i, match, recordedHash: checkpoint.hash, replayedHash });
    }
  } catch (error) {
    return refuse(message(error));
  }
  const differing = results.filter(r => !r.match);
  return {
    status: differing.length > 0 ? 'different' : 'match',
    reasons: differing.map(r => `frame ${r.frame} differs`), notes, checkpoints: results,
  };
}
