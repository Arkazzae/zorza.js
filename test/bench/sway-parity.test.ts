// S16 sway look parity (bench/quality/sway-parity.ts): synthetic frames whose shadows are blocks the deformation moves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Picture } from '../../bench/quality/metrics.ts';
import {
  CHANGE_DICE_MIN, CHANGE_TILE_MIN, changeMask, compareChanges, dilate, judgeSwayFrame,
} from '../../bench/quality/sway-parity.ts';

const W = 256, H = 256;
/** Shadow blocks: x, y, width, height. */
const BLOCKS = [[20, 20, 24, 40], [100, 30, 20, 60], [180, 20, 30, 30], [30, 150, 40, 20], [120, 140, 16, 70], [190, 170, 40, 40]] as const;

/** A lit frame (200) with the given blocks shadowed (50), each moved by (dx, dy) when its index is in `moved`. */
function frame(dx = 0, dy = 0, moved: readonly number[] = [0, 1, 2, 3, 4, 5]): Picture {
  const rgb = new Uint8Array(W * H * 3).fill(200);
  BLOCKS.forEach(([x0, y0, w, h], k) => {
    const sx = moved.includes(k) ? dx : 0, sy = moved.includes(k) ? dy : 0;
    for (let y = y0 + sy; y < y0 + sy + h; y++) for (let x = x0 + sx; x < x0 + sx + w; x++) rgb.fill(50, (y * W + x) * 3, (y * W + x) * 3 + 3);
  });
  return { width: W, height: H, rgb };
}
const lit = (): Picture => ({ width: W, height: H, rgb: new Uint8Array(W * H * 3).fill(200) });
const dark = (): Picture => ({ width: W, height: H, rgb: new Uint8Array(W * H * 3).fill(30) });
const still = frame();
/** The references' deformation: every block 4 px to the right. */
const swayed = frame(4);

/** Judges a candidate's sway frame against references whose sway frames are `three` and `babylon`. */
function judge(candidate: Picture, three = swayed, babylon = swayed, candidateStill = still) {
  return judgeSwayFrame([candidate, three, babylon], [lit(), lit(), lit()], [candidateStill, still, still], [lit(), lit(), lit()]);
}

test('the same deformation agrees; so does one 3 px further, within the 4 px tolerance', () => {
  const same = judge(swayed);
  assert.equal(same.verdict, 'agrees', same.note);
  assert.equal(same.change!.three.dice, 1);
  assert.equal(same.change!.three.tolerantDice, 1);
  assert.equal(same.change!.three.tileCorrelation, 1);
  // 3 px further: exact Dice 2·8 / (8 + 14) per row, below the gate; every changed pixel is within 3 px of the other's.
  const further = judge(frame(7));
  assert.equal(further.verdict, 'agrees', further.note);
  assert.ok(further.change!.three.dice < CHANGE_DICE_MIN, `exact Dice ${further.change!.three.dice} is below the gate without the tolerance`);
  assert.equal(further.change!.three.tolerantDice, 1);
  assert.ok(further.change!.three.tileCorrelation >= CHANGE_TILE_MIN);
});

test('an unrelated deformation differs: other blocks moved, or the same blocks moved the other way', () => {
  const others = judge(frame(8, 0, [3, 4, 5]), frame(8, 0, [0, 1, 2]), frame(8, 0, [0, 1, 2]));
  assert.equal(others.verdict, 'differs');
  assert.ok(others.change!.three.tolerantDice < CHANGE_DICE_MIN && others.change!.three.tileCorrelation < CHANGE_TILE_MIN, JSON.stringify(others.change!.three));
  const down = judge(frame(0, 8));
  assert.equal(down.verdict, 'differs');
  assert.ok(down.change!.three.tolerantDice < CHANGE_DICE_MIN, JSON.stringify(down.change!.three));
});

test('shadows that do not move fail, though their colors are within the tolerance outside the edges', () => {
  const stuck = judge(still);
  assert.equal(stuck.verdict, 'differs');
  assert.deepEqual([stuck.change!.three.tolerantDice, stuck.change!.three.tileCorrelation], [0, 0]);
  assert.equal(stuck.change!.three.changed[0], 0);
  // The same frames through the colour part alone: the moved edges sit in excluded tiles.
  assert.ok(stuck.shadow!.three.outsideEdges.local === 0 && stuck.shadow!.three.edgeTiles > 0);
});

