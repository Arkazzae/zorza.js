// Probes inside closed geometry (G2 fix 5). A probe whose rays mostly reach the inside of single-sided meshes moves
// along its nearest back-face hit to just past that face, by at most 0.45 of a probe spacing per axis, and the
// receiver reads its visibility from there. A probe it cannot move out publishes zero moments, and the receiver
// leaves it out of the interpolation and of the weight floor. Before, a layer of probes just inside a wall passed the
// front-side fade and the lobe-averaged visibility test and darkened the wall's face by 94%. Leaving them out alone
// still darkened the foot of the wall by 67% beside a crate, which the next layer of probes sees from close by.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiGrid, type DiffuseGiMesh, type DiffuseGiOptions, type DiffuseGiVec3 } from '../../src/gi/index.ts';
import { GridLookup } from '../../src/gi/lookup.ts';

/** A closed, single-sided box with outward faces. */
function box(lo: readonly number[], hi: readonly number[], albedo: readonly number[]): DiffuseGiMesh {
  const positions: number[] = [], indices: number[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3, b = positions.length / 3;
    for (const [i, j] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      positions.push(...p);
    }
    indices.push(...(side ? [b, b + 1, b + 2, b, b + 2, b + 3] : [b, b + 2, b + 1, b, b + 3, b + 2]));
  }
  return { positions, indices, albedo };
}

// Probes every 0.5 from x = −1. A wall 0.3 thick with its +x face at `face`; one probe sits in the crate. A sky, a
// lamp on the +x side and a low sun light the scene.
const crate = box([0.7, 0, -0.3], [1.3, 0.6, 0.3], [0.5, 0.4, 0.3]);
const floor: DiffuseGiMesh = { positions: [-3, 0, -3, -3, 0, 3, 3, 0, 3, 3, 0, -3], indices: [0, 1, 2, 0, 2, 3], albedo: [0.6, 0.6, 0.6] };
const room = (face: number): DiffuseGiOptions => ({
  bounds: { min: [-1, 0.25, -1], max: [1, 1.25, 1] }, size: [5, 3, 5], maxRayDistance: 6, raysPerProbe: 128,
  meshes: [floor, box([face - 0.3, 0, -1.2], [face, 1.6, 1.2], [0.7, 0.7, 0.7]), crate], sky: [0.3, 0.35, 0.45],
  lights: [{ kind: 'point', position: [0.8, 1.2, 0.6], intensity: 4 }, { kind: 'directional', direction: [-0.4, -1, 0.2], intensity: 1.5 }],
});
const coordinate = (p: number): DiffuseGiVec3 => [-1 + 0.5 * (p % 5), 0.25 + 0.5 * (Math.floor(p / 5) % 3), -1 + 0.5 * Math.floor(p / 15)];
const luminance = (v: ArrayLike<number>) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];

/** Relative luminance errors of the wall's face, read through the grid, against a probe 0.01 off it at 1,024 rays. */
function faceErrors(face: number): number[] {
  const scene = room(face), grid = createDiffuseGi(scene).bake(), lookup = new GridLookup(grid), out = new Float64Array(4);
  const errors: number[] = [];
  for (const y of [0.3, 0.5, 0.7, 0.9, 1.1]) for (const z of [-0.9, -0.6, -0.3, 0, 0.3, 0.6, 0.9]) {
    lookup.sample(grid.irradiance, Float64Array.from([face, y, z, 1, 0, 0, 1, 0, 0]), out);
    const at: DiffuseGiVec3 = [face + 0.01, y, z];
    const reference = createDiffuseGi({ ...scene, bounds: { min: at, max: [at[0] + 1e-3, y + 1e-3, z + 1e-3] }, size: [2, 2, 2],
      raysPerProbe: 1024 }).bake().irradiance;
    errors.push(Math.abs(luminance(out) / luminance(reference) - 1));
  }
  return errors;
}

test('probes just inside a wall move out past its face, and one deep in a crate stays out of the interpolation', () => {
  const grid = createDiffuseGi(room(0.02)).bake(), offsets = grid.offsets!;
  for (let p = 0; p < 75; p++) {
    const [x, y, z] = coordinate(p), moments = grid.visibility.subarray(p * 12, p * 12 + 12);
    const move = [offsets[p * 3], offsets[p * 3 + 1], offsets[p * 3 + 2]];
    if (x > 0.7 && x < 1.3 && y < 0.6 && Math.abs(z) < 0.3) {
      // 0.3 from every side of the crate: further than 0.45 of a spacing allows.
      assert.deepEqual([...moments], new Array(12).fill(0), `probe ${p}`);
    } else if (x === 0) {
      // 0.02 inside the wall's face: moved out along x, past the face, by no more than 0.45 of a spacing.
      assert.ok(move[0] > 0.02 && move[0] <= 0.225 && Math.abs(move[1]) <= 0.225 && Math.abs(move[2]) <= 0.225, `probe ${p}: ${move}`);
      assert.ok(moments.every(v => v > 0), `probe ${p}`);
    } else {
      assert.deepEqual(move, [0, 0, 0], `probe ${p}`);
      assert.ok(moments.every(v => v > 0), `probe ${p}`);
    }
  }
});

