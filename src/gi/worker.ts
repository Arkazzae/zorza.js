import { fail } from '../core/assert.ts';
import { IRRADIANCE_GRID_MAX_PROBES } from '../core/shading-constants.ts';
import type { DiffuseGiCore } from './core.ts';
import { createDiffuseGiCore } from './producer.ts';
import {
  CHANGE_WORDS, FIELD_WORDS, GATHER_WORDS, MAX_FLOAT32, PROTOCOL, REPLY_HEADER, REQUEST_HEADER, SET_EMISSION, SET_LIGHT,
  SET_SKY, SET_TRANSFORM, slotWords, solveWords, type ChangeMessage, type CloseMessage, type InitMessage,
} from './protocol.ts';
import type { DiffuseGiLight } from './types.ts';

/** The scope of a dedicated worker or the application-owned port inside it. */
export interface DiffuseGiWorkerScope {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener?(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  start?(): void;
}

/** Serve a pool over an application-owned channel. A browser dedicated worker serves its own scope. */
export function serveDiffuseGi(scope: DiffuseGiWorkerScope): void {
  let solver: Solver | null = null, closed = false;
  const transfer: ArrayBuffer[] = [];

  function close(): void {
    closed = true;
    solver = null;
    scope.removeEventListener?.('message', receive);
  }

  function receive(event: { readonly data: unknown }): void {
    if (closed) return;
    try {
      const data = event.data;
      if (data instanceof Float64Array) {
        if (solver === null) fail('GI worker received a request before its scene');
        const reply = solver.handle(data);
        transfer[0] = reply.buffer;
        scope.postMessage(reply, transfer);
      } else if (data && typeof data === 'object' && (data as CloseMessage).zorzaGiClose === true) {
        close();
      } else if (data && typeof data === 'object' && 'zorzaGiChange' in data) {
        if (solver === null) fail('GI worker received a change before its scene');
        solver.change((data as ChangeMessage).zorzaGiChange);
      } else {
        if (solver !== null) fail('GI worker received a second scene');
        solver = new Solver(data as InitMessage);
      }
    } catch (error) {
      close();
      scope.postMessage({ zorzaGiError: error instanceof Error ? error.message : String(error) }, []);
    }
  }

  scope.addEventListener('message', receive);
  scope.start?.();
}

class Solver {
  readonly #core: DiffuseGiCore;
  readonly #bounces: number;
  readonly #worker: number;
  readonly #workers: number;
  readonly #probes: Int32Array;
  readonly #seen: Uint8Array;
  readonly #vector = new Float64Array(3);
  readonly #sky = new Float64Array(18);
  readonly #rotation = new Float64Array(4);
  readonly #slotLimit: number;
  #hasField = 0;

  constructor(message: InitMessage) {
    if (!message || typeof message !== 'object' || message.zorzaGi !== PROTOCOL) fail('GI worker protocol version mismatch');
    if (!Number.isSafeInteger(message.workers) || message.workers < 1 || message.workers > IRRADIANCE_GRID_MAX_PROBES ||
        !Number.isSafeInteger(message.worker) || message.worker < 0 || message.worker >= message.workers ||
        typeof message.dynamic !== 'boolean' || !message.options) fail('GI worker scene has invalid ownership');
    this.#worker = message.worker;
    this.#workers = message.workers;
    this.#core = createDiffuseGiCore(message.options, message.dynamic, { workers: message.workers });
    this.#bounces = this.#core.sources.length;
    const total = this.#core.producer.grid.irradiance.length / 18;
    this.#probes = new Int32Array(Math.max(0, Math.ceil((total - this.#worker) / this.#workers)));
    this.#seen = new Uint8Array(total);
    this.#slotLimit = slotWords(this.#probes.length, total, this.#bounces, message.dynamic);
  }

