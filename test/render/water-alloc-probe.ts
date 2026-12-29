// Run by water.test.ts in a process of its own: writing a water's numbers, starting rings and picking a view's waters
// allocate nothing. The numbers are heap numbers already (arrays of generic elements), as a game's are; the vector
// values are kept arrays, since an array literal is the caller's allocation, and a vector's frozen copy is the one the
// setter makes.
import { WaterSet } from '../../src/render/water.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const n = generic(Array.from({ length: 16 }, (_, i) => 0.05 + i * 0.0625));

const set = new WaterSet([
  { bounds: [-4, -1, 4, 8] },
  { bounds: [6, -1, 9, 8], mirror: { texture: 0, camera: { viewProj: new Float32Array(16).fill(0.5) } } },
], { depth: false });
const projection = mat4.perspectiveReverseZ(mat4.create(), 1, 1.5, 0.1);
const view = mat4.lookAt(mat4.create(), [0, 3, 5], [0, 0, 0], [0, 1, 0]);
const viewProj = mat4.mul(mat4.create(), projection, view);
const invViewProj = mat4.create();
mat4.invert(invViewProj, viewProj);
const camera = { planes: mat4.frustumPlanes(new Float32Array(24), viewProj), invViewProj, mask: -1 };
const times = generic(Array.from({ length: 1024 }, (_, i) => i / 60));
let time = 0;

function draw(frames: number): void {
  for (let i = 0; i < frames; i++) {
    const k = i & 15, water = set.list[i & 1];
    water.height = n[k];
    water.waves = n[(k + 1) & 15];
    water.reach = n[(k + 2) & 15];
    water.foam = n[(k + 3) & 15];
    water.refraction = n[(k + 4) & 15];
    water.reflectance = n[(k + 5) & 15];
    water.ripple(n[k], n[(k + 6) & 15], n[(k + 7) & 15]);
    set.select(camera, null, times[time++ & 1023]);
  }
}
draw(8_000);
await checkExactHeap('a water\'s numbers, its rings and a view\'s choice of waters', draw);
