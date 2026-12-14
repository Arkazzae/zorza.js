// The CPU twin of the irradiance-grid receiver against values worked out by hand from the shader's formulas
// (shaders/irradiance-grid.wgsl.ts): lobe selection, trilinear weights, the front-side fade, the 1/8 weight floor,
// Chebyshev visibility, the bounds test, and for a grid that holds the sky the share of the ambient it replaces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GridLookup } from '../../src/gi/lookup.ts';
import type { DiffuseGiGrid } from '../../src/gi/types.ts';

/** A 2 × 2 × 2 grid over [0, 2]³ (spacing 2) whose probes all see far: mean and second moment 1 in every lobe. */
function grid(lobes: (probe: number, lobe: number) => readonly number[]): DiffuseGiGrid {
  const irradiance = new Float32Array(8 * 18);
  for (let p = 0; p < 8; p++) for (let l = 0; l < 6; l++) irradiance.set(lobes(p, l), p * 18 + l * 3);
  return { bounds: { min: [0, 0, 0], max: [2, 2, 2] }, size: [2, 2, 2], irradiance,
    visibility: new Float32Array(8 * 12).fill(1), maxRayDistance: 4 };
}

/** E/π and, fourth, the share of the ambient the grid replaces. */
function sample(field: DiffuseGiGrid, point: readonly number[], normal: readonly number[], geometric = normal): number[] {
  const out = new Float64Array(4);
  new GridLookup(field).sample(field.irradiance, Float64Array.from([...point, ...normal, ...geometric]), out);
  return [...out];
}

function close(actual: readonly number[], expected: readonly number[], tolerance = 1e-12): void {
  assert.ok(expected.every((v, i) => Math.abs(actual[i] - v) <= tolerance), `${actual} against ${expected}`);
}

test('a uniform field returns its value, and the normal blends lobes by its squared components', () => {
  close(sample(grid(() => [0.25, 0.5, 0.125]), [0.6, 1.2, 0.4], [1 / 3, 2 / 3, 2 / 3]), [0.25, 0.5, 0.125], 1e-7);
  // Lobes +X, −X, +Y, −Y, +Z, −Z hold 1, 2, … 6 in red. n = (0.6, −0.8, 0) weighs +X by 0.36 and −Y by 0.64.
  const ramp = grid((_, l) => [l + 1, 0, 0]);
  close(sample(ramp, [1, 1, 1], [0.6, -0.8, 0], [0, 0, 1]), [0.36 * 1 + 0.64 * 4, 0, 0]);
  close(sample(ramp, [1, 1, 1], [0, 0, -1], [0, 0, 1]), [6, 0, 0]);
});

test('trilinear weights, the front-side fade and the weight floor', () => {
  // Probes at x = 0 hold 5 and those at x = 2 hold 1. A surface facing +x at x = 0.5: the x = 0 probes are 0.5 behind
  // it, −0.25 cells after scaling by the inverse spacing 0.5, past the fade's −0.1, so only x = 2 counts.
  const split = grid(p => (p & 1 ? [1, 1, 1] : [5, 5, 5]));
  close(sample(split, [0.5, 1, 1], [1, 0, 0]), [1, 1, 1]);
  // At x = 0.1 the x = 2 probes keep weight 0.05 × 0.5 × 0.5 each, 0.05 in all, under the floor of 1/8, while the
  // x = 0 probes sit −0.05 cells behind: smoothstep(−0.1, 0, −0.05) = 0.5, weight 0.95 × 0.25 × 0.5 each.
  const near = 4 * 0.95 * 0.25 * 0.5, far = 4 * 0.05 * 0.25;
  close(sample(split, [0.1, 1, 1], [1, 0, 0]), Array(3).fill((near * 5 + far * 1) / (near + far)));
  // With the x = 0 probes fully behind (x = 0.25, −0.125 cells), only 4 × 0.125 × 0.25 = 0.125 remains: no floor.
  close(sample(split, [0.25, 1, 1], [1, 0, 0]), [1, 1, 1]);
  // At x = 0.2 only 0.1 remains: the floor scales the result to 0.1 / 0.125.
  close(sample(split, [0.2, 1, 1], [1, 0, 0]), [0.8, 0.8, 0.8]);
  // Only probe 1 (x = 2, y = 0, z = 0) is lit; at (1.5, 0.5, 0.5) facing +x its weight is 0.75³ of 0.75.
  const single = grid(p => (p === 1 ? [1, 1, 1] : [0, 0, 0]));
  close(sample(single, [1.5, 0.5, 0.5], [1, 0, 0]), Array(3).fill(0.75 ** 3 / 0.75));
});

