// GPU times of passes on WebGPU (zorzajs/pass-times): the passes of a screen pass list, and the engine's passes of each
// view of a view list, whose renderers write no timestamps of their own. Fetched by that entry only; the renderer has
// no code for it beyond the frame hook (frame-hooks.ts).
//
// A frame's queries are resolved as the next renderFrame of the scene begins, which by then is after their submission:
// a query set keeps its values until they are written again. Each renderer (the engine's, and each view's) has a set of
// its own, so the views of a frame do not overwrite one another. Shadow and ambient passes write the engine's set
// whichever view draws them, so a view's are read from there. Measuring allocates what WebGPU's readback itself does,
// and one command buffer a view.

import { createMemory, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createQuerySet } from '../gpu/resources-webgpu.ts';
import type { PassTimingsState } from './pass-times-state.ts';
import { PASS_TIMERS } from './pass-timers.ts';
import type { PostChain } from './post-chain.ts';
import type { Renderer } from './renderer.ts';

const ENGINE = PASS_TIMERS.length;
const MAIN = PASS_TIMERS.indexOf('main'), OUTPUT = PASS_TIMERS.indexOf('output'), SHADOW = PASS_TIMERS.indexOf('shadow');
const BLOOM = PASS_TIMERS.indexOf('bloom'), DOF = PASS_TIMERS.indexOf('dof'), DEPTH = PASS_TIMERS.indexOf('depth');
const GLASS = PASS_TIMERS.indexOf('glass'), AMBIENT = PASS_TIMERS.indexOf('ambient');
/** resolveQuerySet writes at multiples of this. */
const ALIGN = 256;
const RING = 3;
/** Frames a renderer may go undrawn before its queries are freed: its view list is gone. */
const IDLE = 120;

interface Slot {
  readonly buffer: GPUBuffer;
  /** Which of the engine's passes, then the list's, ran in the frame read back. */
  readonly ran: Uint8Array;
  frame: number;
  busy: boolean;
  readonly mapped: () => void;
  readonly failed: () => void;
}

interface State {
  readonly r: Renderer;
  readonly mem: GpuMemory;
  readonly querySet: GPUQuerySet;
  readonly resolve: GPUBuffer;
  readonly slots: readonly Slot[];
  /** The list's passes drawn in the frame being encoded. */
  readonly ran: Uint8Array;
  readonly writes: readonly GPURenderPassTimestampWrites[];
  /** The newest sample, the engine's passes first. */
  readonly ms: Float64Array;
  sampled: number;
  drawn: number;
  /** A frame of it was encoded and not resolved yet. */
  pending: boolean;
}

export interface GpuPassTimes {
  /** Called as a frame of the scene begins with the renderer that draws it. */
  frame(r: Renderer): void;
  /** The list's passes' timestampWrites, for the chain (screen-chain.ts Chain.timing). */
  readonly pass: (index: number) => GPURenderPassTimestampWrites | undefined;
  release(): void;
}

