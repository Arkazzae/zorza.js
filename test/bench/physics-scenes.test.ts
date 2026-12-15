import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sin, cos } from '../../src/core/math/deterministic-angle.ts';
import { buildPhysicsScene, type PScene } from '../../bench/physics/scenes.ts';

/** FNV-1a of the scene as built: bodies, joints, checks, and the rays of steps 0 and 7. */
function digest(scene: PScene): string {
  const rays: number[] = [];
  if (scene.rays) {
    const o = new Float64Array(6);
    for (const s of [0, 7]) for (let i = 0; i < scene.rays.count; i++) { scene.rays.ray(s, i, o); rays.push(...o); }
  }
  const text = JSON.stringify({ ...scene, rays: rays.length ? rays : null });
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// Recorded at 75dea9ac under the same test-only math functions below.
const ELEVEN: Record<string, [string, string, string]> = {
  pile1000: ['f6fac5f0', '414e5d8d', 'd0e5bcb3'],
  rest2000: ['c7b5c1c7', 'c7b5c1c7', 'c7b5c1c7'],
  cylinders200: ['090ab462', 'c4c0777a', '0cda2d05'],
  pour: ['16b09bf4', '20ad1d04', '7feadc1f'],
  bin: ['b21c5b7e', '20f7776a', '9433972f'],
  cylinderstack20: ['07c53e83', '07c53e83', '07c53e83'],
  boxstack10: ['ee868df2', 'ee868df2', 'ee868df2'],
  disc: ['73ec5d67', '73ec5d67', '73ec5d67'],
  'disc-ccd': ['c2e3ba77', 'c2e3ba77', 'c2e3ba77'],
  rays1000: ['143f702e', '143f702e', '143f702e'],
  chain20: ['2e63b5ab', '2e63b5ab', '2e63b5ab'],
};

test('the eleven original physics scenes are built exactly as recorded, at seeds 1, 2 and 5', t => {
  // Native sin/cos differ in their last bits across CPUs, even on the same
  // Node release. Pin their inputs and all scene data without rounding the
  // digest or changing the math of any measured workload.
  t.mock.method(Math, 'sin', sin);
  t.mock.method(Math, 'cos', cos);
  t.mock.method(Math, 'hypot', (...v: number[]) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0)));
  for (const [name, expected] of Object.entries(ELEVEN)) {
    assert.deepEqual([1, 2, 5].map(seed => digest(buildPhysicsScene(name, seed))), expected, name);
  }
});