test('references that move their shadows differently leave the frame unqualified', () => {
  assert.equal(judge(swayed, swayed, frame(0, 8)).verdict, 'reference disagreement');
  assert.equal(judge(swayed, still, still).verdict, 'reference disagreement');
});

test('the unshadowed controls come first', () => {
  const darkControl = judgeSwayFrame([swayed, swayed, swayed], [dark(), lit(), lit()], [still, still, still], [lit(), lit(), lit()]);
  assert.equal(darkControl.control.verdict, 'differs');
  assert.equal(darkControl.change, undefined);
  const darkStill = judgeSwayFrame([swayed, swayed, swayed], [lit(), lit(), lit()], [still, still, still], [dark(), lit(), lit()]);
  assert.equal(darkStill.hookOffControl.verdict, 'differs');
  assert.equal(darkStill.change, undefined);
});

test('the tolerance is a Chebyshev 4: a change 4 px away in x and y matches, 5 px away does not', () => {
  const at = (x: number, y: number): Uint8Array => { const m = new Uint8Array(W * H); m[y * W + x] = 1; return m; };
  const grown = dilate(at(100, 100), W, H, 4);
  assert.equal(grown[104 * W + 104], 1);
  assert.equal(grown[96 * W + 96], 1);
  assert.equal(grown[105 * W + 100], 0);
  assert.equal(grown.reduce((s, v) => s + v, 0), 81);
  // At the frame's corner the square is clipped, not wrapped.
  assert.equal(dilate(at(0, 0), W, H, 4).reduce((s, v) => s + v, 0), 25);
});

test('a change below the minimum share, or too few tiles, scores 0', () => {
  const valid = new Uint8Array(W * H).fill(1);
  const one = new Uint8Array(W * H); one[1000] = 1;
  const a = { width: W, height: H, changed: one, valid }, b = { width: W, height: H, changed: one.slice(), valid };
  const tiny = compareChanges(a, b);
  assert.equal(tiny.dice, 1);
  assert.deepEqual([tiny.tolerantDice, tiny.tileCorrelation], [0, 0]);
  // A 64 × 64 frame has 4 tiles of 32 px, fewer than the correlation needs.
  const small = new Uint8Array(64 * 64); for (let i = 0; i < 64 * 32; i++) small[i] = 1;
  const s = { width: 64, height: 64, changed: small, valid: new Uint8Array(64 * 64).fill(1) };
  const r = compareChanges(s, { ...s, changed: small.slice() });
  assert.equal(r.tolerantDice, 1);
  assert.equal(r.tiles, 4);
  assert.equal(r.tileCorrelation, 0);
  assert.throws(() => changeMask(new Uint8Array(4), new Uint8Array(4), 4, 2), /sizes differ/);
});

test('no S16 card comes within the clearance of the camera at any frame of the route, and the field is deterministic', async () => {
  const { buildSway, SWAY_CLEARANCE, SWAY_MAX_DISPLACEMENT, SWAY_ROUTE_FRAMES } = await import('../../bench/shared/sway-scene.ts');
  const scene = buildSway(), sway = scene.sway!;
  assert.equal(sway.count, 35781);
  const pose = { eye: new Float64Array(3), target: new Float64Array(3) };
  const eyes: number[][] = [];
  for (let f = 0; f < SWAY_ROUTE_FRAMES; f++) { scene.camera(f, pose); eyes.push([...pose.eye]); }
  let nearest = Infinity;
  for (let k = 0; k < sway.count; k++) {
    const x = sway.trs[k * 8], z = sway.trs[k * 8 + 2], scale = sway.trs[k * 8 + 3];
    if (Math.abs(Math.hypot(x, z) - 30) > SWAY_CLEARANCE + 2) continue;
    const radius = scale * (0.275 + SWAY_MAX_DISPLACEMENT), top = scale;
    for (const [ex, ey, ez] of eyes) {
      nearest = Math.min(nearest, Math.hypot(Math.max(0, Math.hypot(x - ex, z - ez) - radius), Math.max(0, ey - top)));
    }
  }
  assert.ok(nearest >= SWAY_CLEARANCE && nearest < SWAY_CLEARANCE + 0.2, `nearest ${nearest}`);
  const again = buildSway().sway!;
  assert.deepEqual([again.count, again.trs, again.phase, again.amp], [sway.count, sway.trs, sway.phase, sway.amp]);
});
