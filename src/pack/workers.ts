// Packing on application-owned workers (zorzajs/pack createPackWorkers): buildPack's three parts (build.ts) over ports
// to pack workers (worker.ts, zorzajs/pack/worker), so a page packs without blocking its thread and encodes texture
// blocks on several workers. No SharedArrayBuffer, no Atomics, and no Worker made here: the application makes the
// workers and hands over their ports. protocol.ts has the messages.
//
// The calling thread routes and never copies pixels: the builder's batches of bands arrive as transferred buffers, each
// goes on to one port, and each port's blocks come back as their own buffer that goes on to the builder. Nothing is
// encoded on the calling thread: a build whose builder fails, or that has no port left, is refused. A builder that
// answers with an error of no refusal is a suspect, and the build starts again on another port, once: the suspect fails
// only if that port prepares the build, and the build is refused if that port answers the same way.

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
   * brings 4,096 texels or more. Whatever it sends, a builder that has not prepared its build BUILD_BOUND_MS (60
   * minutes) after its build request fails, or this long when this is longer, so a builder that drips batches holds a
   * build at most that long, at any budget. A port still encoding a batch of an ended build takes nothing else until it
   * answers, so it can hold up the next build by up to this. Default 120,000.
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
   * with no bytes) once build() returns. Such a build cannot start again on another port: if its builder answers with an
   * error that is no refusal, the build is refused and the port stays. Default false: the pool copies the bytes once
   * and keeps its copy until the builder has prepared the build, sending the builder a copy of it, so that the build
   * can start again on another port once; the caller's stay as they are. A pool with one usable port has nowhere else
   * to start a build, and moves its copy to the builder.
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

// development only {
/** Whether a pool without onWorkerError has been warned about: once a program. */
let warnedUnreported = false;
// } development only

const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * The longest a builder may hold a build request before it has prepared the build, however much of their budgets the
 * inputs allow (timeoutMs instead, when that is longer): the batches it sends re-arm its silence, but not this. Each
 * start of a build on a builder has its own. An honest builder on one desktop core (h3, Node 26) prepared inputs at the
 * 2 GiB budget cap in 4 to 20 s (2048² textures in one family or three, 9,000 of 64², a 12 × 12 impostor of 256-texel
 * tiles); the slowest kind, 8 × 8 textures, grows faster than their count (65,536 in 38 s, 262,144 in 573 s, the
 * collector's work with the build's heap), which puts the 449,000 the cap admits at about 27 minutes: this is 2.2 times that.
 */
export const BUILD_BOUND_MS = 60 * 60_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * A batch of a build: the bytes its blocks take, and its shapes, texels and blocks while held here, each with the
 * ArrayBuffer under it as the built-in accessors read it (protocol.ts viewOf): what a message moves.
 */
interface Batch {
  readonly bytes: number;
  shapes: Uint32Array | null;
  pixels: Uint8Array | null;
  readonly buffers: readonly ArrayBuffer[];
  blocks: Uint8Array | null;
  blocksBuffer: ArrayBuffer | null;
}

interface Build {
  /**
   * What its build request carries. Without transferInputs the pool keeps it until a builder has prepared the build, so
   * that the build can start again on another port; null once it has been moved to a builder.
   */
  inputs: PackInput[] | null;
  readonly options: BuildOptions;
  /** The ArrayBuffers under its inputs' bytes: what a build request moves. Emptied with `inputs`. */
  transfer: ArrayBuffer[];
  /** Whether transferInputs asked for the bytes to be moved to the builder. */
  readonly transferInputs: boolean;
  /** Whether a builder has already answered it with an error of no refusal: it starts again once, not twice. */
  restarted: boolean;
  /**
   * The port that answered its first build request with an error of no refusal, while the build runs again elsewhere:
   * it takes no part of the build, and fails, with `suspicion`, only once another builder has prepared it.
   */
  suspect: Channel | null;
  suspicion: string;
  /** The bytes the inputs' budgets allow, which its batches (their texels, shapes and blocks) may not pass. */
  readonly limit: number;
  readonly resolve: (result: PackResult) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  builder: Channel | null;
  /** The id of its build request, a new one each time it starts on a builder: replies to requests of an earlier one are stale. */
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
  /** When its builder must have prepared it (performance.now): BUILD_BOUND_MS, or timeoutMs if longer, from its build request. */
  until: number;
}

