// Packing on application-owned workers (zorzajs/pack createPackWorkers): buildPack's three parts (build.ts) over ports
// to pack workers (worker.ts, zorzajs/pack/worker), so a page packs without blocking its thread and encodes texture
// blocks on several workers. No SharedArrayBuffer, no Atomics, and no Worker made here: the application makes the
// workers and hands over their ports. protocol.ts has the messages.
//
// The calling thread routes and never copies pixels: the builder's bands arrive as transferred buffers, each goes on to
// one port, and each port's blocks come back as its own buffer that goes on to the builder. Nothing is encoded on the
// calling thread: a build whose builder fails, or that has no port left, is refused.

import { PackError } from '../asset/pack-format.ts';
import type { BuildOptions, PackInput, PackResult, TextureVariantInput } from './build.ts';
import { defaultBudget, GlbError } from './glb.ts';
import {
  BAND_OVERHEAD_BYTES, bandBlockBytes, bandCount, bandRows, DEFAULT_BAND_TEXELS, isJobShape, isOwnBytes, isRecord,
  MAX_BAND_TEXELS, MAX_TEXTURE_JOBS, PACK_PROTOCOL, TEXTURE_OVERHEAD_BYTES,
} from './protocol.ts';
import type { TextureBlockFormat } from '../asset/pack-format.ts';
import type { VolumeSidecarInput } from './volume-sidecar.ts';

type Message = (event: { readonly data: unknown }) => void;
type Fault = (event: unknown) => void;

/**
 * An application-owned, dedicated channel to a pack worker (zorzajs/pack/worker): a browser Worker or a MessagePort.
 * A worker that throws is noticed at its 'error' event, a port that closes at its 'close' event where the platform has
 * one (Node's MessagePort; a browser Worker has none, so one terminated mid-request is noticed after timeoutMs).
 * @experimental
 */
export interface PackWorkerPort {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: Message): void;
  addEventListener(type: 'error' | 'messageerror' | 'close', listener: Fault): void;
  removeEventListener(type: 'message', listener: Message): void;
  removeEventListener(type: 'error' | 'messageerror' | 'close', listener: Fault): void;
  start?(): void;
}

/** @experimental */
export interface PackWorkersOptions {
  /** Called once for each port that fails, with its index in the array passed to createPackWorkers and what happened. */
  readonly onWorkerError?: (index: number, error: Error) => void;
  /**
   * Milliseconds a port that holds a request may stay silent before it counts as failed. A builder is silent while it
   * reads every input and while it decodes each texture (it speaks once a texture), and a port while it encodes one
   * band. Default 120,000.
   */
  readonly timeoutMs?: number;
  /**
   * Texels of a band, the unit of encoding work a port takes at a time: whole block rows of a level, as many as fit in
   * this, at least one. Default 65,536 (an ASTC band takes about 1.5 s on one desktop core). The pack does not depend
   * on it.
   */
  readonly bandTexels?: number;
}

/**
 * The options of a build on pack workers: buildPack's (PackBuildOptions), but for `encode` and `codecs`, which are
 * functions and stay on the calling thread: pack workers encode the variants themselves and use the packer's own codecs.
 * @experimental
 */
export interface PackWorkersBuildOptions extends Omit<BuildOptions, 'encode' | 'codecs'> {
  /**
   * True moves the inputs' bytes to the builder instead of copying them: the whole ArrayBuffer under every input's
   * `bytes`, and those of its texture variants and volumes, is transferred, so the caller's buffers are detached (left
   * with no bytes) once build() returns. Default false: the bytes are copied and the caller's stay as they are.
   */
  readonly transferInputs?: boolean;
}

/** @experimental */
export interface PackWorkers {
  /**
   * The pack buildPack makes of `inputs`, byte for byte, with its warnings and stats, built on the ports. Builds run
   * one after another in the order they are asked for. A GlbError or PackError of the build arrives as itself.
   */
  build(inputs: readonly PackInput[], options?: PackWorkersBuildOptions): Promise<PackResult>;
  /**
   * Refuses the build running and those waiting, and tells every pack worker to stop serving its port: a pack worker
   * serves one pool, so a new pool needs new workers (as it does after a port fails). The ports and workers stay the
   * application's to close.
   */
  dispose(): void;
}

