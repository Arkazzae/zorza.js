// A moving double mesh whose records f32 moves past its authored box: the hit cache and the spatial schedule must
// treat it by the box the tracing core tests, or a cached solve parts from a fresh one. The slab is authored around
// x = 4097 and placed back by −4096, so f32 moves its −x face by 1.8e-4: it is authored just outside the room's +x
// wall and its records stand just inside it. Probes beside the wall then see the slab, not the wall.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { ProbeScene } from '../../src/gi/trace/probe.ts';

/** Single-sided quads facing into the box [lo, hi], one mesh per face. */
function room(lo: readonly number[], hi: readonly number[]): DiffuseGiMesh[] {
  const faces: DiffuseGiMesh[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3;
    const corner = (i: number, j: number) => {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      return p;
    };
    faces.push({ positions: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)].flat(),
      indices: side ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3], albedo: [0.5, 0.5, 0.5] });
  }
  return faces;
}

// The room's +x wall at 1 + 2^-13, which f32 holds. The slab's −x face is authored at 4097 + 3 · 2^-14 in its own
// space, 6.1e-5 behind the wall once placed; f32 rounds it to 4097, which stands 1.2e-4 in front of the wall.
const WALL = 1 + 2 ** -13, LEFT = 4097 + 3 * 2 ** -14, PLACED = [-4096, 0, 0], AWAY = [-4096, 0, 50];
const geometry = box(0.5, 1, 1);
const slab: DiffuseGiMesh = {
  positions: Array.from(geometry.positions, (value, i) => (i % 3 === 0 ? value + LEFT + 0.25 : value)),
  indices: Array.from(geometry.indices), albedo: [0.9, 0.1, 0.1], position: AWAY,
};
const walls = room([-1, -1, -1], [WALL, 1, 1]), SLAB = walls.length;
const scene = (position: readonly number[], bounces: number): DiffuseGiOptions => ({
  bounds: { min: [-0.6, -0.3, -0.3], max: [0.6, 0.3, 0.3] }, size: [3, 2, 2], maxRayDistance: 4, raysPerProbe: 64,
  meshes: [...walls, { ...slab, position }], lights: [{ kind: 'point', position: [0, 0.5, 0], intensity: 4 }], bounces,
});

test('the slab\'s records stand in front of the wall while its authored box stays behind it', () => {
  const input = { ...slab, position: PLACED }, scene = new ProbeScene([new DiffuseMesh(input)], [input]);
  assert.equal(scene.exact[0], 0);
  assert.equal(scene.bounds[0] + PLACED[0], 1, 'the records\' −x face, placed');
  assert.ok(Math.min(...Array.from(slab.positions).filter((_, i) => i % 3 === 0)) + PLACED[0] > WALL, 'the authored −x face, placed');
});

test('a moved double mesh that f32 rounds leaves cached and fresh solves equal bit for bit', () => {
  for (const [dynamic, bounces] of [[false, 0], [true, 0], [true, 1]] as const) {
    const label = `${dynamic ? 'spatial' : 'plain'} producer, ${bounces} bounces`;
    const options = scene(AWAY, bounces), gi = dynamic ? createDynamicDiffuseGi(options) : createDiffuseGi(options);
    const before = gi.bake().irradiance.slice();
    gi.setMeshTransform(SLAB, PLACED);
    while (gi.pendingProbes > 0) gi.update(4);
    const fresh = createDiffuseGi(scene(PLACED, bounces)).bake();
    assert.notDeepEqual(fresh.irradiance, before, `${label}: the slab changes what the probes see`);
    assert.deepEqual(gi.grid, fresh, label);
    // And back again, to the bake it started from.
    gi.setMeshTransform(SLAB, AWAY);
    while (gi.pendingProbes > 0) gi.update(4);
    assert.deepEqual(gi.grid.irradiance, before, `${label}, moved away again`);
  }
});