  handle(slot: Float64Array): Float64Array<ArrayBuffer> {
    const core = this.#core, schedule = core.schedule, grid = core.producer.grid;
    const sequence = slot[0], generation = slot[1], count = slot[2], field = slot[3], total = this.#seen.length;
    if (!(slot.buffer instanceof ArrayBuffer) || slot.length > this.#slotLimit ||
        !Number.isSafeInteger(sequence) || sequence < 1 ||
        !Number.isInteger(generation) || generation < 0 || generation > this.#bounces ||
        !Number.isInteger(count) || count < 1 || count > this.#probes.length ||
        (field !== 0 && field !== 1) || (generation === 0 && field !== 0) ||
        (generation > 0 && field === 0 && generation !== this.#hasField) ||
        slot.length < REQUEST_HEADER + count + field * total * FIELD_WORDS) fail('GI worker received an invalid request');
    this.#seen.fill(0);
    for (let i = 0; i < count; i++) {
      const p = slot[REQUEST_HEADER + i];
      if (!Number.isInteger(p) || p < 0 || p >= total || p % this.#workers !== this.#worker || this.#seen[p]) {
        fail('GI worker was asked for an invalid or repeated probe');
      }
      this.#seen[p] = 1;
      this.#probes[i] = p;
    }
    if (field) {
      let at = REQUEST_HEADER + count;
      const end = at + total * FIELD_WORDS;
      for (let i = at; i < end; i++) {
        const value = slot[i];
        if (!(value >= -MAX_FLOAT32 && value <= MAX_FLOAT32)) fail('GI worker received an invalid field value');
      }
      for (let i = 0; i < grid.offsets!.length; i++) grid.offsets![i] = slot[at++];
      for (let i = 0; i < grid.visibility.length; i++) grid.visibility[i] = slot[at++];
      const source = core.sources[generation - 1];
      for (let i = 0; i < source.length; i++) source[i] = slot[at++];
      this.#hasField = generation;
    }

    const words = generation === 0 ? solveWords(this.#bounces, schedule !== null) : GATHER_WORDS;
    const size = REPLY_HEADER + count * words;
    const reply = slot.length >= size ? slot as Float64Array<ArrayBuffer> : new Float64Array(size);
    reply[0] = sequence;
    reply[2] = count;
    core.takeRays();
    for (let i = 0; i < count; i++) {
      const p = this.#probes[i], at = REPLY_HEADER + i * words;
      reply[at] = p;
      if (generation === 0) {
        core.solve(p);
        for (let k = 0; k < 18; k++) reply[at + 1 + k] = grid.irradiance[p * 18 + k];
        for (let k = 0; k < 12; k++) reply[at + 19 + k] = grid.visibility[p * 12 + k];
        for (let k = 0; k < 3; k++) reply[at + 31 + k] = grid.offsets![p * 3 + k];
        let w = at + 34;
        if (this.#bounces > 0) {
          for (let k = 0; k < 18; k++) reply[w + k] = core.sources[0][p * 18 + k];
          w += 18;
        }
        if (schedule !== null) {
          schedule.save(p, reply, w);
          schedule.finish(p);
        }
      } else {
        core.gather(p, generation);
        const values = generation < this.#bounces ? core.sources[generation] : grid.irradiance;
        for (let k = 0; k < 18; k++) reply[at + 1 + k] = values[p * 18 + k];
      }
    }
    reply[1] = core.takeRays();
    return reply;
  }

  /** Replay the validated setter arguments in the same order as the main-thread producer. */
  change(slot: Float64Array): void {
    if (!(slot instanceof Float64Array) || slot.length !== CHANGE_WORDS) fail('GI worker received an invalid change');
    const producer = this.#core.producer, index = slot[1], vector = this.#vector;
    this.#hasField = 0;
    vector[0] = slot[2]; vector[1] = slot[3]; vector[2] = slot[4];
    switch (slot[0]) {
      case SET_TRANSFORM: {
        const rotation = this.#rotation;
        for (let k = 0; k < 4; k++) rotation[k] = slot[6 + k];
        producer.setMeshTransform(index, vector, slot[5] === 1 ? rotation : undefined);
        break;
      }
      case SET_LIGHT: {
        const point = slot[2] === 0, position = [slot[3], slot[4], slot[5]];
        const common = { intensity: slot[6], color: [slot[7], slot[8], slot[9]] };
        const range = slot[10];
        const light: DiffuseGiLight = point
          ? { kind: 'point', position, ...common, ...(Number.isNaN(range) ? {} : { range }) }
          : { kind: 'directional', direction: position, ...common };
        producer.setLight(index, light);
        break;
      }
      case SET_SKY:
        if (index === 3) producer.setSky(vector);
        else if (index === 18) {
          for (let i = 0; i < 18; i++) this.#sky[i] = slot[2 + i];
          producer.setSky(this.#sky);
        } else fail('GI worker received an invalid change');
        break;
      case SET_EMISSION:
        producer.setMeshEmission(index, vector);
        break;
      default:
        fail('GI worker received an unknown scene change');
    }
  }
}

const dedicated = (globalThis as { DedicatedWorkerGlobalScope?: new () => object }).DedicatedWorkerGlobalScope;
if (typeof dedicated === 'function' && globalThis instanceof dedicated) {
  serveDiffuseGi(globalThis as unknown as DiffuseGiWorkerScope);
}