test('the face of a wall with probes just inside it reads as well as with probes just outside it, beside a crate', () => {
  const inside = faceErrors(0.02), outside = faceErrors(-0.02);
  const mean = (e: number[]) => e.reduce((a, b) => a + b, 0) / e.length;
  // With the layer outside the face the grid is within 1.7% on average and 5.5% at worst; with the layer inside,
  // 1.8% and 4.4%. Leaving the inside probes out without moving them gave 7.9% and 67%; before, 94% at worst.
  assert.ok(mean(inside) < mean(outside) + 0.005, `${mean(inside)} against ${mean(outside)}`);
  assert.ok(Math.max(...inside) < Math.max(...outside) + 0.01, `${Math.max(...inside)} against ${Math.max(...outside)}`);
});

const same = (actual: DiffuseGiGrid, expected: DiffuseGiGrid, label: string) => {
  assert.deepEqual(actual.irradiance, expected.irradiance, `${label}: irradiance`);
  assert.deepEqual(actual.visibility, expected.visibility, `${label}: visibility`);
  assert.deepEqual(actual.offsets, expected.offsets, `${label}: offsets`);
};

test('a probe a crate moves onto turns inactive, and back, as a fresh bake does', () => {
  const scene = room(0.02), gi = createDynamicDiffuseGi(scene), probe = 3 + 5 * (0 + 3 * 2);
  gi.bake();
  assert.ok(gi.grid.visibility[probe * 12 + 1] > 0);
  // The crate's centre moves onto the probe at (0.5, 0.25, 0), 0.25 above its floor: too deep to move out.
  gi.setMeshTransform(2, [-0.5, 0, 0]);
  while (gi.pendingProbes) gi.update(8);
  assert.deepEqual(gi.grid.visibility.subarray(probe * 12, probe * 12 + 12), new Float32Array(12));
  same(gi.grid, createDiffuseGi({ ...scene, meshes: [scene.meshes[0], scene.meshes[1], { ...crate, position: [-0.5, 0, 0] }] }).bake(), 'moved');
  gi.setMeshTransform(2, [0, 0, 0]);
  while (gi.pendingProbes) gi.update(8);
  assert.ok(gi.grid.visibility[probe * 12 + 1] > 0);
  same(gi.grid, createDiffuseGi(scene).bake(), 'back');
});

test('a probe a crate moves over moves out of it, follows it and returns, as a fresh bake does, with bounces', () => {
  // The crate's −x face 0.04, then 0.07, past the probe at (0.5, 0.75, 0), then away from it.
  const block = box([0, 0.5, -0.2], [0.4, 1, 0.2], [0.5, 0.4, 0.3]);
  const scene: DiffuseGiOptions = { ...room(0.02), bounces: 1, meshes: [floor, room(0.02).meshes[1], { ...block, position: [0.46, 0, 0] }] };
  const probe = 3 + 5 * (1 + 3 * 2), poses: DiffuseGiVec3[] = [[0.43, 0, 0], [0.6, 0, 0], [0.46, 0, 0]];
  const dynamic = createDynamicDiffuseGi(scene), plain = createDiffuseGi(scene);
  dynamic.bake(); plain.bake();
  const moves: number[] = [dynamic.grid.offsets![probe * 3]];
  for (const position of poses) {
    dynamic.setMeshTransform(2, position);
    while (dynamic.pendingProbes) dynamic.update(8);
    plain.setMeshTransform(2, position);
    const fresh = createDiffuseGi({ ...scene, meshes: [scene.meshes[0], scene.meshes[1], { ...block, position }] }).bake();
    same(dynamic.grid, fresh, `dynamic at ${position}`);
    same(plain.bake(), fresh, `plain at ${position}`);
    moves.push(dynamic.grid.offsets![probe * 3]);
  }
  // Moved toward −x past the crate's face, further when it sits deeper, at its lattice point once the crate is gone.
  assert.ok(moves[0] < -0.04 && moves[1] < moves[0] && moves[2] === 0 && moves[3] === moves[0], `${moves}`);
});