/**
 * Packs on application-owned pack workers, one port each. The first idle port of a build runs its first and last
 * parts; every port, that one too once it has cut the textures, encodes bands as they come.
 * @experimental
 */
export function createPackWorkers(ports: readonly PackWorkerPort[], options: PackWorkersOptions = {}): PackWorkers {
  const pool = new PackWorkerPool(ports, options);
  return { build: (inputs, buildOptions) => pool.build(inputs, buildOptions), dispose: () => pool.dispose() };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** A band of a build: its job's format and channels, its size, the bytes its blocks take, and its data while held here. */
interface Band {
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
  readonly channels: 'rgba' | 'rg';
  readonly bytes: number;
  pixels: Uint8Array<ArrayBuffer> | null;
  blocks: Uint8Array<ArrayBuffer> | null;
}

interface Build {
  inputs: PackInput[] | null;
  readonly options: BuildOptions;
  readonly transfer: ArrayBuffer[];
  /** The bytes the inputs' budgets allow, which the bands' pixels and blocks may not pass. */
  readonly limit: number;
  /**
   * The textures it may have: an image of a GLB is an entry of its JSON, two bytes at least, and an impostor adds two
   * atlases. A builder cannot keep a build going with texture messages past it.
   */
  readonly maxTextures: number;
  readonly resolve: (result: PackResult) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  builder: Channel | null;
  /** The id of its build request. */
  id: number;
  /** Jobs messages taken, one a texture. */
  textures: number;
  prepared: boolean;
  finishing: boolean;
  bands: Band[];
  /** Bands with their pixels here, in the order they came, from `next` on. */
  ready: number[];
  next: number;
  /** Bands a failed port held: only the builder can make their pixels again. */
  redo: number[];
  done: number;
  declared: number;
}

interface Request {
  readonly kind: 'build' | 'encode' | 'redo' | 'finish';
  readonly id: number;
  readonly build: Build;
  readonly band: number;
}

interface Channel {
  readonly index: number;
  readonly port: PackWorkerPort;
  readonly listeners: { message: Message; error: Fault; messageerror: Fault; close: Fault };
  failed: boolean;
  request: Request | null;
  deadline: number;
}

class PackWorkerPool {
  readonly #channels: Channel[];
  readonly #timeoutMs: number;
  readonly #bandTexels: number;
  readonly #report: ((index: number, error: Error) => void) | undefined;
  readonly #queue: Build[] = [];
  #active: Build | null = null;
  #disposed = false;
  #nextId = 1;
  #watchdog: ReturnType<typeof setInterval> | null = null;

  constructor(ports: readonly PackWorkerPort[], options: PackWorkersOptions) {
    if (!Array.isArray(ports) || ports.length === 0 || new Set(ports).size !== ports.length) {
      throw new PackError('createPackWorkers takes one or more ports, each once');
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS, bandTexels = options.bandTexels ?? DEFAULT_BAND_TEXELS;
    if (typeof timeoutMs !== 'number' || !(timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)) {
      throw new PackError(`PackWorkersOptions.timeoutMs ${String(timeoutMs)} is not a number of milliseconds from 1 to ${MAX_TIMEOUT_MS}`);
    }
    if (!Number.isSafeInteger(bandTexels) || bandTexels < 1 || bandTexels > MAX_BAND_TEXELS) {
      throw new PackError(`PackWorkersOptions.bandTexels ${String(bandTexels)} is not a whole number from 1 to ${MAX_BAND_TEXELS}`);
    }
    if (options.onWorkerError !== undefined && typeof options.onWorkerError !== 'function') {
      throw new PackError('PackWorkersOptions.onWorkerError is not a function');
    }
    this.#timeoutMs = timeoutMs;
    this.#bandTexels = bandTexels;
    this.#report = options.onWorkerError;
    this.#channels = ports.map((port, index): Channel => {
      const channel: Channel = {
        index, port, failed: false, request: null, deadline: 0,
        listeners: {
          message: (event) => this.#receive(channel, event.data),
          error: (event) => this.#fail(channel, new PackError(`pack worker ${index} raised an error: ${said(event)}`)),
          messageerror: () => this.#fail(channel, new PackError(`pack worker ${index} sent a message that cannot be read`)),
          close: () => this.#fail(channel, new PackError(`pack worker ${index} closed its port`)),
        },
      };
      return channel;
    });
    for (const channel of this.#channels) {
      const { port, listeners } = channel;
      try {
        port.addEventListener('message', listeners.message);
        port.addEventListener('error', listeners.error);
        port.addEventListener('messageerror', listeners.messageerror);
        port.addEventListener('close', listeners.close);
        port.start?.();
      } catch (e) {
        this.#fail(channel, new PackError(`pack worker ${channel.index} refused its listeners: ${said(e)}`));
      }
    }
  }

  build(inputs: readonly PackInput[], options: PackWorkersBuildOptions = {}): Promise<PackResult> {
    if (this.#disposed) return Promise.reject(new PackError('pack workers are disposed'));
    let resolve!: (result: PackResult) => void, reject!: (error: Error) => void;
    const done = new Promise<PackResult>((yes, no) => { resolve = yes; reject = no; });
    try {
      this.#queue.push(this.#prepare(inputs, options, resolve, reject));
    } catch (e) {
      return Promise.reject(e);
    }
    this.#pump();
    return done;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#refuseAll(new PackError('pack workers are disposed'));
    this.#disposed = true;
    this.#stopWatch();
    for (const channel of this.#channels) {
      if (channel.failed) continue;
      channel.failed = true;
      channel.request = null;
      channel.deadline = 0;
      this.#disconnect(channel);
    }
  }

  /** A build of `inputs`: their bytes copied, or moved, into what the build request carries; its memory bound. */
  #prepare(inputs: readonly PackInput[], options: PackWorkersBuildOptions, resolve: Build['resolve'], reject: Build['reject']): Build {
    if (!Array.isArray(inputs)) throw new PackError('PackWorkers.build takes an array of PackInput');
    if (!isRecord(options)) throw new PackError('PackWorkers.build takes its options as an object');
    const { transferInputs, ...rest } = options as PackWorkersBuildOptions & Pick<BuildOptions, 'encode' | 'codecs'>;
    if (rest.encode !== undefined || rest.codecs !== undefined) {
      throw new PackError('PackBuildOptions.encode and PackBuildOptions.codecs stay with buildPack: pack workers encode with their own encoders and use the packer\'s codecs');
    }
    const move = transferInputs === true, buffers = new Set<ArrayBuffer>();
    const take = (bytes: unknown, i: number): Uint8Array => {
      if (!(bytes instanceof Uint8Array)) throw new PackError(`PackWorkers.build: input ${i} has bytes that are not a Uint8Array`);
      if (move) {
        if (!(bytes.buffer instanceof ArrayBuffer)) throw new PackError(`PackWorkers.build: input ${i} has bytes that cannot be moved`);
        buffers.add(bytes.buffer);
        return bytes;
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      buffers.add(copy.buffer);
      return copy;
    };
    const given = isRecord(rest.budget) ? rest.budget.bytes : undefined;
    let limit = 0, maxTextures = 0;
    const sent = inputs.map((input, i): PackInput => {
      if (typeof input !== 'object' || input === null) throw new PackError(`PackWorkers.build: input ${i} is not a PackInput`);
      const { textureVariants, volumes } = input;
      if ((textureVariants !== undefined && !Array.isArray(textureVariants)) || (volumes !== undefined && !Array.isArray(volumes))) {
        throw new PackError(`PackWorkers.build: input ${i} has textureVariants or volumes that are not arrays`);
      }
      const copy: PackInput = { ...input, bytes: take(input.bytes, i) };
      let inputBytes = copy.bytes.byteLength;
      if (textureVariants !== undefined) {
        copy.textureVariants = textureVariants.map((v: TextureVariantInput) => {
          if (typeof v !== 'object' || v === null) throw new PackError(`PackWorkers.build: input ${i} has a texture variant that is not an object`);
          const bytes = take(v.bytes, i);
          inputBytes += bytes.byteLength;
          return { ...v, bytes };
        });
      }
      if (volumes !== undefined) {
        copy.volumes = volumes.map((v: VolumeSidecarInput) => {
          if (typeof v !== 'object' || v === null) throw new PackError(`PackWorkers.build: input ${i} has a volume that is not an object`);
          const bytes = take(v.bytes, i);
          inputBytes += bytes.byteLength;
          return { ...v, bytes };
        });
      }
      // What the builder may make of this input (BuildOptions.budget): the bands it sends cannot need more.
      limit += Number.isSafeInteger(given) && (given as number) >= 0 ? given as number : defaultBudget(inputBytes).bytes;
      maxTextures += Math.floor(copy.bytes.byteLength / 2) + 2;
      return copy;
    });
    // The request as it will be sent, made now: what structured clone refuses is refused here, and moved bytes leave
    // the caller's buffers before build() returns, though the build may wait for another.
    let request: { inputs: PackInput[]; options: BuildOptions };
    try {
      request = structuredClone({ inputs: sent, options: rest }, { transfer: [...buffers] });
    } catch (e) {
      throw new PackError(`PackWorkers.build: its inputs or options cannot be sent to a worker: ${said(e)}`);
    }
    const transfer = new Set<ArrayBuffer>();
    for (const input of request.inputs) {
      transfer.add(input.bytes.buffer as ArrayBuffer);
      for (const v of input.textureVariants ?? []) transfer.add(v.bytes.buffer as ArrayBuffer);
      for (const v of input.volumes ?? []) transfer.add(v.bytes.buffer as ArrayBuffer);
    }
    return {
      inputs: request.inputs, options: request.options, transfer: [...transfer], limit, maxTextures, resolve, reject, settled: false, builder: null,
      id: 0, textures: 0, prepared: false, finishing: false, bands: [], ready: [], next: 0, redo: [], done: 0, declared: 0,
    };
  }

  /** Starts the next build on the first idle port, and gives every idle port the work it can take. */
  #pump(): void {
    if (this.#disposed) return;
    let b = this.#active;
    while (b === null && this.#queue.length > 0) {
      const builder = this.#channels.find((c) => !c.failed && c.request === null);
      if (builder === undefined) {
        if (!this.#channels.some((c) => !c.failed)) this.#refuseAll(new PackError('no pack worker is left'));
        return;
      }
      b = this.#queue.shift()!;
      this.#active = b;
      this.#start(b, builder);
      if (this.#active !== b) b = null;
    }
    if (b === null) return;
    for (const channel of this.#channels) {
      if (this.#active !== b) return;
      if (channel.failed || channel.request !== null) continue;
      if (channel === b.builder && b.redo.length > 0) this.#send(channel, 'redo', b, b.redo.shift()!);
      else if (b.next < b.ready.length) this.#send(channel, 'encode', b, b.ready[b.next++]);
    }
    const builder = b.builder!;
    if (this.#active === b && b.prepared && !b.finishing && b.done === b.bands.length && builder.request === null && !builder.failed) {
      b.finishing = true;
      this.#send(builder, 'finish', b, -1);
    }
  }

  #start(b: Build, builder: Channel): void {
    const id = this.#nextId++;
    b.builder = builder;
    b.id = id;
    builder.request = { kind: 'build', id, build: b, band: -1 };
    this.#arm(builder);
    const inputs = b.inputs;
    b.inputs = null;
    try {
      builder.port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'build', id, inputs, options: b.options, bandTexels: this.#bandTexels }, b.transfer);
    } catch (e) {
      // The request was cloned once already (#prepare): a port that refuses it has failed.
      this.#fail(builder, new PackError(`pack worker ${builder.index} refused a message: ${said(e)}`));
    }
  }

  #send(channel: Channel, kind: 'encode' | 'redo' | 'finish', b: Build, band: number): void {
    const id = this.#nextId++;
    let message: unknown, transfer: ArrayBuffer[];
    if (kind === 'encode') {
      const x = b.bands[band], rgba = x.pixels!;
      x.pixels = null;
      message = { zorzaPack: PACK_PROTOCOL, type: 'encode', id, format: x.format, width: x.width, height: x.height, channels: x.channels, rgba };
      transfer = [rgba.buffer];
    } else if (kind === 'redo') {
      message = { zorzaPack: PACK_PROTOCOL, type: 'redo', id, build: b.id, band };
      transfer = [];
    } else {
      const blocks = b.bands.map((x) => x.blocks!);
      for (const x of b.bands) x.blocks = null;
      message = { zorzaPack: PACK_PROTOCOL, type: 'finish', id, build: b.id, blocks };
      transfer = blocks.map((x) => x.buffer);
    }
    channel.request = { kind, id, build: b, band };
    this.#arm(channel);
    try {
      channel.port.postMessage(message, transfer);
    } catch (e) {
      this.#fail(channel, new PackError(`pack worker ${channel.index} refused a message: ${said(e)}`));
    }
  }

  #receive(channel: Channel, data: unknown): void {
    if (this.#disposed || channel.failed) return;
    const request = channel.request;
    if (request === null || !isRecord(data) || data.zorzaPack !== PACK_PROTOCOL || data.id !== request.id || !this.#take(channel, request, data)) {
      this.#fail(channel, new PackError(`pack worker ${channel.index} sent a malformed reply`));
      return;
    }
    this.#pump();
  }

  /** Takes a reply to `request`; false for one that does not answer it as the protocol says. */
  #take(channel: Channel, request: Request, data: Record<string, unknown>): boolean {
    const b = request.build, live = this.#active === b && !b.settled;
    switch (data.type) {
      case 'error': {
        const { kind, message } = data;
        if ((kind !== 'glb' && kind !== 'pack' && kind !== 'other') || typeof message !== 'string') return false;
        // A refusal of the input arrives as itself; anything else, and any error encoding a band, fails the port.
        if (kind === 'other' || request.kind === 'encode') {
          this.#fail(channel, new PackError(`pack worker ${channel.index} failed: ${message}`));
          return true;
        }
        this.#idle(channel);
        if (live) this.#settle(b, rebuilt(kind, message), null);
        return true;
      }
      case 'jobs':
        if (request.kind !== 'build' || (live && !this.#takeJobs(channel, b, data))) return false;
        if (channel.failed) return true;
        // Each texture's message shows the builder is working: its silence counts from here.
        this.#arm(channel);
        return true;
      case 'prepared':
        if (request.kind !== 'build' || (live && data.textures !== b.textures)) return false;
        this.#idle(channel);
        if (live) b.prepared = true;
        return true;
      case 'blocks': {
        if (request.kind !== 'encode' && request.kind !== 'redo') return false;
        const band = live ? b.bands[request.band] : undefined;
        // Its length is the job's, never the reply's.
        if (band === undefined ? !(data.blocks instanceof Uint8Array) : !isOwnBytes(data.blocks, band.bytes)) return false;
        this.#idle(channel);
        if (band !== undefined && band.blocks === null) {
          band.blocks = data.blocks as Uint8Array<ArrayBuffer>;
          b.done++;
        }
        return true;
      }
      case 'result': {
        const { bytes, toc, stats, warnings } = data;
        if (request.kind !== 'finish' || !(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) || !isRecord(toc) ||
            !isRecord(stats) || !Array.isArray(warnings) || !warnings.every((w) => typeof w === 'string')) return false;
        this.#idle(channel);
        if (live) this.#settle(b, null, { bytes, toc, stats, warnings } as unknown as PackResult);
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * Takes texture `b.textures`'s jobs: each a level the packer encodes, cut into the bands this side computes, each
   * band its own buffer of exactly its texels. False for any other shape; jobs past the build's memory bound fail the
   * builder before anything is kept of them.
   */
  #takeJobs(channel: Channel, b: Build, data: Record<string, unknown>): boolean {
    const { texture, jobs } = data;
    if (texture !== b.textures || b.textures >= b.maxTextures || !Array.isArray(jobs) || jobs.length > MAX_TEXTURE_JOBS) return false;
    const seen = new Set<ArrayBuffer>();
    let cost = TEXTURE_OVERHEAD_BYTES;
    for (const job of jobs) {
      if (!isRecord(job)) return false;
      const { format, width, height, channels, bands } = job;
      if (!isJobShape(format, width, height, channels) || !Array.isArray(bands)) return false;
      const w = width as number, h = height as number, rows = bandRows(format, w, this.#bandTexels), n = bandCount(h, rows);
      if (bands.length !== n) return false;
      for (let i = 0; i < n; i++) {
        const tall = Math.min(rows, h - i * rows), band: unknown = bands[i];
        if (!isOwnBytes(band, w * tall * 4) || seen.has(band.buffer)) return false;
        seen.add(band.buffer);
        cost += band.byteLength + bandBlockBytes(format, w, tall) + BAND_OVERHEAD_BYTES;
      }
    }
    if (b.declared + cost > b.limit) {
      this.#fail(channel, new PackError(`pack worker ${channel.index} sent bands of ${b.declared + cost} bytes, past the ${b.limit} the inputs' budgets allow`));
      return true;
    }
    b.declared += cost;
    b.textures++;
    for (const job of jobs as Record<string, unknown>[]) {
      const format = job.format as TextureBlockFormat, w = job.width as number, h = job.height as number;
      const channels = job.channels as 'rgba' | 'rg', bands = job.bands as Uint8Array<ArrayBuffer>[], rows = bandRows(format, w, this.#bandTexels);
      for (let i = 0; i < bands.length; i++) {
        const tall = Math.min(rows, h - i * rows);
        b.ready.push(b.bands.length);
        b.bands.push({ format, width: w, height: tall, channels, bytes: bandBlockBytes(format, w, tall), pixels: bands[i], blocks: null });
      }
    }
    return true;
  }

  #fail(channel: Channel, error: PackError): void {
    if (this.#disposed || channel.failed) return;
    channel.failed = true;
    channel.deadline = 0;
    const request = channel.request;
    channel.request = null;
    this.#disconnect(channel);
    const report = this.#report;
    if (report !== undefined) queueMicrotask(() => report(channel.index, error));
    const b = this.#active;
    if (b !== null && !b.settled) {
      // The builder holds the build between its parts: without it the build cannot end.
      if (b.builder === channel) this.#settle(b, new PackError(`pack workers lost the worker that held the build: ${error.message}`), null);
      else if (request !== null && request.build === b && request.kind === 'encode') b.redo.push(request.band);
    }
    if (!this.#channels.some((c) => !c.failed)) this.#refuseAll(new PackError('no pack worker is left'));
    this.#pump();
  }

  #settle(b: Build, error: Error | null, result: PackResult | null): void {
    if (b.settled) return;
    b.settled = true;
    if (this.#active === b) this.#active = null;
    else {
      const at = this.#queue.indexOf(b);
      if (at >= 0) this.#queue.splice(at, 1);
    }
    b.inputs = null;
    b.bands = [];
    b.ready = [];
    b.redo = [];
    if (error !== null) b.reject(error);
    else b.resolve(result!);
  }

  #refuseAll(error: PackError): void {
    if (this.#active !== null) this.#settle(this.#active, error, null);
    while (this.#queue.length > 0) this.#settle(this.#queue[0], error, null);
  }

  #idle(channel: Channel): void {
    channel.request = null;
    channel.deadline = 0;
  }

  #arm(channel: Channel): void {
    channel.deadline = performance.now() + this.#timeoutMs;
    if (this.#watchdog !== null) return;
    this.#watchdog = setInterval(() => this.#check(), Math.min(1_000, this.#timeoutMs));
    // Housekeeping: it must not keep an otherwise finished Node program alive.
    (this.#watchdog as unknown as { unref?: () => void }).unref?.();
  }

  #check(): void {
    const now = performance.now();
    for (const channel of this.#channels) {
      if (channel.deadline !== 0 && now >= channel.deadline) {
        this.#fail(channel, new PackError(`pack worker ${channel.index} did not answer within ${this.#timeoutMs} ms`));
      }
    }
    if (!this.#channels.some((c) => c.deadline !== 0)) this.#stopWatch();
  }

  #stopWatch(): void {
    if (this.#watchdog === null) return;
    clearInterval(this.#watchdog);
    this.#watchdog = null;
  }

  #disconnect(channel: Channel): void {
    const { port, listeners } = channel;
    try {
      port.removeEventListener('message', listeners.message);
      port.removeEventListener('error', listeners.error);
      port.removeEventListener('messageerror', listeners.messageerror);
      port.removeEventListener('close', listeners.close);
    } catch { /* A closed port may refuse. */ }
    try { port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'close' }, []); } catch { /* The port may be gone. */ }
  }
}

/** A refusal the worker sent, as the class it was there, with the worker's message as it wrote it. */
function rebuilt(kind: 'glb' | 'pack', message: string): PackError {
  const error = kind === 'glb' ? new GlbError(message) : new PackError(message);
  // A production build's constructor adds a link to a coded message; the worker's message has its own already.
  error.message = message;
  return error;
}

/** What an error, an error event or a thrown value says, as far as it can be read. */
function said(value: unknown): string {
  try {
    if (value instanceof Error) return value.message;
    if (isRecord(value)) {
      if (typeof value.message === 'string' && value.message !== '') return value.message;
      if (value.error instanceof Error) return value.error.message;
    }
    return String(value);
  } catch {
    return '';
  }
}
