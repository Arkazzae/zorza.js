// Emissive hits: a mesh's emission is outgoing radiance added at every hit on its front (or, double-sided, either)
// side. One glowing face of a black cube checks it against the view factor, and changing it re-queues only the probes
// with a ray that hit that mesh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';

/** Single-sided quads facing into the box [lo, hi], in the order −x, +x, −y, +y, −z, +z. */
function room(lo: readonly number[], hi: readonly number[], albedo: readonly number[]): DiffuseGiMesh[] {
  const faces: DiffuseGiMesh[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3;
    const corner = (i: number, j: number) => {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      return p;
    };
    faces.push({ positions: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)].flat(),
      indices: side ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3], albedo });
  }
  return faces;
}

/** Cosine-weighted share of the upper hemisphere a parallel rectangle covers, h above, one corner straight above. */
function corner(a: number, b: number, h: number): number {
  const A = a / h, B = b / h, rootA = Math.sqrt(1 + A * A), rootB = Math.sqrt(1 + B * B);
  return (A / rootA * Math.atan(B / rootA) + B / rootB * Math.atan(A / rootB)) / (2 * Math.PI);
}

const glow = [0.8, 0.6, 0.4];

test('a glowing ceiling over a black cube lights the +Y lobe by its view factor', () => {
  const cube: DiffuseGiOptions = {
    bounds: { min: [-0.25, -0.25, -0.25], max: [0.25, 0.25, 0.25] }, size: [2, 2, 2], maxRayDistance: 4,
    raysPerProbe: 1024, meshes: room([-1, -1, -1], [1, 1, 1], [0, 0, 0]), lights: [],
  };
  const glowing = { ...cube, meshes: cube.meshes.map((mesh, i) => (i === 3 ? { ...mesh, emission: glow } : mesh)) };
  const gi = createDiffuseGi(cube);
  gi.bake();
  gi.setMeshEmission(3, glow);
  assert.equal(gi.pendingProbes, 8);
  while (gi.pendingProbes) gi.update(3);
  const grid = gi.grid;
  assert.deepEqual(grid, createDiffuseGi(glowing).bake());
  for (let p = 0; p < 8; p++) {
    const x = p & 1 ? 0.25 : -0.25, y = p & 2 ? 0.25 : -0.25, z = p & 4 ? 0.25 : -0.25, h = 1 - y;
    const view = corner(1 - x, 1 - z, h) + corner(1 + x, 1 - z, h) + corner(1 - x, 1 + z, h) + corner(1 + x, 1 + z, h);
    for (let c = 0; c < 3; c++) {
      const solved = grid.irradiance[p * 18 + 6 + c], expected = glow[c] * view;
      assert.ok(Math.abs(solved - expected) <= 0.03 * expected, `probe ${p} channel ${c}: ${solved} against ${expected}`);
      // No downward ray reaches the ceiling.
      assert.equal(grid.irradiance[p * 18 + 9 + c], 0);
    }
  }
});

test('a changed emission re-queues only the probes that hit the mesh, and bounces follow it', () => {
  // Two closed rooms 1.625 apart, probes every 0.8 along x: room A's ceiling (mesh 3) changes; room B's probes, and the
  // gap's, have no ray that reaches it.
  const scene: DiffuseGiOptions = {
    bounds: { min: [-1, -1, -1], max: [4.6, 1, 1] }, size: [8, 3, 3], maxRayDistance: 6, raysPerProbe: 64,
    meshes: [...room([-1, -1, -1], [1, 1, 1], [0.6, 0.6, 0.6]), ...room([2.625, -1, -1], [4.625, 1, 1], [0.6, 0.6, 0.6])],
    lights: [{ kind: 'point', position: [3.6, 0.3, 0.1], intensity: 4 }], bounces: 1,
  };
  for (const stale of ['keep', 'dark'] as const) {
    const gi = createDynamicDiffuseGi({ ...scene, stale });
    gi.bake();
    gi.setMeshEmission(3, [0, 0, 0]);
    assert.equal(gi.pendingProbes, 0);
    assert.throws(() => gi.setMeshEmission(3, [1, -1, 0]), /GI emission contains an invalid component/);
    assert.throws(() => gi.setMeshEmission(3, [1, 1]), /GI emission must have three components/);
    assert.throws(() => gi.setMeshEmission(12, [1, 1, 1]), /GI mesh index is outside the scene/);
    gi.setMeshEmission(3, glow);
    const stalled = [...Array(72).keys()].filter(p => !gi.isProbeValid(p));
    assert.deepEqual(stalled, [...Array(72).keys()].filter(p => p % 8 <= 2));
    while (gi.pendingProbes) gi.update(8);
    const meshes = scene.meshes.map((mesh, i) => (i === 3 ? { ...mesh, emission: glow } : mesh));
    assert.deepEqual(gi.grid, createDiffuseGi({ ...scene, meshes }).bake());
  }
});
