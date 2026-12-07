import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgePostFrame, measureBloom, postControlScenes, stepBlurWidth } from '../../bench/quality/post-parity.ts';
import type { Picture } from '../../bench/quality/metrics.ts';
import { hazePhase, postEffects, postProbePixels, POST_FOCUS } from '../../bench/shared/post-scene.ts';

const width = 480, height = 270, frame = 60;
const { emitters, edges } = postProbePixels(frame, width, height);
const trio = (picture: Picture) => [picture, picture, picture] as const;

function picture(halo: number, blur: number): Picture {
  const rgb = new Uint8Array(width * height * 3);
  rgb.fill(24);
  const paint = (x: number, y: number, level: number) => rgb.fill(level, (y * width + x) * 3, (y * width + x + 1) * 3);
  for (const edge of edges) {
    const edgeBlur = edge.distance === POST_FOCUS ? 0 : blur;
    for (let y = Math.floor(edge.y - 16); y <= Math.floor(edge.y + 16); y++) {
      for (let x = Math.floor(edge.x - 25); x <= Math.floor(edge.x + 25); x++) {
        const position = x + 0.5 - edge.x;
        const ramp = edgeBlur > 0 ? Math.max(0, Math.min(1, 0.5 + position / edgeBlur)) : Number(position >= 0);
        paint(x, y, 24 + Math.round(132 * ramp));
      }
    }
  }
  for (const point of emitters) {
    for (let y = Math.floor(point.y - 17); y <= Math.floor(point.y + 17); y++) {
      for (let x = Math.floor(point.x - 17); x <= Math.floor(point.x + 17); x++) {
        const distance = Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y);
        if (distance < 2) paint(x, y, 200);
        else if (distance < 16) paint(x, y, 24 + halo);
      }
    }
  }
  return { width, height, rgb };
}

test('post creates separate off, bloom and depth controls with the same scene parameters', () => {
  assert.deepEqual(postControlScenes('post:merge=0'), {
    off: 'post:bloom=0&dof=0&merge=0', bloom: 'post:bloom=1&dof=0&merge=0', dof: 'post:bloom=0&dof=1&merge=0',
  });
  assert.equal(postControlScenes('post:bloom=0&dof=0'), null);
  assert.equal(postControlScenes('post:bloom=1&dof=0')?.bloom, 'post:bloom=1&dof=0');
  assert.deepEqual(postControlScenes('post:optics=shared&point=1'), {
    off: 'post:bloom=0&dof=0&optics=shared&point=1',
    bloom: 'post:bloom=1&dof=0&optics=shared&point=1',
    dof: 'post:bloom=0&dof=1&optics=shared&point=1',
  });
  assert.equal(postControlScenes('glass'), null);
  assert.throws(() => postEffects(new URLSearchParams('dof=maybe')), /expects 0 or 1/);
});

test('distort=1 runs with the effects off and is judged as a plain frame; its phase follows the frame index', () => {
  assert.deepEqual(postEffects(new URLSearchParams('bloom=0&dof=0&distort=1')), { bloom: false, dof: false, distort: true });
  assert.equal(postEffects(new URLSearchParams('bloom=0&dof=0')).distort, undefined);
  assert.throws(() => postEffects(new URLSearchParams('distort=1')), /runs with bloom=0, dof=0 and native optics/);
  assert.throws(() => postEffects(new URLSearchParams('bloom=0&dof=0&distort=1&optics=shared')), /native optics/);
  assert.equal(postControlScenes('post:bloom=0&dof=0&distort=1'), null);
  assert.equal(hazePhase(0), 0);
  assert.equal(hazePhase(20), 1);
  for (const f of [60, 180, 420, 100000]) assert.ok(hazePhase(f) >= 0 && hazePhase(f) < 2 * Math.PI, `frame ${f}`);
});

test('the bloom metric reads eight sets of four luma gains', () => {
  const off = picture(0, 0);
  const { total, rings } = measureBloom(picture(12, 0), off, emitters);
  assert.ok(total > 0);
  assert.equal(rings.length, 8);
  for (const ring of rings) assert.ok(ring.length === 4 && ring.every(luma => Math.abs(luma - 12) < 1e-8));
  assert.equal(measureBloom(off, off, emitters).total, 0);
});

test('the projected edge recovers a known blur ramp and distinguishes it from the focus plane', () => {
  const blurred = picture(0, 10);
  const near = stepBlurWidth(blurred, edges[0]);
  const focus = stepBlurWidth(blurred, edges[1]);
  assert.ok(near !== null && Math.abs(near - 8) < 0.2);
  assert.ok(focus !== null && focus < 1);
});

test('post passes matching effects and detects excessive bloom without losing the depth result', () => {
  const off = picture(0, 0), bloom = picture(12, 0), dof = picture(0, 10), on = picture(12, 10);
  assert.equal(judgePostFrame(trio(on), trio(off), trio(bloom), trio(dof), frame).verdict, 'agrees');
  const fail = judgePostFrame(trio(on), trio(off), [picture(20, 0), bloom, bloom], trio(dof), frame);
  assert.equal(fail.verdict, 'differs');
  assert.ok(fail.post?.dof);
  const refs = judgePostFrame(trio(on), trio(off), [bloom, bloom, picture(20, 0)], trio(dof), frame);
  assert.equal(refs.verdict, 'reference disagreement');
  const missingGain = judgePostFrame(trio(on), trio(off), [bloom, bloom, off], trio(dof), frame);
  assert.equal(missingGain.verdict, 'reference disagreement');
  assert.equal(missingGain.post?.bloom?.references.worstRingPercent, null);
  assert.match(missingGain.note, /unbounded \(zero gain\)/);
});

test('the combined fixture rejects a candidate that only runs one effect', () => {
  const off = picture(0, 0), bloom = picture(12, 0), dof = picture(0, 10), both = picture(12, 10);
  const result = judgePostFrame([bloom, both, both], trio(off), trio(bloom), trio(dof), frame);
  assert.equal(result.verdict, 'differs');
  assert.match(result.note, /single-effect control/);
});

test('the depth gate rejects a sharp far and near plane even if the candidates agree', () => {
  const off = picture(0, 0), on = picture(0, 10);
  const result = judgePostFrame(trio(on), trio(off), null, trio(off), frame);
  assert.equal(result.verdict, 'reference disagreement');
  assert.match(result.note, /edge stayed sharp/);
});
