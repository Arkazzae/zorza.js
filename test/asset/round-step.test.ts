// Position quantisation keeps coincident vertices on one code (src/core/math/round-step.ts): a value a rounding error
// from a half step rounds as the half step does, every other value as Math.round does, so a generated seam stays closed
// and nothing else moves.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roundStep } from '../../src/core/math/round-step.ts';
import { quantizePositionUnorm16, quantizeUnorm16, UNORM16_MAX } from '../../src/asset/pack-format.ts';
import { sphere, cylinder, torus } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { decodeVertices, encodeVertices } from '../../src/render/vertex-layout.ts';

test('halfway cases: a half step rounds up, and so does a value a rounding error either side of it', () => {
  assert.equal(roundStep(0.5), 1);
  assert.equal(roundStep(32767.5), 32768);
  assert.equal(roundStep(32767.499999999996), 32768); // the float below 32767.5
  assert.equal(roundStep(32767.500000000004), 32768);
  assert.equal(roundStep(-0.5), -0); // Math.round rounds −½ towards +∞
  assert.equal(roundStep(2.4999999999), 3); // 1e-10 step below a half step
  // Off a half step by more than the tolerance: Math.round's answer.
  assert.equal(roundStep(32767.4999), 32767);
  assert.equal(roundStep(32767.49999999), 32767);
  assert.equal(roundStep(32767.5000001), 32768);
  // Away from half steps it is Math.round, over a sweep of the unorm16 range.
  for (let i = 0; i <= 200000; i++) {
    const x = (i * 0.327681) % UNORM16_MAX;
    if (Math.abs(x - Math.floor(x) - 0.5) < 1e-8) continue;
    assert.equal(roundStep(x), Math.round(x), String(x));
  }
});

test('positions: the middle of a symmetric box and noise just below it take one code; other channels round as before', () => {
  assert.equal(quantizePositionUnorm16(0, -0.5, 1), 32768);
  assert.equal(quantizePositionUnorm16(-3.5e-17, -0.5, 1), 32768);
  assert.equal(quantizePositionUnorm16(-1e-6, -0.5, 1), 32768 - 1);
  assert.equal(quantizeUnorm16(-3.5e-17, -0.5, 1), 32767, 'UVs and animation keys keep plain rounding');
  assert.equal(quantizePositionUnorm16(5, 1, 0), 0);
});

test('seams: generated meshes keep every coincident pair of vertices on one code, built or merged', () => {
  for (const g of [sphere(0.5, 48, 32), sphere(), cylinder(), torus()]) {
    const m = buildMesh({ name: 'g', positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices });
    const s = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, [0, 0], [1, 1]);
    // Merged statics re-encode decoded vertices (static-merge.ts) with the renderer's encoder: the same codes again.
    const again = encodeVertices(m.layout, s);
    const t = decodeVertices(m.layout, again.bytes, m.vertexCount, again.aabbMin, again.aabbMax, again.uvMin, again.uvMax);
    for (const p of [s.positions, t.positions]) {
      const near = new Map<string, number[]>();
      for (let i = 0; i < m.vertexCount; i++) {
        const key = `${Math.round(p[i * 3] * 1e3)},${Math.round(p[i * 3 + 1] * 1e3)},${Math.round(p[i * 3 + 2] * 1e3)}`;
        const list = near.get(key) ?? []; list.push(i); near.set(key, list);
      }
      let split = 0;
      for (const ids of near.values()) {
        for (const i of ids) for (const k of ids) {
          const d = Math.hypot(p[i * 3] - p[k * 3], p[i * 3 + 1] - p[k * 3 + 1], p[i * 3 + 2] - p[k * 3 + 2]);
          if (d > 0 && d < 1e-4) split++;
        }
      }
      assert.equal(split, 0);
    }
  }
});
