// Compute passes on WebGL 2, which has no compute shaders (zorzajs/compute): a pass with a CPU function runs it over
// the buffers' bytes in place of its dispatch, one with compat 'skip' does not run, and createCompute refuses the rest.
// A line set drawn from a buffer takes its bytes again after a pass wrote them. A frame allocates nothing here; the
// game's function decides what it allocates.

import { fail } from '../../core/assert.ts';
import { allocate, planCompute } from '../compute-plan.ts';
import { bufferLines, computeFront, lookup, passStates, writtenElements, type PassHandle } from '../compute-shared.ts';
import type { ComputeCpuIn, ComputeDesc, ComputeView, Compute } from '../compute-types.ts';
import type { LineSet } from '../line-pass.ts';
import type { GlBufferRecords, GlLineRenderer } from './lines.ts';

/** The handle but for remove, which createCompute adds, plus what it needs to do both ends. */
export interface GlCompute extends Omit<Compute, 'remove'> {
  /** Runs the frame passes, once per frame number: what the renderer calls (GlRenderScene.compute). */
  frame(frame: number): void;
  /** Removes the line sets drawn from the buffers. */
  free(): void;
}

interface Store {
  readonly view: ComputeView;
  readonly data: ArrayBuffer;
  /** The line sets drawn from the buffer. */
  readonly sets: GlBufferRecords[];
  /** A pass wrote it since the sets took it. */
  dirty: boolean;
}

interface Run {
  readonly state: PassHandle;
  readonly call: (c: ComputeCpuIn) => void;
  readonly input: { count: number; readonly params: ComputeCpuIn['params']; readonly buffers: ComputeCpuIn['buffers'] };
  readonly writes: readonly Store[];
}

/** Plans and refuses what WebGL 2 cannot run. */
export function createCpuCompute(desc: ComputeDesc, lines: GlLineRenderer | null, alive: (what: string) => void): GlCompute {
  const plan = planCompute(desc, null);
  for (const p of plan.passes.values()) {
    if (p.compat === 'refuse') fail(`compute pass ${p.name}: WebGL 2 has no compute shaders (compat: 'skip' leaves the pass out, or give a CPU function)`);
    // A CPU function sees buffers, not textures: it could not stand in for a pass that binds one.
    if (p.textures.length > 0 && p.compat !== 'skip') fail(`compute pass ${p.name}: binds a storage texture, which WebGL 2 cannot write or read in a pass; only compat: 'skip' takes it there`);
  }
  const states = passStates(plan, alive);
  const stores = new Map([...plan.buffers.values()].map((b): [string, Store] => {
    const data = allocate(`compute buffer ${b.name}`, b.bytes);
    new Uint8Array(data).set(new Uint8Array(b.data));
    const offsets = Object.fromEntries(Object.entries(b.layout.fields).map(([path, f]) => [path, f.offset / 4]));
    return [b.name, {
      data, sets: [], dirty: false,
      view: { count: b.layout.count, stride: b.layout.stride / 4, f32: new Float32Array(data), u32: new Uint32Array(data), i32: new Int32Array(data), offsets },
    }];
  }));
  const runs = new Map<string, Run>();
  for (const [name, state] of states) {
    const { pass, values } = state;
    if (typeof pass.compat !== 'function') continue;
    runs.set(name, {
      state, call: pass.compat,
      input: {
        count: 0,
        params: Object.fromEntries(pass.params.map((p) => [p.name, values.subarray(p.offset, p.offset + p.width)])),
        buffers: Object.fromEntries(pass.buffers.map((b) => [b.buffer.name, stores.get(b.buffer.name)!.view])),
      },
      writes: pass.buffers.filter((b) => b.access === 'read-write').map((b) => stores.get(b.buffer.name)!),
    });
  }
  // A group of repeats has its functions called in turn, as the dispatches are on WebGPU.
  const frame = plan.steps.flatMap((s) => {
    const group = s.passes.flatMap((p) => runs.get(p.name) ?? []);
    return Array.from({ length: s.times }, () => group).flat();
  });
  const storeList = [...stores.values()];

  const execute = (r: Run): void => {
    if (r.state.dispatch === 0) return;
    r.input.count = r.state.dispatch;
    try {
      r.call(r.input);
    } finally {
      // What it wrote before it threw is in the buffers, and the line sets drawn from them have to show it.
      for (let i = 0; i < r.writes.length; i++) r.writes[i].dirty = true;
    }
  };
  const flush = (): void => {
    for (let i = 0; i < storeList.length; i++) {
      const s = storeList[i];
      if (!s.dirty) continue;
      for (let k = 0; k < s.sets.length; k++) s.sets[k].upload?.();
      s.dirty = false;
    }
  };
  const drawn = new Set<LineSet>();
  let ran = -1;

  return {
    ...computeFront(plan, states),
    gpu: null,
    frame(number) {
      if (number === ran) return;
      ran = number;
      try {
        for (let i = 0; i < frame.length; i++) execute(frame[i]);
      } finally {
        flush();
      }
    },
    run(name) {
      alive('compute.run');
      lookup(states, name, 'pass');
      const r = runs.get(name);
      if (r === undefined) return;
      try {
        execute(r);
      } finally {
        flush();
      }
    },
    write(name, data, first = 0) {
      alive('compute.write');
      const { bytes, offset } = writtenElements(lookup(plan.buffers, name, 'buffer'), data, first);
      const store = stores.get(name)!;
      new Uint8Array(store.data).set(bytes, offset);
      store.dirty = true;
      flush();
    },
    read(name) {
      alive('compute.read');
      return Promise.resolve(lookup(stores, name, 'buffer').data.slice(0));
    },
    lines(name, options) {
      alive('compute.lines');
      if (lines === null) fail('compute.lines: the scene was created without SceneOptions.lines');
      const set = bufferLines(lookup(plan.buffers, name, 'buffer'), options);
      const store = stores.get(name)!;
      const records: GlBufferRecords = { data: store.view.f32, count: set.count, blend: set.blend };
      const made = lines.ops.createGlLineSet(lines, set.desc, set.options, records);
      store.sets.push(records);
      const remove = made.remove.bind(made);
      made.remove = () => {
        const i = store.sets.indexOf(records);
        if (i >= 0) store.sets.splice(i, 1);
        drawn.delete(made);
        remove();
      };
      drawn.add(made);
      return made;
    },
    free() {
      for (const set of [...drawn]) set.remove();
    },
  };
}
