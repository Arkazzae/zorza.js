import { EngineError, fail } from '../core/assert.ts';
import type { DiffuseGiCore } from './core.ts';
import { createDiffuseGiCore } from './producer.ts';
import {
  CHANGE_WORDS, GATHER_WORDS, MAX_FLOAT32, PROTOCOL, REPLY_HEADER, REQUEST_HEADER, SET_EMISSION, SET_LIGHT,
  SET_SKY, SET_TRANSFORM, slotWords, solveWords, workerOptions, type ChangeMessage, type CloseMessage, type ErrorMessage,
  type InitMessage,
} from './protocol.ts';
import { RECORD_WORDS, type ProbeSchedule } from './schedule.ts';
import type {
  DiffuseGi, DiffuseGiGrid, DiffuseGiOptions, DiffuseGiUpdate, DiffuseGiUpdateTarget,
  DynamicDiffuseGi, DynamicDiffuseGiOptions, DynamicDiffuseGiUpdate,
} from './types.ts';

type Message = (event: { readonly data: unknown }) => void;
type Fault = (event: { readonly message?: string; readonly error?: unknown }) => void;

/** An application-owned, dedicated channel to a GI worker. A browser Worker or MessagePort fits directly. @experimental */
export interface DiffuseGiWorkerPort {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: Message): void;
  addEventListener(type: 'error' | 'messageerror', listener: Fault): void;
  removeEventListener(type: 'message', listener: Message): void;
  removeEventListener(type: 'error' | 'messageerror', listener: Fault): void;
  start?(): void;
}

/** @experimental */
export interface DiffuseGiWorkerOptions {
  /**
   * Called once for each failed port. Its index is the position in the array passed to the factory. An error it throws
   * goes to the console.
   */
  readonly onWorkerError?: (index: number, error: Error) => void;
  /** Time without a reply, in milliseconds, before local fallback. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
}

interface WorkerLifecycle {
  /** Finish pending work and leave the changed ranges available to the next update. */
  settle(): Promise<DiffuseGiGrid>;
  /** Queue a fresh solve of the whole grid and finish all its bounce generations. */
  bake(): Promise<DiffuseGiGrid>;
  /** Detach the pool, release outstanding work and reject pending waits. The application owns the ports. */
  dispose(): void;
}

/** @experimental */
export interface WorkerDiffuseGi extends Omit<DiffuseGi, 'bake'>, WorkerLifecycle {}

/** @experimental */
export interface WorkerDynamicDiffuseGi extends Omit<DynamicDiffuseGi, 'bake'>, WorkerLifecycle {}

/** A sweep distributed across the application-owned ports in fixed probe order. @experimental */
export function createWorkerDiffuseGi(
  options: DiffuseGiOptions, ports: readonly DiffuseGiWorkerPort[], transport?: DiffuseGiWorkerOptions,
): WorkerDiffuseGi {
  const pool = new WorkerPool(options, false, ports, transport);
  return {
    ...pool.producer,
    get pendingProbes() { return pool.pending; },
    update(maxProbes = 8, out?: DiffuseGiUpdateTarget) { return pool.update(maxProbes, out); },
  };
}

/** A spatially invalidated producer using application-owned ports. @experimental */
export function createWorkerDynamicDiffuseGi(
  options: DynamicDiffuseGiOptions, ports: readonly DiffuseGiWorkerPort[], transport?: DiffuseGiWorkerOptions,
): WorkerDynamicDiffuseGi {
  const pool = new WorkerPool(options, true, ports, transport);
  return {
    ...pool.producer,
    get pendingProbes() { return pool.pending; },
    isProbeValid(index) { return pool.schedule!.valid(index); },
    update(maxProbes = 8) { return pool.updateDynamic(maxProbes); },
  };
}

interface Channel {
  readonly port: DiffuseGiWorkerPort;
  readonly probes: Int32Array;
  readonly transfer: ArrayBuffer[];
  readonly slotLength: number;
  readonly message: Message;
  readonly error: Fault;
  slot: Float64Array<ArrayBuffer>;
  count: number;
  read: number;
  field: number;
  deadline: number;
  failed: boolean;
}

