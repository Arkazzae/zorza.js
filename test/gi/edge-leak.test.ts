// Light at a probe on an edge or corner, and at hits around edges, against the independent expectation in
// bench/gi/edge-cases.ts: a hit is lit from the side the probe sees it from, so no light reaches it through a face it
// lies on or next to, and no face it lies on shades it. Each group below is one requirement on that rule; each case
// bakes a small scene and compares the 18 values of probe 0 with the expectation, to rounding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiffuseGi } from '../../src/gi/index.ts';
import { CASES, GROUPS, TOLERANCE, expect, run } from '../../bench/gi/edge-cases.ts';
import { cornellRoom, rectangle } from '../../bench/gi/cornell-reference.ts';

const LOBES = ['+X', '−X', '+Y', '−Y', '+Z', '−Z'];

for (const group of GROUPS) {
  test(group, async t => {
    for (const item of CASES.filter(c => c.group === group)) {
      // Open until the shadow-ray rule changes: a shadow ray starts on or within its minimum of a face next to its hit.
      await t.test(item.name, { todo: item.leaks && 'light reaches the hit through a face next to it' }, () => {
        const { actual, expected, error } = run(item);
        let worst = 0;
        for (let i = 1; i < 18; i++) if (Math.abs(actual[i] - expected[i]) > Math.abs(actual[worst] - expected[worst])) worst = i;
        assert.ok(error <= TOLERANCE, `${item.name}: ${LOBES[worst / 3 | 0]} lobe, channel ${worst % 3}, reads `
          + `${actual[worst]} where the expectation is ${expected[worst]}`);
      });
    }
  });
}

test('a probe on an edge or corner reads the shade that a probe just inside the room reads', { todo: 'the edge leak' }, () => {
  // The scene that found the leak, which needs no rule for a point on faces: a floor (y = 0) meets a wall (x = −1) and,
  // at the corner, a wall z = −1, and the sun shines from behind the walls, so it reaches none of the room's faces near
  // them. A probe 2^−10 inside reads 0 in every lobe; so must the probe on the edge or corner, which before read its
  // floor as lit, 0.41 in its −Y lobe, as with no wall at all.
  const grey = [0.5, 0.5, 0.5];
  const floor = { ...rectangle([-1, 0, -1], [0, 0, 2], [2, 0, 0]), albedo: grey };
  const wall = { ...rectangle([-1, 0, -1], [0, 2, 0], [0, 0, 2]), albedo: grey };
  const back = { ...rectangle([-1, 0, -1], [2, 0, 0], [0, 2, 0]), albedo: grey };
  for (const corner of [false, true]) {
    const lobes = (inside: number) => createDiffuseGi({
      bounds: { min: [-1 + inside, inside, corner ? -1 + inside : -0.5], max: [1, 1, 1] }, size: [2, 2, 2], maxRayDistance: 8,
      raysPerProbe: 256, meshes: corner ? [floor, wall, back] : [floor, wall],
      lights: [{ kind: 'directional', direction: corner ? [1, -2, 1] : [1, -2, 0], intensity: 3 }],
    }).bake().irradiance.slice(0, 18);
    const near = lobes(2 ** -10), on = lobes(0);
    assert.deepEqual(near, new Float32Array(18), `the probe inside the ${corner ? 'corner' : 'edge'} sees light`);
    assert.deepEqual(Array.from(on, (v, i) => `${LOBES[i / 3 | 0]} ${v}`), Array.from(near, (v, i) => `${LOBES[i / 3 | 0]} ${v}`),
      `the probe on the ${corner ? 'corner' : 'edge'}`);
  }
});

test('every probe of the Cornell room with its walls on the grid\'s bounds reads the expectation', { todo: 'the edge leak' }, () => {
  // 125 probes: 32 on an edge or corner of the walls, 57 on one wall, the rest inside or in the opening at z = 1. The
  // sky, the sun through the opening and the glowing panel, bounces 0.
  const room = { ...cornellRoom(0), bounces: 0, raysPerProbe: 256 };
  const irradiance = createDiffuseGi(room).bake().irradiance;
  const wrong: string[] = [];
  for (let p = 0; p < 125; p++) {
    const expected = expect(room, 1e-9, p);
    for (let i = 0; i < 18; i++) {
      const value = irradiance[p * 18 + i];
      if (Math.abs(value - expected[i]) > TOLERANCE) wrong.push(`probe ${p} ${LOBES[i / 3 | 0]} channel ${i % 3}: ${value} for ${expected[i]}`);
    }
  }
  assert.deepEqual(wrong.slice(0, 8), [], `${wrong.length} values differ`);
});