interface Request {
  readonly kind: 'build' | 'encode' | 'redo' | 'finish';
  readonly id: number;
  readonly build: Build;
  /** The build's id when this request was sent. */
  readonly attempt: number;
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
    // development only {
    if (this.#report === undefined && !warnedUnreported) {
      warnedUnreported = true;
      console.warn('[zorza] createPackWorkers has no onWorkerError: the pool lets a failed pack worker go but does not end it, and what that worker keeps posting stays queued outside the JS heap until its port is closed. Terminate the worker, or close its port, in onWorkerError.');
    }
    // } development only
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
    // Each input, and each entry of its lists, read once, field by field, here: what is checked is what is sent. A
    // getter that throws rejects build() with what it threw (buildPack would meet it later, as it builds that input).
    const own = Array.isArray(inputs) ? listed(inputs, namedInput) : inputs;
    checkInputs(own);
    const list = own as PackInput[];
    // buildPack's options, read once each the same way and checked as it checks them: an option it refuses never
    // reaches a worker.
    const read = namedOptions(options);
    const rest = checkBuildOptions(read), transferInputs = isRecord(read) ? read.transferInputs : undefined;
    if (rest.encode !== undefined || rest.codecs !== undefined) {
      throw new PackError('PackBuildOptions.encode and PackBuildOptions.codecs stay with buildPack: pack workers encode with their own encoders and use the packer\'s codecs');
    }
    const move = transferInputs === true, buffers = new Set<ArrayBuffer>();
    const take = (bytes: Uint8Array, i: number): Uint8Array => {
      // No bytes, as a detached buffer has: buildPack reads none, and none are sent.
      if (bytes.byteLength === 0) return new Uint8Array(0);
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
      inputs: request.inputs,
      options: request.options,
      transfer: [...transfer],
      transferInputs: move,
      restarted: false,
      suspect: null,
      suspicion: '',
      limit,
      resolve,
      reject,
      settled: false,
      builder: null,
      id: 0,
      prepared: false,
      finishing: false,
      batches: [],
      ready: [],
      next: 0,
      redo: [],
      done: 0,
      declared: 0,
      until: 0,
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
      const first = this.#queue[0];
      const builder = this.#channels.find((c) => !c.failed && c.request === null && c !== first.suspect);
      if (builder === undefined) {
        if (!this.#channels.some((c) => !c.failed)) this.#refuseAll(new PackError('no pack worker is left'));
        // The ports left that could show whose fault it was have failed since: the build is refused, its suspect stays.
        else if (!this.#channels.some((c) => !c.failed && c !== first.suspect)) {
          this.#settle(first, unshown(first.suspect!.index, first.suspicion, false), null);
          continue;
        }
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
      if (channel.failed || channel.request !== null || channel === b.suspect) continue;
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
    builder.request = { kind: 'build', id, build: b, attempt: id, batch: -1 };
    b.until = performance.now() + Math.max(BUILD_BOUND_MS, this.#timeoutMs);
    this.#arm(builder);
    // Moved when the caller asked for it, on the build's second start, or when no other port could take the build:
    // else copied, and kept, so that the build can start again on another port.
    const move = b.transferInputs || b.restarted || !this.#channels.some((c) => c !== builder && !c.failed);
    let inputs = b.inputs, transfer = b.transfer;
    if (move) letGo(b);
    // The copy sent is made here and moved: posted without a transfer list, the bytes would be copied twice (into the
    // message, then out of it), and the process would hold three sets of them for a moment instead of two.
    else ({ inputs, transfer } = copied(b.inputs!, b.transfer));
    try {
      builder.port.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'build', id, inputs, options: b.options, bandTexels: this.#bandTexels }, transfer);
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
      transfer = [...x.buffers];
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
    channel.request = { kind, id, build: b, attempt: b.id, batch };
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
    const b = request.build, live = this.#active === b && !b.settled && request.attempt === b.id;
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
        // A build's own refusals arrive as a GlbError or a PackError, the same on any port. Anything else a build
        // request causes may be the port's (a worker out of order) or the build's (an input the packer cannot take, or
        // memory): the port stays, a suspect, and the build starts again on another port, once. If that one prepares
        // it, the suspect was at fault and fails; if it answers the same way, the build was, and is refused, and both
        // ports stay. A build whose inputs were moved, or with no other port to start on, shows nothing: it is refused.
        if (request.kind === 'build' && kind === 'other') {
          this.#idle(channel);
          if (!live) return true;
          if (b.restarted) {
            b.suspect = null;
            this.#settle(b, new PackError(`two pack workers failed on this build, the last with: ${message}`), null);
          } else if (b.transferInputs) {
            this.#settle(b, unshown(channel.index, message, true), null);
          } else if (b.inputs === null || !this.#channels.some((c) => c !== channel && !c.failed)) {
            // Moved to its builder for want of another port when it started, or the others have failed since.
            this.#settle(b, unshown(channel.index, message, false), null);
          } else {
            b.restarted = true;
            b.suspect = channel;
            b.suspicion = message;
            this.#restart(b);
          }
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
        if (live) {
          b.prepared = true;
          // The builder holds the build from here: the inputs are let go.
          letGo(b);
          // Another port has prepared what the suspect could not: the fault was the suspect's.
          const suspect = b.suspect;
          b.suspect = null;
          if (suspect !== null) this.#fail(suspect, new PackError(`pack worker ${suspect.index} failed: ${b.suspicion}`));
        }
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
      taken.push({ bytes: size.bytes, shapes: shapes as Uint32Array, pixels: pixels as Uint8Array, buffers: [words.buffer, texels.buffer], blocks: null, blocksBuffer: null });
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
      else if (request !== null && request.build === b && request.attempt === b.id && request.kind === 'encode') b.redo.push(request.batch);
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
    letGo(b);
    // A build that ends before another port has prepared it shows nothing of its suspect, which stays.
    b.suspect = null;
    b.batches = [];
    b.ready = [];
    b.redo = [];
    if (error !== null) b.reject(error);
    else b.resolve(result!);
  }

  /**
   * Puts the active build `b` first in the queue again, as it was before it started: its builder failed before it had
   * prepared the build, and the pool still holds what its build request carries. Its batches are dropped, and replies
   * to requests of the attempt that ends here are stale (Request.attempt).
   */
  #restart(b: Build): void {
    this.#active = null;
    b.builder = null;
    b.prepared = false;
    b.finishing = false;
    b.batches = [];
    b.ready = [];
    b.next = 0;
    b.redo = [];
    b.done = 0;
    b.declared = 0;
    this.#queue.unshift(b);
  }

  #refuseAll(error: PackError): void {
    if (this.#active !== null) this.#settle(this.#active, error, null);
    while (this.#queue.length > 0) this.#settle(this.#queue[0], error, null);
  }

  #idle(channel: Channel): void {
    channel.request = null;
    channel.deadline = 0;
  }

  /** Starts `channel`'s silence: timeoutMs from now, and for a build request no later than the build's bound. */
  #arm(channel: Channel): void {
    const request = channel.request;
    channel.deadline = performance.now() + this.#timeoutMs;
    if (request !== null && request.kind === 'build') channel.deadline = Math.min(channel.deadline, request.build.until);
    if (this.#watchdog !== null) return;
    this.#watchdog = setInterval(() => this.#check(), Math.min(1_000, this.#timeoutMs));
    // Housekeeping: it must not keep an otherwise finished Node program alive.
    (this.#watchdog as unknown as { unref?: () => void }).unref?.();
  }

  #check(): void {
    const now = performance.now();
    for (const channel of this.#channels) {
      if (channel.deadline === 0 || now < channel.deadline) continue;
      const request = channel.request;
      if (request !== null && request.kind === 'build' && now >= request.build.until) {
        this.#fail(channel, new PackError(`pack worker ${channel.index} did not prepare its build within ${Math.max(BUILD_BOUND_MS, this.#timeoutMs)} ms`));
      } else {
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

/** The options of a build on pack workers, as buildPack reads its own, and transferInputs. */
const OPTION_FIELDS = ['order', 'smallImageBytes', 'nodeAnimation', 'compress', 'astcBlock', 'encode', 'imageFallback', 'codecs', 'budget', 'transferInputs'] as const;
/** The fields of an entry of a PackInput's textureVariants and volumes, and of its impostor, as buildPack reads them. */
const VARIANT_FIELDS = ['image', 'file', 'bytes'] as const;
const VOLUME_FIELDS = ['name', 'file', 'bytes', 'width', 'height', 'depth', 'codec'] as const;
const IMPOSTOR_FIELDS = ['grid', 'tile', 'kind'] as const;

/**
 * Lets go of the pool's copy of `b`'s inputs: what a request of the build still waiting on a port holds of `b` (a stale
 * encoder's, after a refusal) then keeps none of their bytes.
 */
function letGo(b: Build): void {
  b.inputs = null;
  b.transfer = [];
}

/** A copy of the pool's own inputs, `buffers` being every buffer under them: each buffer copied once, the views kept. */
function copied(inputs: readonly PackInput[], buffers: readonly ArrayBuffer[]): { inputs: PackInput[]; transfer: ArrayBuffer[] } {
  const copies = new Map(buffers.map((buffer) => [buffer, buffer.slice(0)]));
  const view = (bytes: Uint8Array): Uint8Array => new Uint8Array(copies.get(bytes.buffer as ArrayBuffer)!, bytes.byteOffset, bytes.byteLength);
  const sent = inputs.map((input): PackInput => {
    const copy: PackInput = { ...input, bytes: view(input.bytes) };
    if (input.textureVariants !== undefined) copy.textureVariants = input.textureVariants.map((v) => ({ ...v, bytes: view(v.bytes) }));
    if (input.volumes !== undefined) copy.volumes = input.volumes.map((v) => ({ ...v, bytes: view(v.bytes) }));
    return copy;
  });
  return { inputs: sent, transfer: [...copies.values()] };
}

/**
 * `input` as buildPack reads it, into an object of its own: each field it reads read once by name, its own or inherited,
 * a getter's included, and the same for the entries of its lists and its impostor; the fields checkInputs reads first
 * (bytes, the lists of texture variants and volumes, their entries and bytes), in its order. A getter that throws
 * throws here. Fields it does not read are left out. What is not an object stays as it is, for checkInputs to refuse.
 */
function namedInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const own: Record<string, unknown> = {};
  const keep = (to: Record<string, unknown>, key: string, v: unknown): void => { if (v !== undefined) to[key] = v; };
  keep(own, 'bytes', input.bytes);
  for (const [key, fields] of [['textureVariants', VARIANT_FIELDS], ['volumes', VOLUME_FIELDS]] as const) {
    const list: unknown = input[key];
    if (!Array.isArray(list)) {
      keep(own, key, list);
      continue;
    }
    own[key] = listed(list, (v) => {
      if (!isRecord(v)) return v;
      const entry: Record<string, unknown> = {};
      keep(entry, 'bytes', v.bytes);
      for (const field of fields) if (field !== 'bytes') keep(entry, field, v[field]);
      return entry;
    });
  }
  for (const key of ['file', 'nodes', 'attributes', 'impostor'] as const) keep(own, key, input[key]);
  for (const key of ['nodes', 'attributes'] as const) {
    const list = own[key];
    if (Array.isArray(list)) own[key] = listed(list, (v) => v);
  }
  if (isRecord(own.impostor)) {
    const impostor = own.impostor, kept: Record<string, unknown> = {};
    for (const field of IMPOSTOR_FIELDS) keep(kept, field, impostor[field]);
    own.impostor = kept;
  }
  return own;
}

/**
 * `options` as buildPack reads them, into an object of their own: each option read once by name, its own or inherited,
 * a getter's included, and transferInputs; the entries of compress and astcBlock by index, and budget's bytes and steps
 * by name. What is not an object stays as it is, for checkBuildOptions to refuse.
 */
function namedOptions(options: unknown): unknown {
  if (!isRecord(options)) return options;
  const own: Record<string, unknown> = {};
  for (const key of OPTION_FIELDS) {
    const v = options[key];
    if (v !== undefined) own[key] = v;
  }
  for (const key of ['compress', 'astcBlock'] as const) {
    const list = own[key];
    if (Array.isArray(list)) own[key] = listed(list, (v) => v);
  }
  const budget = own.budget;
  if (isRecord(budget)) {
    const kept: Record<string, unknown> = {};
    for (const key of ['bytes', 'steps'] as const) {
      const v = budget[key];
      if (v !== undefined) kept[key] = v;
    }
    own.budget = kept;
  }
  return own;
}

/** The entries of `list` by index up to its length, read once each, as checkInputs reads them; a hole reads as undefined. */
function listed<T>(list: readonly unknown[], map: (v: unknown, i: number) => T): T[] {
  const out: T[] = [];
  for (let i = 0, n = list.length; i < n; i++) out.push(map(list[i], i));
  return out;
}

/**
 * The refusal of a build whose builder answered with an error of no refusal when nothing can show whether the fault was
 * the build's or the port's: the build's inputs were moved to that port (`moved`), or no other port is left to try it.
 */
function unshown(index: number, message: string, moved: boolean): PackError {
  return moved
    ? new PackError(`pack worker ${index} stopped this build with an error that is no refusal, and its inputs were moved to that worker, so no other can try it: ${message}`)
    : new PackError(`pack worker ${index} stopped this build with an error that is no refusal, and no other pack worker is left to try it: ${message}`);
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