const WHITE = [1, 1, 1];
const CLOSE: CloseMessage = { zorzaGiClose: true };
const NO_TRANSFER: ArrayBuffer[] = [];

class WorkerPool {
  readonly producer: Omit<WorkerDiffuseGi, 'pendingProbes' | 'update'>;
  readonly schedule: ProbeSchedule | null;
  #core: DiffuseGiCore | null;
  readonly #grid: DiffuseGiGrid;
  readonly #total: number;
  readonly #bounces: number;
  readonly #channels: Channel[];
  readonly #probes: Int32Array;
  readonly #solveWords: number;
  readonly #change: ChangeMessage = { zorzaGiChange: new Float64Array(CHANGE_WORDS) };
  readonly #timeoutMs: number;
  readonly #reportError?: DiffuseGiWorkerOptions['onWorkerError'];
  readonly #watchdog: ReturnType<typeof setInterval>;
  readonly #nodeTimer: { ref?: () => void; unref?: () => void };
  #disposed = false;
  #settling: Promise<DiffuseGiGrid> | undefined;
  #wake: (() => void) | undefined;

  #cursor = 0;
  #directCursor = 0;
  #leftInStage: number;
  #generation = 0;
  #field = 1;
  #scene = 0;
  #batch = 0;
  #batchScene = 0;
  #batchSize = 0;
  #outstanding = 0;
  #completedStart = 0;
  #completed = 0;
  #rays = 0;
  #fullPublication = false;

