// Packing on application-owned workers (zorzajs/pack createPackWorkers): buildPack's three parts (build.ts) over ports
// to pack workers (worker.ts, zorzajs/pack/worker), so a page packs without blocking its thread and encodes texture
// blocks on several workers. No SharedArrayBuffer, no Atomics, and no Worker made here: the application makes the
// workers and hands over their ports. protocol.ts has the messages.
//
// The calling thread routes and never copies pixels: the builder's batches of bands arrive as transferred buffers, each
// goes on to one port, and each port's blocks come back as their own buffer that goes on to the builder. Nothing is encoded on the
// calling thread: a build whose builder fails, or that has no port left, is refused.

import { PackError } from '../asset/pack-format.ts';
import { checkBuildOptions, checkInputs } from './build-arguments.ts';
import type { BuildOptions, PackInput, PackResult } from './build.ts';
import { defaultBudget, GlbError } from './glb.ts';
import {
  BATCH_OVERHEAD_BYTES, batchSize, DEFAULT_BAND_TEXELS, isRecord, MAX_BAND_TEXELS, MIN_BATCH_TEXELS, PACK_PROTOCOL, viewOf, wholeView,
} from './protocol.ts';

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
  /**
   * Called once for each port that fails, with its index in the array passed to createPackWorkers and what happened. An
   * error it throws goes to the console. The pool lets the failed port go but does not close it: terminate that worker
   * (or close the port) here, since messages a failed worker keeps posting stay queued outside the JS heap until then.
   */
  readonly onWorkerError?: (index: number, error: Error) => void;
  /**
   * Milliseconds a port that holds a request may stay silent before it counts as failed. A builder is silent while it
   * reads every input, while it decodes and cuts textures (it speaks once a texture fills a batch) and while it writes
   * and deflates the pack, a port while it encodes one batch. Only work re-arms a builder: each of its batch messages
   * brings 4,096 texels or more and counts 20,960 bytes or more against the inputs' budgets, so until it has cut its
   * textures it holds a build for at most 1 + (the budgets / 20,960) silences. A port still encoding a batch of an
   * ended build takes nothing else until it answers, so it can hold up the next build by up to this. Default 120,000.
   */
  readonly timeoutMs?: number;
  /**
   * Texels of a band: whole block rows of a level, as many as fit in this, at least one. A batch, the unit of encoding
   * work a port takes at a time, is a band of at least 4,096 texels, or smaller bands (a level's last, a small level
   * whole) put together to 4,096 texels or more; the builder encodes the smaller bands left at the end itself. Default
   * 65,536 (an ASTC band takes about 1.5 s on one desktop core). The pack does not depend on it.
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
 * parts; every port, that one too once it has cut the textures, encodes batches of bands as they come.
 * @experimental
 */
