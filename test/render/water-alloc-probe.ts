// Run by water.test.ts in a process of its own: writing every field of a Water allocates nothing, on its own and bound
// to a scene, with the frame that uploads the changed block. The numbers are heap numbers already (arrays of generic
// elements), as a game's are; the vector values are kept arrays, since an array literal is the caller's allocation.
import { createEngine, createWater, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { installFakeWebGpu } from './fakes.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const n = generic(Array.from({ length: 16 }, (_, i) => 0.05 + i * 0.0625));
const boxes = Array.from({ length: 16 }, (_, i) => [-4 - i * 0.25, -1, 4, 8 + i * 0.5] as const);
const triples = Array.from({ length: 16 }, (_, i) => [0.5 + i * 0.01, 0.25, i * 0.125] as const);
const strings = Array.from({ length: 16 }, (_, i) => `#${(i * 0x0f0f0f).toString(16).padStart(6, '0').slice(-6)}`);

function writeAll(lake: ReturnType<typeof createWater>, k: number): void {
  lake.height = n[k];
  lake.waves = n[(k + 1) & 15];
  lake.reach = 1 + n[(k + 2) & 15];
  lake.foam = n[(k + 3) & 15];
  lake.refraction = n[(k + 4) & 15];
  lake.reflectance = n[(k + 5) & 15];
  lake.bounds = boxes[k];
  lake.absorption = triples[k];
  if (k & 1) lake.sky = triples[(k + 7) & 15];
  else lake.sky = strings[k];
}

const loose = createWater({ bounds: [-4, -1, 4, 8] });
await checkExactHeap('fields of a water without a scene', (frames) => {
  for (let i = 0; i < frames; i++) writeAll(loose, i & 15);
});

const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas);
const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 2, 1] });
const lake = createWater({ bounds: [-4, -1, 4, 8] });
const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }], water: lake });
const camera = engine.createCamera();
lookAt(camera, 0, 3, 5, 0, 0, 0);
let time = 0;
await checkExactHeap('fields of a water in a scene, and the frame that uploads them', (frames) => {
  for (let i = 0; i < frames; i++) {
    writeAll(lake, i & 15);
    engine.frame(scene, camera, time += 16);
  }
});
engine.destroy();
fake.restore();