export function createGpuPassTimes(root: Renderer, parent: GpuMemory, to: PassTimingsState): GpuPassTimes {
  const { device } = root, passes = to.names.length, count = ENGINE + passes;
  const own = Math.ceil((count * 16) / ALIGN) * ALIGN, bytes = own + 2 * ALIGN;
  const states = new Map<Renderer, State>(), sums = new Float64Array(count);
  // Frames of this scene: stats.frame counts those of the engine's other scenes too.
  let current: State | null = null, newest = 0, frames = 0, released = false;

  const writesOf = (querySet: GPUQuerySet, p: number): GPURenderPassTimestampWrites =>
    ({ querySet, beginningOfPassWriteIndex: p * 2, endOfPassWriteIndex: p * 2 + 1 });

  /** Points a view renderer's descriptors at `s`'s queries, or (null) takes them out again. */
  function wire(r: Renderer, s: State | null): void {
    const w = s?.writes, q = s?.querySet, f = r.fpass;
    f.desc.timestampWrites = w?.[MAIN];
    f.descA.timestampWrites = q === undefined ? undefined : { querySet: q, beginningOfPassWriteIndex: MAIN * 2, endOfPassWriteIndex: GLASS * 2 };
    f.descB.timestampWrites = q === undefined ? undefined : { querySet: q, beginningOfPassWriteIndex: GLASS * 2 + 1, endOfPassWriteIndex: MAIN * 2 + 1 };
    r.output.desc.timestampWrites = w?.[OUTPUT];
    const stamps = (p: number): NonNullable<PostChain['ts']>['bloom'] => ({
      begin: { querySet: q!, beginningOfPassWriteIndex: p * 2 }, end: { querySet: q!, endOfPassWriteIndex: p * 2 + 1 }, both: w![p],
    });
    (r.post as { ts: PostChain['ts'] }).ts = s === null ? null : { bloom: stamps(BLOOM), dof: stamps(DOF), depth: stamps(DEPTH) };
    // The post chain sets the bloom's slots only while it is timed (executePost), so what it set last is taken out here.
    if (s === null) {
      const { bloom, exposure } = r.post;
      if (bloom !== null) for (const desc of [...bloom.downDescs, ...bloom.upDescs]) desc.timestampWrites = undefined;
      if (exposure !== null) exposure.desc.timestampWrites = undefined;
    }
  }

  function publish(): void {
    sums.fill(0);
    for (const s of states.values()) {
      if (s.sampled < newest - 1) continue;
      // The single camera's engine passes are the engine timer's (stats.gpuMs); a view's are this module's.
      for (let p = 0; p < ENGINE; p++) sums[p] += s.r === root ? root.timer.ms[p] : s.ms[p];
      for (let p = ENGINE; p < count; p++) sums[p] += s.ms[p];
    }
    to.set(sums);
  }

  function make(r: Renderer): State {
    const mem = createMemory(parent), view = r !== root;
    const querySet = createQuerySet(device, mem, { label: 'pass times', type: 'timestamp', count: count * 2 });
    const state: State = {
      r, mem, querySet,
      resolve: createBuffer(device, mem, 'pass times resolve', bytes, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC),
      slots: Array.from({ length: RING }, (_, i): Slot => {
        const buffer = createBuffer(device, mem, `pass times readback ${i}`, bytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
        const slot: Slot = {
          buffer, ran: new Uint8Array(count), frame: 0, busy: false,
          mapped: () => {
            if (released || state.mem.released) return;
            // u64 nanoseconds as two u32 words; doubles keep 53 bits, enough for deltas.
            const words = new Uint32Array(buffer.getMappedRange());
            const span = (at: number): number => {
              const d = (words[at + 2] - words[at] + (words[at + 3] - words[at + 1]) * 4294967296) / 1e6;
              return d > 0 && d < 1000 ? d : 0;
            };
            for (let p = 0; p < count; p++) {
              const at = view && p === SHADOW ? own / 4 : view && p === AMBIENT ? (own + ALIGN) / 4 : p * 4;
              state.ms[p] = slot.ran[p] === 1 ? span(at) : 0;
            }
            buffer.unmap();
            slot.busy = false;
            state.sampled = slot.frame;
            if (slot.frame > newest) newest = slot.frame;
            publish();
          },
          failed: () => { slot.busy = false; },
        };
        return slot;
      }),
      ran: new Uint8Array(passes),
      writes: Array.from({ length: count }, (_, p) => writesOf(querySet, p)),
      ms: new Float64Array(count), sampled: 0, drawn: 0, pending: false,
    };
    if (r !== root) wire(r, state);
    states.set(r, state);
    return state;
  }

  /** Resolves and reads back the frame `s` encoded last; its submission is in the queue by now. */
  function collect(s: State): void {
    s.pending = false;
    let slot: Slot | undefined;
    for (let i = 0; i < RING; i++) if (!s.slots[i].busy) { slot = s.slots[i]; break; }
    if (slot === undefined) return;
    // The view's mask of what its frame ran (renderer.ts); the engine's own passes it reads from the engine timer.
    const mask = s.r === root ? 0 : s.r.timer.frameMask;
    for (let p = 0; p < ENGINE; p++) slot.ran[p] = (mask >>> p) & 1;
    for (let p = 0; p < passes; p++) slot.ran[ENGINE + p] = s.ran[p];
    slot.frame = s.drawn;
    const encoder = device.createCommandEncoder();
    encoder.resolveQuerySet(s.querySet, 0, count * 2, s.resolve, 0);
    if (slot.ran[SHADOW] === 1) encoder.resolveQuerySet(root.timer.querySet!, SHADOW * 2, 2, s.resolve, own);
    if (slot.ran[AMBIENT] === 1) encoder.resolveQuerySet(root.timer.querySet!, AMBIENT * 2, 2, s.resolve, own + ALIGN);
    encoder.copyBufferToBuffer(s.resolve, 0, slot.buffer, 0, bytes);
    device.queue.submit([encoder.finish()]);
    slot.busy = true;
    slot.buffer.mapAsync(GPUMapMode.READ).then(slot.mapped, slot.failed);
  }

  function drop(s: State): void {
    states.delete(s.r);
    if (s.r !== root) wire(s.r, null);
    releaseScope(s.mem);
  }

  return {
    frame(r) {
      if (released) return;
      if (current !== null && current.pending) collect(current);
      const s = states.get(r) ?? make(r);
      // A frame begins when its first view comes round again, or the single camera.
      if (s === current || s.drawn === frames) frames++;
      // The last view of the frame before is collected above; a view list made again leaves renderers behind.
      for (const other of states.values()) if (other !== s && frames - other.drawn > IDLE) drop(other);
      s.ran.fill(0);
      s.drawn = frames;
      s.pending = true;
      current = s;
    },
    pass(index) {
      if (current === null) return undefined;
      current.ran[index] = 1;
      return current.writes[ENGINE + index];
    },
    release() {
      if (released) return;
      released = true;
      current = null;
      for (const s of states.values()) drop(s);
    },
  };
}
