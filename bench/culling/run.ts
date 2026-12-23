// CPU cost of culling, flat loop against hierarchy (src/render/cull-tree.ts): static chunks as WebGPU culls them and
// static instances as WebGL 2 prepares them, at 1k, 10k and 100k, under a camera that sees most of the scene and one
// that sees little of it. No GPU: the instance path's writeBuffer does nothing, so its time is culling and draw-list
// building alone. It is where the thresholds of static-merge.ts CULL_HIERARCHY come from. `node bench/culling/run.ts`.

import { ChunkTree, InstanceGroups } from '../../src/render/cull-tree.ts';
import { cullChunks, type StaticWorld } from '../../src/render/static-world.ts';
import { markDirty, prepareDynamic, spawnDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { writeTransform } from '../../src/render/instance-layout.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import type { MaterialSet } from '../../src/render/materials.ts';

(globalThis as Record<string, unknown>).GPUBufferUsage ??= { COPY_DST: 8, STORAGE: 128 };

/** A device whose buffers are labels and whose writes do nothing. */
const device = { createBuffer: () => ({ destroy() {} }), createBindGroup: () => ({}), queue: { writeBuffer() {} } } as unknown as GPUDevice;

/** Three one-submesh meshes with unit bounding spheres and two materials, what a spawn and the cull read. */
const arena = {
  submeshCount: new Uint16Array([1, 1, 1]), firstGeometry: new Uint32Array([0, 1, 2]),
  geometry: {
    count: 3, material: new Uint32Array([0, 0, 1]), layout: new Uint8Array(3), indexCount: new Uint32Array([36, 36, 36]),
    features: new Uint32Array(3), morph: new Uint8Array(3), vertexSlot: new Uint16Array(3), indexSlot: new Uint16Array(3),
  },
  meshInfo: new Float32Array(36).fill(1), cullRadius: new Float32Array([1, 1, 1]), uploaded: new Uint8Array([1, 1, 1]), meshLayout: new Uint8Array(3),
} as unknown as MeshArena<GPUBuffer>;
const materials = {
  alphaOf: new Uint8Array(2), doubleSidedOf: new Uint8Array(2), featuresOf: new Uint32Array(2), bindGroupOf: new Uint16Array([0, 1]), bindGroups: [{}, {}],
  uvFold: new Uint8Array(2), uv: new Float32Array(8), uvBakeOf: new Uint16Array(2), names: ['a', 'b'],
} as unknown as MaterialSet<GPUBuffer, GPUBindGroup>;

const COUNTS = [256, 1000, 2000, 4000, 10_000, 100_000];

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** Cameras over a square field of side `side`: from far above, seeing nearly all of it, and at eye height in it. */
function cameras(side: number): Record<string, Camera> {
  const above = createCamera(1.2);
  lookAt(above, 0, side * 1.2, side * 0.2, 0, 0, 0);
  updateCamera(above, 16 / 9);
  const half = createCamera(1.2);
  lookAt(half, 0, side * 0.15, 0, 0, 0, -side * 0.2);
  updateCamera(half, 16 / 9);
  const inside = createCamera(0.6);
  lookAt(inside, side * 0.45, 2, 0, side * 0.5, 2, 0);
  updateCamera(inside, 16 / 9);
  return { visible: above, part: half, hidden: inside };
}

/** Microseconds per call of fn: the best of 7 batches of about 20 ms each. */
function time(fn: () => void): number {
  for (let i = 0; i < 20; i++) fn();
  let n = 1;
  for (;;) {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn();
    if (performance.now() - t > 10) break;
    n *= 2;
  }
  let best = Infinity;
  for (let b = 0; b < 7; b++) {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn();
    best = Math.min(best, (performance.now() - t) / n);
  }
  return best * 1000;
}

const row = (name: string, count: number, view: string, kept: number, flat: number, tree: number): void => {
  console.log(`${name.padEnd(10)} ${String(count).padStart(7)} ${view.padEnd(8)} kept ${(100 * kept / count).toFixed(0).padStart(3)} %  `
    + `flat ${flat.toFixed(1).padStart(8)} us  tree ${tree.toFixed(1).padStart(8)} us  ${(flat / tree).toFixed(2)}x`);
};

for (const count of COUNTS) {
  // Chunks of 16 m on a square grid.
  const per = Math.ceil(Math.sqrt(count)), side = per * 16;
  const boxes = new Float32Array(count * 6), random = rng(count);
  for (let c = 0; c < count; c++) {
    const x = (c % per) * 16 - side / 2, z = ((c / per) | 0) * 16 - side / 2;
    boxes.set([x, 0, z, x + 16, 1 + random() * 8, z + 16], c * 6);
  }
  const flat = { tree: null, chunkCount: count, chunkAabb: boxes } as unknown as StaticWorld;
  const tree = { ...flat, tree: new ChunkTree(boxes, count) } as StaticWorld;
  const out = new Int32Array(count);
  for (const [view, camera] of Object.entries(cameras(side))) {
    const planes = camera.planes;
    const kept = cullChunks(flat, planes, out);
    row('chunks', count, view, kept, time(() => cullChunks(flat, planes, out)), time(() => cullChunks(tree, planes, out)));
  }
}

for (const count of COUNTS) {
  // Instances of two materials scattered in the same square, spawned in an order with no spatial sense.
  const side = Math.ceil(Math.sqrt(count)) * 4;
  const make = () => {
    const random = rng(count);
    const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, count + 1, count + 1);
    for (let i = 0; i < count; i++) {
      const slot = spawnDynamic(set, arena, materials, Math.floor(random() * 3));
      set.staticSlot[slot] = 1;
      writeTransform(set.transforms, slot, (random() - 0.5) * side, 0, (random() - 0.5) * side, 0, 0, 0, 1, 1);
      markDirty(set, slot);
    }
    return set;
  };
  const flat = make(), tree = make();
  tree.groups = new InstanceGroups(tree);
  // `share` 1 sends every view through the groups; the default leaves views that keep much to the flat loop.
  const chosen = make();
  chosen.groups = new InstanceGroups(chosen);
  tree.groups.share = 1;
  for (const [view, camera] of Object.entries(cameras(side))) {
    const planes = camera.planes;
    const frame = (set: typeof flat) => () => prepareDynamic(set, arena, planes, 0, 0, 0);
    frame(flat)(); frame(tree)(); frame(chosen)();
    const base = time(frame(flat));
    row('instances', count, view, flat.visibleItems, base, time(frame(tree)));
    row('chosen', count, view, flat.visibleItems, base, time(frame(chosen)));
  }
}
