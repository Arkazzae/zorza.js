// The vertex streams of hooks in an editable scene as edits leave them (RFC 22 with the streams of RFC 20 rung 1,
// hook-streams.ts). A stream runs beside a vertex buffer: on WebGPU one beside each arena page, so that a mesh an edit
// writes into a page finds its attributes at the base vertex it finds its vertices at. A stream for a page is made when
// the first mesh with the hook's attributes is written there, and goes with the page. The stream's layout and its
// pipelines are the hook's, never the mesh's, so an added mesh needs no shader the hook's variants do not have.

import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { ArenaPool, ArenaRange } from './arena-pages.ts';
import type { HookDrawStreams } from './draw-list.ts';
import type { HookDef } from './hook-core.ts';
import { hookMeshProblem, writeHookVertices } from './hook-streams.ts';
import { strideOf } from './vertex-layout.ts';

type Slots = (GPUBuffer | null)[];

/** What a prepare writes into the streams: its own copy of the arrays, the buffers it made and the bytes it wrote. */
export interface PreparedHookStreams {
  readonly draw: HookDrawStreams;
  readonly made: Set<object>;
  bytes: number;
}

/** A copy of the scene's stream arrays for a prepare to fill; hooks that share a stream still share it. */
export function prepareHookStreams(live: HookDrawStreams | undefined): PreparedHookStreams | null {
  if (live === undefined) return null;
  const copies = new Map<readonly (GPUBuffer | null)[], Slots>();
  const byHook = live.byHook.map((slots) => {
    let copy = copies.get(slots!);
    if (copy === undefined) copies.set(slots!, copy = [...slots!]);
    return copy;
  });
  return { draw: { customHook: live.customHook, byHook }, made: new Set(), bytes: 0 };
}

/**
 * Writes what each hook reads of `mesh`, whose vertices are at `vertex` of a page of `pool`, into the stream of that
 * page, made in `mem` if the page has none yet. Page 0 is all in use, so no range of an edit's lies there.
 */
export function writePageStreams(
  device: GPUDevice, mem: GpuMemory, state: PreparedHookStreams, hooks: readonly (HookDef | null)[],
  mesh: MeshDesc, layout: number, pool: ArenaPool, vertex: ArenaRange,
): void {
  const slot = vertex.page * 2 + layout, stride = strideOf(mesh.layout), done = new Set<Slots>();
  state.draw.byHook.forEach((readonlySlots, id) => {
    const slots = readonlySlots as Slots, def = hooks[id]!;
    if (done.has(slots) || hookMeshProblem(mesh, def) !== null) return;
    done.add(slots);
    let buffer = slots[slot];
    if (buffer === null || buffer === undefined) {
      const size = pool.pages[vertex.page]!.size / stride * def.attributeStride;
      buffer = slots[slot] = createBuffer(device, mem, `hook ${def.name} stream page${vertex.page}.${layout}`, size, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      state.made.add(buffer);
    }
    const bytes = new Uint8Array(mesh.vertexCount * def.attributeStride);
    writeHookVertices(bytes, 0, def, mesh, 0, mesh.vertexCount);
    device.queue.writeBuffer(buffer, vertex.offset / stride * def.attributeStride, bytes);
    state.bytes += bytes.byteLength;
  });
}

/** Puts a prepare's streams into the arrays every draw of the scene binds from. */
export function publishHookStreams(live: HookDrawStreams | undefined, prepared: PreparedHookStreams | null): void {
  live?.byHook.forEach((slots, id) => {
    const from = prepared!.draw.byHook[id]!;
    for (let k = 0; k < from.length; k++) (slots as Slots)[k] = from[k] ?? null;
  });
}

/** Frees the streams beside a page that goes. */
export function releasePageStreams(mem: GpuMemory, live: HookDrawStreams | undefined, slot: number): void {
  live?.byHook.forEach((slots) => {
    release(mem, (slots as Slots)[slot] ?? null);
    (slots as Slots)[slot] = null;
  });
}
