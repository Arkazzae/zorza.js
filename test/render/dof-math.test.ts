// Depth of field as the CPU computes it (src/render/dof-math.ts, the shaders' twin), on a frame with a near (2 m), an
// in-focus (5 m) and a far (20 m) band of checkers: the in-focus band away from the near one stays exactly itself; the
// far band blurs; the near band's blur spills over the in-focus band, and the far band's never haloes over it; and the
// transparent composite makes the scene straight, composites, and restores coverage.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { cocOf, dofComposite, dofGather, dofPrefilter, dofTiles, type DofImage, type DofParams } from '../../src/render/dof-math.ts';

const W = 128, H = 96, NEAR = 0.1;
const P: DofParams = { k: 8, focusOverNear: 5 / NEAR, maxRadius: 12, samples: 64 };

/** Columns: x < 40 at 2 m, 40 ≤ x < 88 at 5 m (in focus), x ≥ 88 at 20 m; a 4-texel checker of two colours in each. */
function frame(alpha = 1): { scene: DofImage; depth: Float32Array } {
  const data = new Float32Array(W * H * 4), depth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dist = x < 40 ? 2 : x < 88 ? 5 : 20, on = ((x >> 2) + (y >> 2)) & 1;
    const c = x < 40 ? (on ? [1, 0.1, 0.1] : [1, 1, 1]) : x < 88 ? (on ? [0.1, 0.8, 0.1] : [0, 0, 0]) : (on ? [0.1, 0.2, 1] : [1, 1, 1]);
    data.set([c[0] * alpha, c[1] * alpha, c[2] * alpha, alpha], (y * W + x) * 4);
    depth[y * W + x] = NEAR / dist;
  }
  return { scene: { width: W, height: H, data }, depth };
}

function run(f: { scene: DofImage; depth: Float32Array }, transparent = false): { composite: DofImage; gather: DofImage; coc: DofImage } {
  const coc = dofPrefilter(f.scene, f.depth, W, H, W / 2, H / 2, P);
  const gather = dofGather(coc, dofTiles(coc), P);
  return { composite: dofComposite(f.scene, gather, transparent), gather, coc };
}

const at = (img: DofImage, x: number, y: number): number[] => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

test('the circle of confusion: zero at the focus distance, negative nearer, positive farther, clamped', () => {
  assert.equal(cocOf(P, NEAR / 5), 0);
  assert.equal(cocOf(P, NEAR / 2), -12);
  assert.equal(cocOf(P, NEAR / 20), 6);
  assert.equal(cocOf(P, 0), 8, 'the sky: K');
});

test('the in-focus band stays itself away from the near band; the far band blurs', () => {
  const f = frame(), { composite } = run(f);
  // In focus, from x = 72 (beyond the near blur's reach: 12 half-resolution pixels from x = 40) to 2 texels short of
  // the far band (the composite's tent over the half-resolution result reaches that far): exactly the scene.
  for (let y = 0; y < H; y++) for (let x = 72; x < 86; x++) {
    assert.deepEqual(at(composite, x, y).slice(0, 3), at(f.scene, x, y).slice(0, 3), `(${x}, ${y})`);
  }
  // Far: the checker's contrast is mostly gone.
  const contrast = (img: DofImage, x0: number, x1: number): number => {
    let lo = Infinity, hi = -Infinity;
    for (let y = 20; y < 76; y++) for (let x = x0; x < x1; x++) { const r = at(img, x, y)[0]; lo = Math.min(lo, r); hi = Math.max(hi, r); }
    return hi - lo;
  };
  assert.ok(contrast(composite, 100, 120) < contrast(f.scene, 100, 120) / 3, `${contrast(composite, 100, 120)} vs ${contrast(f.scene, 100, 120)}`);
});

test('the near band\'s blur spills over the in-focus band; the far band never haloes over it', () => {
  const f = frame(), { composite, gather } = run(f);
  // Just right of the near band, in focus: the foreground's blur covers part of it.
  let spilled = 0;
  for (let y = 10; y < 86; y++) for (let x = 40; x < 46; x++) if (Math.abs(at(composite, x, y)[0] - at(f.scene, x, y)[0]) > 0.05) spilled++;
  assert.ok(spilled > 100, `${spilled} in-focus texels the foreground blurs over`);
  // Just left of the far band, in focus: the gather takes nothing (a blurred background never spreads over an in-focus
  // foreground), so only the composite's upsample, 2 texels, touches it.
  for (let y = 0; y < H / 2; y++) for (let x = 36; x < 44; x++) assert.deepEqual(at(gather, x, y), [0, 0, 0, 0], `gather (${x}, ${y})`);
  for (let y = 0; y < H; y++) for (let x = 80; x < 86; x++) assert.deepEqual(at(composite, x, y).slice(0, 3), at(f.scene, x, y).slice(0, 3));
  // The gather's result is premultiplied by its blend weight: never brighter than its weight allows.
  for (let i = 0; i < gather.width * gather.height; i++) assert.ok(gather.data[i * 4] <= gather.data[i * 4 + 3] * 1.0001 + 1e-6);
});

test('a transparent canvas: the composite is the opaque one where coverage is 1, and nothing where it is 0', () => {
  const opaque = run(frame()), covered = run(frame(), true);
  for (let i = 0; i < W * H * 4; i++) assert.ok(Math.abs(covered.composite.data[i] - opaque.composite.data[i]) < 1e-9);
  const empty = run(frame(0), true);
  assert.ok(empty.composite.data.every((v) => v === 0));
});
