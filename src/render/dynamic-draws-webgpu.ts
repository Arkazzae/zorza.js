// The WebGPU half of dynamic-draws.ts: the set's stores as storage buffers, the draw groups (group 2) that bind them
// with the joints and the morph blocks, and createDynamicSet, which makes a set on them. Apart from dynamic-draws.ts,
// which both backends load (the set itself, spawn, prepare and the CPU copies), so a WebGL 2 start does not download
// them (tools/check-architecture.ts); the WebGL 2 stores are gl/dynamic-tables.ts.

import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, replaceBuffer } from '../gpu/resources-webgpu.ts';
import {
  createDynamicSetOn, STORE_RECORDS, STORE_TRANSFORMS, type DynamicSet, type StretchSource, type WebGpuDynamicStores,
} from './dynamic-draws.ts';
import type { FeatureTable } from './forward-variants.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import type { MorphMeshes } from './morph.ts';
// morph.ts's functions: a set has blocks (set.morph) only in a scene that loaded it.
import { morph } from './morph-load.ts';

function makeBindGroup(set: WebGpuDynamicStores): GPUBindGroup {
  if (set.morph !== null) set.morphBindGroup = makeMorphBindGroup(set);
  return set.device.createBindGroup({
    label: 'draw.dynamic', layout: set.layout,
    entries: [
      { binding: 0, resource: { buffer: set.recordBuffer } },
      { binding: 1, resource: { buffer: set.transformBuffer } },
      { binding: 2, resource: { buffer: set.jointBuffer } },
      { binding: 3, resource: { buffer: set.orderBuffer } },
    ],
  });
}

function makeMorphBindGroup(set: WebGpuDynamicStores): GPUBindGroup {
  set.morph!.replaced = false;
  return set.device.createBindGroup({
    label: 'draw.dynamic.morph', layout: set.morphLayout!,
    entries: [
      { binding: 0, resource: { buffer: set.recordBuffer } },
      { binding: 1, resource: { buffer: set.transformBuffer } },
      { binding: 2, resource: { buffer: set.jointBuffer } },
      { binding: 3, resource: { buffer: set.orderBuffer } },
      { binding: 4, resource: { buffer: set.morphDeltas! } },
      { binding: 5, resource: { buffer: set.morph!.store.buffer } },
    ],
  });
}

/**
 * Gives the set morph target blocks (a scene with morph targets, at build): `layout` is the morph variants'
 * group 2 (forward-pipelines.ts ensureMorphLayouts) and `mm` the scene's deltas. Load time.
 */
export function enableDynamicMorph(set: DynamicSet<WebGpuDynamicStores>, mm: MorphMeshes, layout: GPUBindGroupLayout): void {
  const g = set.stores;
  set.morph = g.morph = morph!.createDynamicMorph(mm, set.capacity, 16, bytes => morph!.createWebGpuMorphStore(g.device, g.mem, bytes));
  g.morphLayout = layout;
  g.morphDeltas = mm.buffer;
  g.morphBindGroup = makeMorphBindGroup(g);
}

const STORE_LABELS: readonly string[] = ['dynamic records', 'dynamic transforms', 'dynamic draw order'];
// GPUBufferUsage.STORAGE | COPY_DST | COPY_SRC (temporal antialiasing copies last frame's transforms, taa-frame.ts), as
// numbers: no WebGPU global at module load.
const STORE_USAGE = 0x80 | 0x8 | 0x4;

/**
 * The WebGPU stores of a new set: storage buffers of the first sizes, made in store order, and the draw group
 * binding them with `jointBuffer`.
 */
export function createWebGpuDynamicStores(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, jointBuffer: GPUBuffer, recordBytes: number, transformBytes: number, orderBytes: number,
): WebGpuDynamicStores {
  const buffers = [recordBytes, transformBytes, orderBytes].map((bytes, k) => createBuffer(device, mem, STORE_LABELS[k], bytes, STORE_USAGE));
  const g: WebGpuDynamicStores = {
    device, mem, layout, jointBuffer, recordBuffer: buffers[0], transformBuffer: buffers[1], orderBuffer: buffers[2],
    bindGroup: null as unknown as GPUBindGroup, morph: null, morphLayout: null, morphDeltas: null, morphBindGroup: null,
    morphGrown() { if (g.morph !== null) g.morphBindGroup = makeMorphBindGroup(g); },
    write(store, byteOffset, data, dataOffset, bytes) {
      g.device.queue.writeBuffer(store === STORE_RECORDS ? g.recordBuffer : store === STORE_TRANSFORMS ? g.transformBuffer : g.orderBuffer, byteOffset, data, dataOffset, bytes);
    },
    resize(store, bytes) {
      if (store === STORE_RECORDS) g.recordBuffer = replaceBuffer(g.device, g.mem, g.recordBuffer, STORE_LABELS[store], bytes, STORE_USAGE);
      else if (store === STORE_TRANSFORMS) g.transformBuffer = replaceBuffer(g.device, g.mem, g.transformBuffer, STORE_LABELS[store], bytes, STORE_USAGE);
      else g.orderBuffer = replaceBuffer(g.device, g.mem, g.orderBuffer, STORE_LABELS[store], bytes, STORE_USAGE);
    },
    rebind() {
      g.bindGroup = makeBindGroup(g);
    },
  };
  g.bindGroup = makeBindGroup(g);
  return g;
}

/**
 * `capacity` instances fit without growing (slot 0 is the null instance on top of them). At most
 * `maxInstances` can ever be alive (default: the larger of DEFAULT_MAX_INSTANCES and `capacity`);
 * it fixes the handle split, so a smaller maximum leaves more generation bits (see src/core/handle.ts).
 * `features` is the engine's feature word table (DynamicSet.features). `stretch` gives the set a stretch region
 * (a scene with stretch-capable meshes: their twin rows and the meshes SceneOptions.stretch lists). `reserved`: the
 * statics the renderer will spawn into the set (DynamicSet.reserved).
 */
export function createDynamicSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, jointBuffer: GPUBuffer, capacity: number, itemCapacity: number,
  maxInstances?: number, features: FeatureTable | null = null, stretch: StretchSource | null = null, reserved = 0,
  fields: InstanceFieldLayout | null = null,
): DynamicSet<WebGpuDynamicStores> {
  return createDynamicSetOn(
    (records, transforms, order) => createWebGpuDynamicStores(device, mem, layout, jointBuffer, records, transforms, order),
    capacity, itemCapacity, maxInstances, features, stretch, reserved, fields,
  );
}

/** Rebinds a reallocated joint buffer (the static world keeps its own identity joints). */
export function setDynamicJointBuffer(set: DynamicSet<WebGpuDynamicStores>, buffer: GPUBuffer): void {
  set.stores.jointBuffer = buffer;
  set.stores.rebind();
}
