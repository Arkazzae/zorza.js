import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiffuseGi } from '../../src/gi/index.ts';

// A wall in the plane x = 1.2 facing +x, y from −1 to 1.1, with a probe on its top edge. f32 holds neither 1.2 nor 1.1,
// and the record's top corner is −1 + f32(f32(1.1) + 1), below f32(1.1): the rounded probe lies just outside the record.
const RAYS = 256, SKY = [1, 1, 1];

/** The lobes a black wall through the probe leaves of a uniform sky: the rays into x > 0 see it, the others the wall. */
function expected(): number[] {
  const golden = Math.PI * (3 - Math.sqrt(5)), lit = new Array(6).fill(0), all = new Array(6).fill(0);
  for (let i = 0; i < RAYS; i++) {
    const y = 1 - 2 * (i + 0.5) / RAYS, r = Math.sqrt(1 - y * y);
    const d = [r * Math.cos(i * golden), y, r * Math.sin(i * golden)];
    for (let a = 0; a < 3; a++) {
      const lobe = a * 2 + (d[a] >= 0 ? 0 : 1);
      all[lobe] += Math.abs(d[a]);
      if (d[0] > 0) lit[lobe] += Math.abs(d[a]);
    }
  }
  return lit.map((v, i) => v / all[i]);
}

for (const [name, store, round] of [
  ['double mesh, double probe', (v: number[]) => v, (v: number) => v],
  ['double mesh, f32 probe', (v: number[]) => v, Math.fround],
  ['float32 mesh, double probe', (v: number[]) => Float32Array.from(v), (v: number) => v],
] as const) {
  for (const y of [1.1, -1]) {
    test(`a probe on the edge y = ${y} of a wall f32 rounds lies on the wall: ${name}`, () => {
      const corners = [1.2, -1, -1, 1.2, 1.1, -1, 1.2, 1.1, 1, 1.2, -1, 1];
      const at = [round(1.2), round(y), 0] as [number, number, number];
      const grid = createDiffuseGi({
        bounds: { min: at, max: [at[0] + 1, at[1] + 1, 1] }, size: [2, 2, 2], raysPerProbe: RAYS, maxRayDistance: 8, sky: SKY, lights: [],
        meshes: [{ positions: store(corners), indices: [0, 1, 2, 0, 2, 3], albedo: [0, 0, 0] }],
      }).bake();
      const want = expected();
      assert.deepEqual(Array.from({ length: 6 }, (_, l) => grid.irradiance[l * 3].toFixed(6)), want.map(v => v.toFixed(6)));
    });
  }
}

test('a sweep that replays cached hits on such a face reads what a fresh bake reads', () => {
  const corners = [1.2, -1, -1, 1.2, 1.1, -1, 1.2, 1.1, 1, 1.2, -1, 1];
  const options = {
    bounds: { min: [1.2, 1.1, 0] as [number, number, number], max: [2.2, 2.1, 1] as [number, number, number] },
    size: [2, 2, 2] as [number, number, number], raysPerProbe: RAYS, maxRayDistance: 8, sky: SKY, lights: [],
    meshes: [{ positions: corners, indices: [0, 1, 2, 0, 2, 3], albedo: [0, 0, 0] }],
  };
  const producer = createDiffuseGi(options);
  producer.bake();
  // A sky change keeps every primary hit: the next sweep replays them.
  producer.setSky([2, 3, 4]);
  const replayed = Array.from(producer.bake().irradiance);
  assert.deepEqual(replayed, Array.from(createDiffuseGi({ ...options, sky: [2, 3, 4] }).bake().irradiance));
  assert.equal(replayed[3], 0);
});