export function createPackWorkers(ports: readonly PackWorkerPort[], options: PackWorkersOptions = {}): PackWorkers {
  const pool = new PackWorkerPool(ports, options);
  return { build: (inputs, buildOptions) => pool.build(inputs, buildOptions), dispose: () => pool.dispose() };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * A batch of a build: the bytes its blocks take, and its shapes, texels and blocks while held here, each with the
 * ArrayBuffer under it as the built-in accessors read it (protocol.ts viewOf): what a message moves.
 */
interface Batch {
  readonly bytes: number;
  shapes: Uint32Array | null;
  pixels: Uint8Array | null;
  readonly moved: readonly ArrayBuffer[];
  blocks: Uint8Array | null;
  blocksBuffer: ArrayBuffer | null;
}

interface Build {
  inputs: PackInput[] | null;
  readonly options: BuildOptions;
  readonly transfer: ArrayBuffer[];
  /** The bytes the inputs' budgets allow, which its batches (their texels, shapes and blocks) may not pass. */
  readonly limit: number;
  readonly resolve: (result: PackResult) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  builder: Channel | null;
  /** The id of its build request. */
  id: number;
  prepared: boolean;
  finishing: boolean;
  batches: Batch[];
  /** Batches with their texels here, in the order they came, from `next` on. */
  ready: number[];
  next: number;
  /** Batches a failed port held: only the builder can make their texels again. */
  redo: number[];
  done: number;
  declared: number;
}

interface Request {
  readonly kind: 'build' | 'encode' | 'redo' | 'finish';
  readonly id: number;
  readonly build: Build;
  readonly batch: number;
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
  /** Whether #pump runs, and whether a call came while it ran: a call from inside it (a port that fails as it is sent a request) waits for its loop. */
  #pumping = false;
  #pumpAgain = false;
  #nextId = 1;
  #watchdog: ReturnType<typeof setInterval> | null = null;

  constructor(ports: readonly PackWorkerPort[], options: PackWorkersOptions) {
    if (!Array.isArray(ports) || ports.length === 0 || new Set(ports).size !== ports.length) {
      throw new PackError('createPackWorkers takes one or more ports, each once');
    }
    if (typeof options !== 'object' || options === null) throw new PackError('createPackWorkers takes its options as an object');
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
    // Each input, and each entry of its lists, read once: what is checked is what is sent.
    const own = Array.isArray(inputs) ? Array.from(inputs, ownInput) : inputs;
    checkInputs(own);
    const list = own as PackInput[];
    // buildPack's options, checked as it checks them: an option it refuses never reaches a worker.
    const rest = checkBuildOptions(options), transferInputs = isRecord(options) ? options.transferInputs : undefined;
    if (rest.encode !== undefined || rest.codecs !== undefined) {
      throw new PackError('PackBuildOptions.encode and PackBuildOptions.codecs stay with buildPack: pack workers encode with their own encoders and use the packer\'s codecs');
    }
    const move = transferInputs === true, buffers = new Set<ArrayBuffer>();
    const take = (bytes: Uint8Array, i: number): Uint8Array => {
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
    let limit = 0;
    const sent = list.map((input, i): PackInput => {
      const copy: PackInput = { ...input, bytes: take(input.bytes, i) };
      let inputBytes = copy.bytes.byteLength;
      const taken = <T extends { bytes: Uint8Array }>(v: T): T => {
        const bytes = take(v.bytes, i);
        inputBytes += bytes.byteLength;
        return { ...v, bytes };
      };
      if (input.textureVariants !== undefined) copy.textureVariants = input.textureVariants.map(taken);
      if (input.volumes !== undefined) copy.volumes = input.volumes.map(taken);
      // What the builder may make of this input (BuildOptions.budget): the batches it sends cannot need more.
      limit += Number.isSafeInteger(given) && (given as number) >= 0 ? given as number : defaultBudget(inputBytes).bytes;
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
      inputs: request.inputs, options: request.options, transfer: [...transfer], limit, resolve, reject, settled: false, builder: null,
      id: 0, prepared: false, finishing: false, batches: [], ready: [], next: 0, redo: [], done: 0, declared: 0,
    };
  }

  /**
   * Starts the next build on the first idle port, and gives every idle port the work it can take. Never inside itself:
   * a request that fails its port as it is sent comes back here through #fail, and that call runs after the one going.
   */
  #pump(): void {
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#pumpAgain = false;
        this.#pumpOnce();
      } while (this.#pumpAgain);
    } finally {
      this.#pumping = false;
    }
  }

  #pumpOnce(): void {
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
    if (this.#active === b && b.prepared && !b.finishing && b.done === b.batches.length && builder.request === null && !builder.failed) {
      b.finishing = true;
      this.#send(builder, 'finish', b, -1);
    }
  }

  #start(b: Build, builder: Channel): void {
    const id = this.#nextId++;
    b.builder = builder;
    b.id = id;
    builder.request = { kind: 'build', id, build: b, batch: -1 };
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

  #send(channel: Channel, kind: 'encode' | 'redo' | 'finish', b: Build, batch: number): void {
    const id = this.#nextId++;
    let message: unknown, transfer: ArrayBuffer[];
    if (kind === 'encode') {
      const x = b.batches[batch], shapes = x.shapes!, rgba = x.pixels!;
      x.shapes = null;
      x.pixels = null;
      message = { zorzaPack: PACK_PROTOCOL, type: 'encode', id, shapes, rgba };
      transfer = [...x.moved];
    } else if (kind === 'redo') {
      message = { zorzaPack: PACK_PROTOCOL, type: 'redo', id, build: b.id, batch };
      transfer = [];
    } else {
      const blocks = b.batches.map((x) => x.blocks!);
      transfer = b.batches.map((x) => x.blocksBuffer!);
      for (const x of b.batches) {
        x.blocks = null;
        x.blocksBuffer = null;
      }
      message = { zorzaPack: PACK_PROTOCOL, type: 'finish', id, build: b.id, blocks };
    }
    channel.request = { kind, id, build: b, batch };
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
        // Any error encoding a batch fails the port: the batch is made again on the builder. A refusal of the build
        // arrives as itself; any other error of a build, redo or finish request, which that request caused, refuses
        // the build alone: the port answered, and stays.
        if (request.kind === 'encode') {
          this.#fail(channel, new PackError(`pack worker ${channel.index} failed: ${message}`));
          return true;
        }
        this.#idle(channel);
        if (live) this.#settle(b, kind === 'other' ? new PackError(`pack worker ${channel.index} failed: ${message}`) : rebuilt(kind, message), null);
        return true;
      }
      case 'batches':
        if (request.kind !== 'build' || (live && !this.#takeBatches(channel, b, data))) return false;
        if (channel.failed) return true;
        // Each batches message brings work, at least MIN_BATCH_TEXELS texels of it: the builder's silence counts from here.
        this.#arm(channel);
        return true;
      case 'prepared':
        if (request.kind !== 'build') return false;
        this.#idle(channel);
        if (live) b.prepared = true;
        return true;
      case 'blocks': {
        if (request.kind !== 'encode' && request.kind !== 'redo') return false;
        const batch = live ? b.batches[request.batch] : undefined, blocks: unknown = data.blocks;
        // Its length is the batch's, never the reply's.
        const view = batch === undefined ? viewOf(blocks, 'Uint8Array') : wholeView(blocks, 'Uint8Array');
        if (view === null || (batch !== undefined && view.bytes !== batch.bytes)) return false;
        this.#idle(channel);
        if (batch !== undefined && batch.blocks === null) {
          batch.blocks = blocks as Uint8Array;
          batch.blocksBuffer = view.buffer;
          b.done++;
        }
        return true;
      }
      case 'result': {
        const { bytes, toc, stats, warnings } = data, view = viewOf(bytes, 'Uint8Array');
        if (request.kind !== 'finish' || view === null || !isRecord(toc) ||
            !isRecord(stats) || !Array.isArray(warnings) || !warnings.every((w) => typeof w === 'string')) return false;
        this.#idle(channel);
        // The caller gets the pack's bytes as a Uint8Array of its own over them, whatever the reply's object says of itself.
        if (live) this.#settle(b, null, { bytes: new Uint8Array(view.buffer, view.offset, view.length), toc, stats, warnings } as unknown as PackResult);
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * Takes a batches message: each batch its bands' shapes and their texels, at least MIN_BATCH_TEXELS of them, each its
   * own buffer of exactly the texels its shapes name. Each field is read once. False for any other shape, and for a
   * message with no batch; batches past the build's memory bound fail the builder before anything is kept of them.
   */
  #takeBatches(channel: Channel, b: Build, data: Record<string, unknown>): boolean {
    const list: unknown = data.batches;
    if (!Array.isArray(list)) return false;
    const n: number = list.length;
    if (n === 0) return false;
    const taken: Batch[] = [], seen = new Set<ArrayBuffer>();
    let cost = 0;
    for (let i = 0; i < n; i++) {
      const item: unknown = list[i];
      if (!isRecord(item)) return false;
      const shapes: unknown = item.shapes, pixels: unknown = item.rgba;
      const words = wholeView(shapes, 'Uint32Array');
      if (words === null) return false;
      // Only bands a builder cutting #bandTexels makes: a taller one would fail the port that encodes it, not this one.
      const size = batchSize(shapes as Uint32Array, words.length, this.#bandTexels);
      if (size === null || size.texels < MIN_BATCH_TEXELS) return false;
      const texels = wholeView(pixels, 'Uint8Array');
      if (texels === null || texels.bytes !== size.texels * 4) return false;
      if (seen.has(words.buffer) || seen.has(texels.buffer) || words.buffer === texels.buffer) return false;
      seen.add(words.buffer);
      seen.add(texels.buffer);
      cost += texels.bytes + words.bytes + size.bytes + BATCH_OVERHEAD_BYTES;
      taken.push({ bytes: size.bytes, shapes: shapes as Uint32Array, pixels: pixels as Uint8Array, moved: [words.buffer, texels.buffer], blocks: null, blocksBuffer: null });
    }
    if (b.declared + cost > b.limit) {
      this.#fail(channel, new PackError(`pack worker ${channel.index} sent batches of ${b.declared + cost} bytes, past the ${b.limit} the inputs' budgets allow`));
      return true;
    }
    b.declared += cost;
    for (const x of taken) {
      b.ready.push(b.batches.length);
      b.batches.push(x);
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
    if (report !== undefined) {
      // The application's listener, after the pool has taken the failure in: an error it throws has no caller to go
      // to, so it goes to the console, as the engine sends a listener's error there.
      queueMicrotask(() => {
        try {
          report(channel.index, error);
        } catch (e) {
          console.error('[zorza]', e);
        }
      });
    }
    const b = this.#active;
    if (b !== null && !b.settled) {
      // The builder holds the build between its parts: without it the build cannot end.
      if (b.builder === channel) this.#settle(b, new PackError(`pack workers lost the worker that held the build: ${error.message}`), null);
      else if (request !== null && request.build === b && request.kind === 'encode') b.redo.push(request.batch);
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
    b.batches = [];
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

/** `input` with its own fields, and those of the entries of its lists, read once into objects of its own. */
function ownInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const own: Record<string, unknown> = { ...input };
  for (const key of ['textureVariants', 'volumes']) {
    const list = own[key];
    if (Array.isArray(list)) own[key] = Array.from(list, (v: unknown) => (isRecord(v) ? { ...v } : v));
  }
  return own;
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
