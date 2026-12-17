// The grid must reach the floor, walls and ceiling or go slightly past them. Without a sky, the receiver reads zero
// outside the bounds, so a surface outside gets no light from the grid and reflects none in later bounces. The input
// is the first example of docs/guides/global-illumination.md, with its old inset bounds and with the bounds it uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { GridLookup } from '../../src/gi/lookup.ts';

const parts = [
  { geometry: box(6, 0.1, 6), position: [0, -0.05, 0], albedo: [0.7, 0.7, 0.7] },
  { geometry: box(0.1, 3, 5), position: [-2.5, 1.5, 0], albedo: [0.8, 0.08, 0.05] },
  { geometry: box(0.15, 1.1, 1), position: [-1.4, 1.05, 0.6], albedo: [0.06, 0.06, 0.06] },
] as const;
const options = (bounds: DiffuseGiOptions['bounds']): DiffuseGiOptions => ({
  bounds, size: [9, 5, 9], raysPerProbe: 64, maxRayDistance: 12,
  meshes: parts.map(part => ({ ...part.geometry, position: part.position, albedo: part.albedo })),
  lights: [{ kind: 'point', position: [-1.8, 2.2, 0.4], intensity: 22, range: 6 }],
});

/** The red, green and blue E/π the receiver reads at a point with a normal. */
function read(grid: ReturnType<ReturnType<typeof createDiffuseGi>['bake']>, point: readonly number[], normal: readonly number[]): number[] {
  const out = new Float64Array(4);
  new GridLookup(grid).sample(grid.irradiance, Float64Array.from([...point, ...normal, ...normal]), out);
  return [out[0], out[1], out[2]];
}

// The floor's top is at y = 0 and the red wall's face at x = −2.45.
const floor = [[0.5, 0, 0.5], [0, 1, 0]] as const, wall = [[-2.45, 1.2, 0], [1, 0, 0]] as const;

test('a grid inset from the floor and the wall gives them no light', () => {
  const grid = createDiffuseGi(options({ min: [-2.4, 0.05, -2.7], max: [2.4, 2.8, 2.7] })).bake();
  assert.deepEqual(read(grid, ...floor), [0, 0, 0]);
  assert.deepEqual(read(grid, ...wall), [0, 0, 0]);
});

test('the guide example bounds reach slightly past every surface, so the floor and the wall read light', () => {
  const grid = createDiffuseGi(options({ min: [-3.01, -0.01, -3.01], max: [3.01, 3.01, 3.01] })).bake();
  for (const [point, normal] of [floor, wall]) {
    const rgb = read(grid, point, normal);
    assert.ok(rgb.every(c => c > 0), `${point}: ${rgb}`);
  }
});