test('Chebyshev visibility cuts a probe whose first hits lie nearer than the point', () => {
  // At the centre every corner is √3 away, 0.433 of maxRayDistance, seen along lobes weighted 1/3 each. Facing +y,
  // only the upper corners count, each with trilinear weight 1/8. Probe 2 (x = 0, y = 2, z = 0) is lit and its
  // first hits average 0.2 with second moment 0.05: variance 0.01, excess √3/4 − 0.2.
  const field = grid(p => (p === 2 ? [1, 1, 1] : [0, 0, 0]));
  for (let lobe = 0; lobe < 6; lobe++) { field.visibility[2 * 12 + lobe * 2] = 0.2; field.visibility[2 * 12 + lobe * 2 + 1] = 0.05; }
  const excess = Math.sqrt(3) / 4 - 0.2, chebyshev = (0.01 / (0.01 + excess * excess)) ** 3;
  // Float32 storage of 0.2 and 0.05 shifts the cubed ratio in the seventh digit.
  close(sample(field, [1, 1, 1], [0, 1, 0]), Array(3).fill(chebyshev / (chebyshev + 3)), 1e-6);
  assert.ok(chebyshev < 0.004);
});

test('points outside the bounds read zero, and the bounds themselves are inside', () => {
  const field = grid(() => [1, 1, 1]);
  close(sample(field, [2.0000001, 1, 1], [-1, 0, 0]), [0, 0, 0]);
  close(sample(field, [1, -1e-9, 1], [0, 1, 0]), [0, 0, 0]);
  close(sample(field, [2, 1, 1], [-1, 0, 0]), [1, 1, 1]);
});

/** What the forward pass makes of the ambient's E/π and a sample: ambient × (1 − alpha) + E/π. */
const blend = (ambient: number, [red, , , alpha]: readonly number[]) => ambient * (1 - alpha) + red;

test('a grid that holds the sky replaces the ambient by the weight its probes keep, and others replace none', () => {
  const split = grid(p => (p & 1 ? [1, 1, 1] : [5, 5, 5])), sky = { ...split, includesSky: true };
  // Facing +x at x = 0.5 the x = 2 probes keep 4 × 0.25 × 0.25 = 0.25, twice the floor: the grid replaces all of it.
  close(sample(sky, [0.5, 1, 1], [1, 0, 0]), [1, 1, 1, 1]);
  // At x = 0.2 only 0.1 remains. The floor dims the light to 0.8 and the ambient fills the other 0.2: with an ambient
  // of 1, the light of these probes, the dimming disappears.
  close(sample(sky, [0.2, 1, 1], [1, 0, 0]), [0.8, 0.8, 0.8, 0.8]);
  assert.equal(blend(1, sample(sky, [0.2, 1, 1], [1, 0, 0])), 1);
  // Without the flag the alpha is 0, and the ambient is added to the light in full, as before.
  close(sample(split, [0.2, 1, 1], [1, 0, 0]), [0.8, 0.8, 0.8, 0]);
  close(sample(split, [0.5, 1, 1], [1, 0, 0]), [1, 1, 1, 0]);
});