  constructor(options: DynamicDiffuseGiOptions, dynamic: boolean, ports: readonly DiffuseGiWorkerPort[], transport?: DiffuseGiWorkerOptions) {
    this.#timeoutMs = transport?.timeoutMs ?? 30_000;
    this.#reportError = transport?.onWorkerError;
    if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 2 ** 31 - 1) {
      fail('GI worker timeout must be a positive number of milliseconds');
    }
    if (!ports.length || new Set(ports).size !== ports.length) fail('GI requires distinct worker ports');
    const core = this.#core = createDiffuseGiCore(options, dynamic);
    const local = core.producer;
    const scene = workerOptions(options, local.grid.includesSky ? core.sky.subarray(0, core.skySize()) : null);
    this.schedule = core.schedule;
    this.#grid = local.grid;
    this.#total = this.#grid.irradiance.length / 18;
    this.#leftInStage = this.#total;
    if (ports.length > this.#total) fail('GI cannot use more worker ports than probes');
    this.#bounces = core.sources.length;
    this.#probes = new Int32Array(this.#total);
    this.#solveWords = solveWords(this.#bounces, dynamic);

    this.#channels = ports.map((port, index) => {
      const capacity = Math.max(0, Math.ceil((this.#total - index) / ports.length));
      const words = slotWords(capacity, this.#total, this.#bounces, dynamic);
      const slot = new Float64Array(words);
      return {
        port, probes: new Int32Array(capacity), slot, slotLength: words, transfer: [slot.buffer],
        count: 0, read: 0, field: 0, deadline: 0, failed: false,
        message: event => this.#receive(index, event.data),
        error: event => this.#failWorker(index, event.error ?? event.message ?? new EngineError('GI worker channel failed')),
      };
    });
    this.#watchdog = setInterval(() => {
      const now = performance.now();
      for (let i = 0; i < this.#channels.length; i++) {
        const deadline = this.#channels[i].deadline;
        if (deadline !== 0 && now >= deadline) this.#failWorker(i, new EngineError('GI worker did not reply before its deadline'));
      }
    }, Math.min(1_000, this.#timeoutMs));
    // The timer is housekeeping in Node and must not keep an otherwise finished program alive.
    this.#nodeTimer = this.#watchdog as unknown as { ref?: () => void; unref?: () => void };
    this.#nodeTimer.unref?.();
    this.producer = this.#createPublicProducer();
    for (let i = 0; i < ports.length; i++) {
      const channel = this.#channels[i], port = channel.port;
      try {
        port.addEventListener('message', channel.message);
        port.addEventListener('error', channel.error);
        port.addEventListener('messageerror', channel.error);
        port.start?.();
        const init: InitMessage = { zorzaGi: PROTOCOL, worker: i, workers: ports.length, dynamic, options: scene };
        port.postMessage(init, NO_TRANSFER);
      } catch (error) {
        this.#failWorker(i, error);
      }
    }
  }

  #createPublicProducer(): WorkerPool['producer'] {
    return {
      grid: this.#grid,
      raysPerProbe: this.#core!.producer.raysPerProbe,
      setMeshTransform: (index, position, rotation) => {
        this.#active();
        const core = this.#core!;
        const version = core.version();
        core.producer.setMeshTransform(index, position, rotation);
        if (version === core.version()) return;
        const slot = this.#writeVector(SET_TRANSFORM, index, position);
        slot[5] = rotation === undefined ? 0 : 1;
        if (rotation !== undefined) for (let i = 0; i < 4; i++) slot[6 + i] = rotation[i];
        this.#sendChange();
      },
      setLight: (index, light) => {
        this.#active();
        const core = this.#core!;
        const version = core.version();
        core.producer.setLight(index, light);
        if (version === core.version()) return;
        const point = light.kind === 'point', vector = point ? light.position : light.direction;
        const color = light.color ?? WHITE, slot = this.#change.zorzaGiChange;
        slot[0] = SET_LIGHT; slot[1] = index; slot[2] = point ? 0 : 1;
        slot[3] = vector[0]; slot[4] = vector[1]; slot[5] = vector[2]; slot[6] = light.intensity;
        slot[7] = color[0]; slot[8] = color[1]; slot[9] = color[2];
        slot[10] = point ? light.range ?? NaN : NaN;
        this.#sendChange();
      },
      setSky: radiance => {
        this.#active();
        const core = this.#core!;
        const version = core.version();
        core.producer.setSky(radiance);
        if (version === core.version()) return;
        const slot = this.#change.zorzaGiChange;
        slot[0] = SET_SKY; slot[1] = core.skySize();
        for (let i = 0; i < slot[1]; i++) slot[2 + i] = core.sky[i];
        this.#sendChange();
      },
      setMeshEmission: (index, emission) => {
        this.#active();
        const core = this.#core!;
        const version = core.version();
        core.producer.setMeshEmission(index, emission);
        if (version === core.version()) return;
        this.#writeVector(SET_EMISSION, index, emission);
        this.#sendChange();
      },
      settle: () => this.#settle(),
      bake: async () => {
        this.#active();
        this.#restart();
        if (this.schedule) for (let p = 0; p < this.#total; p++) this.schedule.invalidate(p, false);
        return this.#settle();
      },
      dispose: () => this.#dispose(),
    };
  }

  get pending(): number {
    if (this.#disposed) return 0;
    if (this.schedule) return this.schedule.pending + this.schedule.gathers;
    if (this.#generation > this.#bounces) return 0;
    return (this.#bounces - this.#generation) * this.#total + this.#leftInStage;
  }

  update(maxProbes: number, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate {
    this.#step(maxProbes);
    const result = out ?? { start: 0, count: 0, complete: false, rays: 0 };
    result.start = this.#fullPublication ? 0 : this.#completedStart;
    result.count = this.#fullPublication ? this.#total : this.#completed;
    result.complete = this.pending === 0;
    result.rays = this.#rays;
    this.#fullPublication = false;
    this.#rays = 0;
    return result;
  }

  updateDynamic(maxProbes: number): DynamicDiffuseGiUpdate {
    this.#step(maxProbes);
    const result = this.schedule!.publish(this.#rays, this.#completed);
    this.#rays = 0;
    return result;
  }

  #active(): void {
    if (this.#disposed) fail('GI worker pool is disposed');
  }

  #writeVector(operation: number, index: number, vector: ArrayLike<number>): Float64Array {
    const slot = this.#change.zorzaGiChange;
    slot[0] = operation; slot[1] = index;
    slot[2] = vector[0]; slot[3] = vector[1]; slot[4] = vector[2];
    return slot;
  }

  #restart(): void {
    this.#scene++;
    this.#field++;
    if (!this.schedule) {
      this.#cursor = this.#directCursor;
      this.#leftInStage = this.#total;
      this.#generation = 0;
    }
  }

  #sendChange(): void {
    this.#restart();
    for (let i = 0; i < this.#channels.length; i++) {
      const channel = this.#channels[i];
      if (channel.failed) continue;
      try {
        channel.port.postMessage(this.#change, NO_TRANSFER);
      } catch (error) {
        this.#failWorker(i, error);
      }
    }
  }

  #step(budget: number): void {
    this.#active();
    if (!Number.isInteger(budget) || budget < 0) fail('GI update budget must be a nonnegative integer');
    this.#completed = this.#completedStart = 0;
    this.#consume();
    if (budget === 0 || this.#batchSize || !this.pending) return;
    this.#dispatch(Math.min(budget, this.#total));
    if (this.#completed === 0) this.#consume();
  }

  #dispatch(budget: number): void {
    const schedule = this.schedule, channels = this.#channels;
    if (schedule) {
      const stage = schedule.pending ? 0 : schedule.nextGeneration();
      if (stage !== this.#generation) {
        this.#generation = stage;
        this.#field++;
      }
      this.#batchSize = schedule.select(stage, budget, this.#probes);
    } else {
      this.#batchSize = Math.min(budget, this.#leftInStage, this.#total - this.#cursor);
      for (let i = 0; i < this.#batchSize; i++) this.#probes[i] = this.#cursor + i;
    }
    this.#batch++;
    this.#batchScene = this.#scene;
    for (const channel of channels) channel.count = channel.read = 0;
    for (let p = 0; p < this.#batchSize; p++) {
      const probe = this.#probes[p], channel = channels[probe % channels.length];
      channel.probes[channel.count++] = probe;
    }
    for (let i = 0; i < channels.length; i++) {
      const channel = channels[i];
      if (!channel.count || channel.failed) continue;
      const slot = channel.slot;
      const sendField = this.#generation > 0 && channel.field !== this.#field;
      slot[0] = this.#batch;
      slot[1] = this.#generation;
      slot[2] = channel.count;
      slot[3] = sendField ? 1 : 0;
      for (let p = 0; p < channel.count; p++) slot[REQUEST_HEADER + p] = channel.probes[p];
      if (sendField) {
        let at = REQUEST_HEADER + channel.count;
        const offsets = this.#grid.offsets!, visibility = this.#grid.visibility;
        slot.set(offsets, at); at += offsets.length;
        slot.set(visibility, at); at += visibility.length;
        slot.set(this.#core!.sources[this.#generation - 1], at);
        channel.field = this.#field;
      }
      channel.deadline = performance.now() + this.#timeoutMs;
      if (this.#outstanding++ === 0) this.#nodeTimer.ref?.();
      channel.transfer[0] = slot.buffer;
      try {
        channel.port.postMessage(slot, channel.transfer);
      } catch (error) {
        this.#failWorker(i, error);
        // Fallback invalidated this batch; remaining ports will receive the next request.
        break;
      }
      // A structural port may report an error during postMessage itself.
      if (this.#batchScene !== this.#scene) break;
    }
  }

  #receive(index: number, data: unknown): void {
    if (this.#disposed) return;
    const channel = this.#channels[index];
    if (channel.failed) return;
    if (data && typeof data === 'object' && typeof (data as ErrorMessage).zorzaGiError === 'string') {
      this.#failWorker(index, (data as ErrorMessage).zorzaGiError);
      return;
    }
    const words = this.#batchScene !== this.#scene ? 0 : this.#generation === 0 ? this.#solveWords : GATHER_WORDS;
    if (channel.deadline === 0 || !(data instanceof Float64Array) || !(data.buffer instanceof ArrayBuffer) ||
        data.length !== channel.slotLength || data.byteOffset !== 0 || data.buffer.byteLength !== data.byteLength ||
        data[0] !== this.#batch || data[2] !== channel.count || !Number.isSafeInteger(data[1]) || data[1] < 0 ||
        data.length < REPLY_HEADER + channel.count * words) {
      this.#failWorker(index, new EngineError('GI worker returned an invalid reply'));
      return;
    }
    if (words && !this.#validResults(data, channel, words)) {
      this.#failWorker(index, new EngineError('GI worker returned an invalid probe result'));
      return;
    }
    channel.slot = data as Float64Array<ArrayBuffer>;
    channel.deadline = 0;
    this.#outstanding--;
    if (!this.#outstanding) this.#signal();
  }

  #validResults(data: Float64Array, channel: Channel, words: number): boolean {
    const records = this.schedule !== null && this.#generation === 0;
    const values = words - (records ? RECORD_WORDS : 0);
    for (let p = 0; p < channel.count; p++) {
      const start = REPLY_HEADER + p * words;
      if (data[start] !== channel.probes[p]) return false;
      for (let k = 1; k < values; k++) {
        const value = data[start + k];
        if (!(value >= -MAX_FLOAT32 && value <= MAX_FLOAT32)) return false;
      }
      if (records) {
        const at = start + values;
        for (let k = 0; k < 6; k++) {
          const surface = data[at + 6 + k], empty = k < 3 ? Infinity : -Infinity;
          if (!Number.isFinite(data[at + k]) || (!Number.isFinite(surface) && surface !== empty)) return false;
        }
        const cut = data[at + 12], open = data[at + 13];
        const emitters0 = data[at + 14], emitters1 = data[at + 15];
        if (!Number.isInteger(cut) || cut < 0 || cut > 63 || (open !== 0 && open !== 1) ||
            emitters0 !== (emitters0 >>> 0) || emitters1 !== (emitters1 >>> 0)) return false;
      }
    }
    return true;
  }

  #consume(): void {
    if (!this.#batchSize || this.#outstanding) return;
    const count = this.#batchSize;
    this.#batchSize = 0;
    if (this.#batchScene !== this.#scene) return;
    const generation = this.#generation, channels = this.#channels, schedule = this.schedule;
    this.#completedStart = this.#probes[0];
    this.#completed = count;
    for (const channel of channels) if (!channel.failed && channel.count) this.#rays += channel.slot[1];
    this.#core!.takeRays();
    for (let i = 0; i < count; i++) {
      const p = this.#probes[i], channel = channels[p % channels.length];
      if (generation === 0) {
        if (channel.failed) {
          this.#core!.solve(p);
          schedule?.finish(p);
        } else {
          this.#readSolve(p, channel);
        }
      } else {
        schedule?.finishGather(p, generation);
        if (channel.failed) this.#core!.gather(p, generation);
        else this.#readGather(p, channel, generation);
      }
    }
    this.#rays += this.#core!.takeRays();
    if (!schedule) {
      this.#cursor = (this.#cursor + count) % this.#total;
      if (generation === 0) this.#directCursor = this.#cursor;
      this.#leftInStage -= count;
      if (this.#leftInStage === 0) {
        this.#cursor = 0;
        this.#leftInStage = this.#total;
        this.#generation++;
        this.#field++;
      }
    }
  }

  #readSolve(probe: number, channel: Channel): void {
    const { irradiance, visibility, offsets } = this.#grid;
    const slot = channel.slot, at = REPLY_HEADER + channel.read++ * this.#solveWords;
    if (!this.#bounces) for (let k = 0; k < 18; k++) irradiance[probe * 18 + k] = slot[at + 1 + k];
    let visible = false, source = false;
    for (let k = 0; k < 12; k++) {
      const index = probe * 12 + k, value = slot[at + 19 + k];
      if (visibility[index] !== value) visible = true;
      visibility[index] = value;
    }
    for (let k = 0; k < 3; k++) {
      const index = probe * 3 + k, value = slot[at + 31 + k];
      if (offsets![index] !== value) visible = true;
      offsets![index] = value;
    }
    let record = at + 34;
    if (this.#bounces) {
      const values = this.#core!.sources[0];
      for (let k = 0; k < 18; k++) {
        const index = probe * 18 + k, value = slot[record + k];
        if (values[index] !== value) source = true;
        values[index] = value;
      }
      record += 18;
    }
    const schedule = this.schedule;
    if (schedule) {
      schedule.load(probe, slot, record);
      if (this.#bounces) schedule.solved(probe, source, visible);
    }
  }

  #readGather(probe: number, channel: Channel, generation: number): void {
    const last = generation === this.#bounces, slot = channel.slot;
    const at = REPLY_HEADER + channel.read++ * GATHER_WORDS;
    const values = last ? this.#grid.irradiance : this.#core!.sources[generation];
    let changed = false;
    for (let k = 0; k < 18; k++) {
      const index = probe * 18 + k, value = slot[at + 1 + k];
      if (values[index] !== value) changed = true;
      values[index] = value;
    }
    if (!changed || !this.schedule) return;
    if (last) this.schedule.touched(probe);
    else this.schedule.propagate(probe, 1 << generation);
  }

  #failWorker(index: number, reason: unknown): void {
    if (this.#disposed) return;
    const channel = this.#channels[index];
    if (channel.failed) return;
    channel.failed = true;
    if (channel.deadline !== 0) {
      channel.deadline = 0;
      this.#outstanding--;
    }
    this.#disconnect(channel);
    this.#restart();
    if (this.schedule) {
      for (let p = index; p < this.#total; p += this.#channels.length) this.schedule.invalidate(p, false);
    }
    if (!this.#outstanding) this.#signal();
    const report = this.#reportError;
    if (report) {
      const error = reason instanceof Error ? reason : new EngineError(String(reason));
      // An error the application's listener throws has no caller to go to: the console, as the engine sends a
      // listener's error there.
      queueMicrotask(() => {
        try {
          report(index, error);
        } catch (e) {
          console.error('[zorza]', e);
        }
      });
    }
  }

  #disconnect(channel: Channel): void {
    const port = channel.port;
    try {
      port.removeEventListener('message', channel.message);
      port.removeEventListener('error', channel.error);
      port.removeEventListener('messageerror', channel.error);
    } catch { /* A closed transport may reject cleanup. */ }
    try { port.postMessage(CLOSE, NO_TRANSFER); } catch { /* The port may already be gone. */ }
    channel.slot = new Float64Array(0);
    channel.transfer.length = 0;
  }

  #signal(): void {
    this.#nodeTimer.unref?.();
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  #settle(): Promise<DiffuseGiGrid> {
    // Register the shared promise before starting a drain that might finish without awaiting a worker.
    this.#settling ??= Promise.resolve().then(() => this.#drain());
    return this.#settling;
  }

  async #drain(): Promise<DiffuseGiGrid> {
    try {
      this.#active();
      while (this.pending || this.#batchSize) {
        this.#step(this.#total);
        if (!this.schedule && this.#completed) this.#fullPublication = true;
        if (this.#outstanding) await new Promise<void>(resolve => { this.#wake = resolve; });
        this.#active();
      }
      return this.#grid;
    } finally {
      // A new call must be able to start a drain as soon as this one finishes or fails.
      this.#settling = undefined;
    }
  }

  #dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    clearInterval(this.#watchdog);
    for (const channel of this.#channels) if (!channel.failed) this.#disconnect(channel);
    this.#channels.length = 0;
    this.#core = null;
    this.#signal();
  }
}