test('past its bounds a grid that holds the sky fades out over one probe spacing and meets the ambient', () => {
  // Spacing 2: the field reaches x = 4. Facing −x, beyond x = 2 the receiver reads the x = 2 probes, faded.
  const sky = { ...grid(() => [1, 1, 1]), includesSky: true }, ambient = 0.25;
  close(sample(sky, [2, 1, 1], [-1, 0, 0]), [1, 1, 1, 1]);
  close(sample(sky, [3, 1, 1], [-1, 0, 0]), [0.5, 0.5, 0.5, 0.5]);
  close(sample(sky, [4, 1, 1], [-1, 0, 0]), [0, 0, 0, 0]);
  close(sample(sky, [4.0000001, 1, 1], [-1, 0, 0]), [0, 0, 0, 0]);
  // The blend runs from the field's 1 to the ambient without a step: smoothstep's steepest slope is 1.5 / 2 a unit.
  let previous = blend(ambient, sample(sky, [1.9, 1, 1], [-1, 0, 0])), steepest = 0;
  for (let x = 1.9; x <= 4.2; x += 1e-3) {
    const value = blend(ambient, sample(sky, [x, 1, 1], [-1, 0, 0]));
    steepest = Math.max(steepest, Math.abs(value - previous));
    previous = value;
  }
  assert.ok(steepest <= 0.75 * 0.75 * 1e-3 * 1.01, `${steepest}`);
  assert.equal(previous, ambient);
  // The same point on a grid without the flag ends at its bounds.
  close(sample(grid(() => [1, 1, 1]), [3, 1, 1], [-1, 0, 0]), [0, 0, 0, 0]);
});

test('a probe inside geometry, published with zero moments, is left out of the interpolation and of the floor', () => {
  // Probes at x = 0 hold 5 and sit inside geometry; those at x = 2 hold 1. At x = 0.1 facing +x the x = 2 probes keep
  // 4 × 0.05 × 0.25 = 0.05 of the weight. Out of the floor too, the inside probes leave a floor of 0.05 / 8, so the point
  // reads the outside probes undimmed, and a grid that holds the sky replaces all of the ambient there.
  const field = grid(p => (p & 1 ? [1, 1, 1] : [5, 5, 5]));
  for (const p of [0, 2, 4, 6]) field.visibility.fill(0, p * 12, p * 12 + 12);
  close(sample(field, [0.1, 1, 1], [1, 0, 0]), [1, 1, 1]);
  close(sample({ ...field, includesSky: true }, [0.1, 1, 1], [1, 0, 0]), [1, 1, 1, 1]);
  // Facing −x the outside probes are behind the point: nothing is left, and nothing is divided by zero.
  close(sample(field, [0.1, 1, 1], [-1, 0, 0]), [0, 0, 0]);
  const sealed = grid(() => [1, 1, 1]);
  sealed.visibility.fill(0);
  close(sample({ ...sealed, includesSky: true }, [1, 1, 1], [0, 1, 0]), [0, 0, 0, 0]);
});

test('a moved probe sees the point from its offset, rounded to 1/254 of a spacing, with the weights of its lattice point', () => {
  // Probes at x = 0 hold 5 and those at x = 2 hold 1. Facing +x at x = 0.5 the x = 0 probes sit 0.5 behind the point,
  // so only x = 2 counts. Moved 0.45 of a spacing toward +x they sit in front of it, and keep their trilinear weight 0.75.
  const split = grid(p => (p & 1 ? [1, 1, 1] : [5, 5, 5])), offsets = new Float32Array(24);
  close(sample({ ...split, offsets }, [0.5, 1, 1], [1, 0, 0]), [1, 1, 1]);
  for (const p of [0, 2, 4, 6]) offsets[p * 3] = 0.9;
  close(sample({ ...split, offsets }, [0.5, 1, 1], [1, 0, 0]), [4, 4, 4]);
  // Moved 0.4 they sit near the tangent plane, in the fade. 0.4 is 50.8 steps of 2/254, so they sit at 51 steps.
  for (const p of [0, 2, 4, 6]) offsets[p * 3] = 0.4;
  const edge = (-(0.5 - 51 * 2 / 254) * 0.5 + 0.1) / 0.1, front = edge * edge * (3 - 2 * edge);
  close(sample({ ...split, offsets }, [0.5, 1, 1], [1, 0, 0]), Array(3).fill((0.75 * front * 5 + 0.25) / (0.75 * front + 0.25)));
  // Offsets of zero read every point exactly as a grid without them.
  offsets.fill(0);
  for (const point of [[0.5, 1, 1], [0.1, 0.3, 1.7], [1.9, 1.2, 0.05]]) {
    assert.deepEqual(sample({ ...split, offsets }, point, [0.6, 0.8, 0]), sample(split, point, [0.6, 0.8, 0]));
  }
});
