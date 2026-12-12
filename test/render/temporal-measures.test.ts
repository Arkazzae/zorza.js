// The measures and expectations of the TAA and SSR check pages (examples/shared/temporal-measures.ts,
// examples/ssr-check/expected.ts): the supersampled reference's linear-light average, the trail check against the
// TAA twin's own resolve, shimmer and detail, the display-RGB distance against the bench's, and where the SSR twin
// puts a prop's reflection in the pages' scenes.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { comparePictures } from '../../bench/quality/metrics.ts';
import { TAA_ALPHA, taaResolve, type TaaFrame } from '../../src/render/taa-math.ts';
import { SSR_MAX_ROUGHNESS } from '../../examples/support/ssr/ssr-math.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { castFrame, expectedReflection, mul4, reflectionMask, type ExpectedScene } from '../../examples/ssr-check/expected.ts';
import { MIRROR_EYE, MIRROR_HEIGHTS, MIRROR_TARGET, mapScene, mapTarget, MAP_HEIGHT, MAP_OFFSET, MAP_PAN_FRAMES, mirrorProps, mirrorScene, MIRROR_PROP_HALF } from '../../examples/ssr-check/layout.ts';
import {
  boundaryCount, boxDownsample, centroid, countMask, decodeSrgbByte, differenceMask, dilate, displayRgbDistance, encodeSrgbByte, gradientEnergy,
  invert4, iouFloor, maskIoU, meanAbsError, neighbourhoodRange, projectToPixels, shimmer, trailCheck,
} from '../../examples/shared/temporal-measures.ts';

const rgba = (w: number, h: number, fn: (x: number, y: number) => number[]): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.set(fn(x, y), (y * w + x) * 4);
  return out;
};

test('the supersampled reference averages k × k blocks in linear light', () => {
  // A 2 × 1 output from a 4 × 2 source: the left block half black half white, the right block uniform.
  const src = rgba(4, 2, (x) => (x === 0 ? [0, 0, 0, 255] : x === 1 ? [255, 255, 255, 255] : [100, 150, 200, 128]));
  const out = boxDownsample(src, 2, 1, 2);
  const half = encodeSrgbByte(0.5);
  assert.deepEqual(Array.from(out), [half, half, half, 255, 100, 150, 200, 128]);
  assert.equal(half, 188, 'linear 0.5 is sRGB 188, not 128: light is averaged, not bytes');
  for (let b = 0; b < 256; b++) assert.equal(encodeSrgbByte(decodeSrgbByte(b)), b);
});

test('neighbourhood ranges, difference masks and dilation', () => {
  const img = rgba(5, 5, (x, y) => (x === 2 && y === 2 ? [90, 10, 10, 255] : [10, 10, 10, 255]));
  const range = neighbourhoodRange(img, 5, 5);
  assert.equal(range[0], 0);
  assert.equal(range[1 * 5 + 1], 80);
  assert.equal(range[2 * 5 + 2], 80);
  const flat = rgba(5, 5, () => [10, 10, 10, 255]);
  const m = differenceMask(img, flat, 5, 5, 2);
  assert.equal(countMask(m), 1);
  assert.equal(countMask(dilate(m, 5, 5, 1)), 9);
  assert.equal(countMask(dilate(m, 5, 5, 2)), 25);
});

/** One frame for the CPU resolve: an object (colour 1) over a flat background (0.2) at columns [x0, x0 + width). */
function frameWith(w: number, h: number, x0: number, width: number): TaaFrame {
  const color = new Float32Array(w * h * 4), depth = new Float32Array(w * h), velocity = new Float32Array(w * h * 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, on = x >= x0 && x < x0 + width;
    color.set(on ? [1, 0.2, 0.2, 1] : [0.2, 0.2, 0.2, 1], p * 4);
    depth[p] = on ? 0.5 : 0.1;
    // The object moves right by 2 pixels a frame; the background is still.
    velocity[p * 2] = on ? 2 : 0;
  }
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  return { width: w, height: h, renderWidth: w, renderHeight: h, color, depth, velocity, reproject: identity };
}

const toBytes = (c: Float32Array): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(c.length);
  for (let i = 0; i < c.length; i++) out[i] = (i & 3) === 3 ? Math.round(c[i] * 255) : encodeSrgbByte(c[i]);
  return out;
};

test('the trail check passes the twin\'s resolve and catches a resolve that keeps history unclipped', () => {
  const w = 24, h = 8;
  // History: the object at columns 4–9 accumulated; now it is at 6–11, so columns 4–5 are newly uncovered.
  const before = frameWith(w, h, 4, 6), now = frameWith(w, h, 6, 6);
  const history = { color: before.color, renderWidth: w, renderHeight: h };
  const resolved = new Float32Array(w * h * 4);
  taaResolve(now, history, false, resolved);
  const ref = toBytes(now.color), taa = toBytes(resolved);
  const covered = (f: TaaFrame): Uint8Array => { const m = new Uint8Array(w * h); for (let p = 0; p < w * h; p++) if (f.color[p * 4] > 0.5) m[p] = 1; return m; };
  const near = dilate(covered(now), w, h, 0), uncovered = new Uint8Array(w * h);
  const was = covered(before);
  for (let p = 0; p < w * h; p++) if (was[p] && !near[p]) uncovered[p] = 1;
  assert.equal(countMask(uncovered), 2 * h);
  // Column 4 has a flat neighbourhood now (columns 3–5 are background); column 5 touches the object at 6.
  const twin = trailCheck(taa, ref, uncovered, neighbourhoodRange(ref, w, h), w, h, 4, 2);
  assert.equal(twin.judged, h);
  assert.equal(twin.edgeUncovered, h);
  assert.equal(twin.trail, 0, twin.at);
  // A resolve without the clip keeps 90% of the object's colour there: a trail.
  const naive = new Float32Array(w * h * 4);
  for (let i = 0; i < naive.length; i++) naive[i] = TAA_ALPHA * now.color[i] + (1 - TAA_ALPHA) * before.color[i];
  const caught = trailCheck(toBytes(naive), ref, uncovered, neighbourhoodRange(ref, w, h), w, h, 4, 2);
  assert.equal(caught.trail, h);
});

test('shimmer, detail and error measures', () => {
  const a = rgba(4, 4, (x) => (x < 2 ? [0, 0, 0, 255] : [200, 200, 200, 255]));
  const b = rgba(4, 4, (x) => (x < 3 ? [0, 0, 0, 255] : [200, 200, 200, 255]));
  const all = new Uint8Array(16).fill(1);
  assert.equal(shimmer([a, a, a], [a, a, a], all), 0);
  // A flicker the reference does not have.
  assert.ok(shimmer([a, b, a], [a, a, a], all) > 0);
  assert.equal(shimmer([a, b, a], [a, b, a], all), 0);
  assert.equal(gradientEnergy(rgba(4, 4, () => [50, 50, 50, 255]), 4, 4), 0);
  assert.ok(gradientEnergy(a, 4, 4) > 0);
  assert.equal(meanAbsError(a, a), 0);
  assert.equal(meanAbsError(a, b), (4 * 200 * 3) / (16 * 3));
});

test('masks: IoU, boundary, the IoU floor and the centroid', () => {
  const m = new Uint8Array(100);
  for (let y = 2; y < 8; y++) for (let x = 2; x < 8; x++) m[y * 10 + x] = 1;
  assert.equal(countMask(m), 36);
  assert.equal(boundaryCount(m, 10, 10), 20);
  assert.equal(iouFloor(m, 10, 10, 1), (36 - 20) / (36 + 20));
  // The same square moved by one pixel stays above the floor.
  const moved = new Uint8Array(100);
  for (let y = 2; y < 8; y++) for (let x = 3; x < 9; x++) moved[y * 10 + x] = 1;
  assert.ok(maskIoU(m, moved) >= iouFloor(m, 10, 10, 1));
  assert.deepEqual(centroid(m, 10), [5, 5]);
  assert.equal(maskIoU(new Uint8Array(4), new Uint8Array(4)), 1);
});

test('the display-RGB distance is the bench\'s', () => {
  const w = 70, h = 50;
  let seed = 7;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % 256; };
  const a = rgba(w, h, () => [rnd(), rnd(), rnd(), 255]), b = rgba(w, h, (x, y) => (x < 20 && y < 20 ? [0, 0, 0, 255] : [rnd(), rnd(), rnd(), 255]));
  const rgb = (p: Uint8ClampedArray): Uint8Array => { const out = new Uint8Array(w * h * 3); for (let i = 0; i < w * h; i++) out.set(p.subarray(i * 4, i * 4 + 3), i * 3); return out; };
  const bench = comparePictures({ width: w, height: h, rgb: rgb(a) }, { width: w, height: h, rgb: rgb(b) });
  const ours = displayRgbDistance(a, b, w, h);
  assert.ok(Math.abs(ours.mean - bench.coveredMad) < 1e-9, `${ours.mean} vs ${bench.coveredMad}`);
  assert.ok(Math.abs(ours.local - bench.worstTile) < 1e-9, `${ours.local} vs ${bench.worstTile}`);
});

test('invert4 inverts a camera\'s view-projection', () => {
  const cam = createCamera();
  lookAt(cam, 1, 2, 5, 0, 0.5, 0);
  updateCamera(cam, 4 / 3);
  const inv = new Float64Array(16);
  assert.ok(invert4(cam.viewProj, inv));
  const id = mul4(cam.viewProj, inv);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(id[i] - (i % 5 === 0 ? 1 : 0)) < 1e-5, `${i}: ${id[i]}`);
});

const W = 320, H = 240, TRACE = { steps: 32, maxDistance: 20, thickness: 0.1 };

test('the SSR twin puts the props\' reflections on the polished patch, at the mirrored prop, moving down as they rise', () => {
  const cam = createCamera();
  lookAt(cam, ...MIRROR_EYE, ...MIRROR_TARGET);
  updateCamera(cam, W / H);
  const ys: number[] = [];
  for (const h of MIRROR_HEIGHTS) {
    const frame = castFrame(mirrorScene(h), cam, W, H);
    for (const scale of [1, 0.5]) {
      const mask = reflectionMask(expectedReflection(frame, cam.proj, TRACE, scale), 0.5);
      // Every reflected pixel is on the polished patch (left of the centre seam), none on the matte one.
      let left = 0, right = 0;
      for (let p = 0; p < mask.length; p++) if (mask[p]) { if (frame.surface[p * 4 + 2] < SSR_MAX_ROUGHNESS) left++; else right++; }
      assert.ok(left >= 100, `h ${h} scale ${scale}: ${left} reflected pixels`);
      assert.equal(right, 0);
      const at = centroid(mask, W)!;
      const [cx, cy, cz] = mirrorProps(h)[0];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const dx of [-1, 1]) for (const dy of [-1, 1]) for (const dz of [-1, 1]) {
        const q = projectToPixels(cam.viewProj, cx + dx * MIRROR_PROP_HALF, -cy + dy * MIRROR_PROP_HALF, cz + dz * MIRROR_PROP_HALF, W, H)!;
        x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);
      }
      assert.ok(at[0] >= x0 && at[0] <= x1 && at[1] >= y0 && at[1] <= y1, `h ${h}: ${at} outside ${[x0, y0, x1, y1]}`);
      if (scale === 1) ys.push(at[1]);
    }
  }
  assert.ok(ys[1] > ys[0] + 5, `raised props reflect lower: ${ys}`);
});

test('the SSR twin on the map: roughness fades the reflection, the towers leaving the screen end it', () => {
  const cam = createCamera({ projection: 'orthographic', height: MAP_HEIGHT, near: 0.1, far: 100 });
  const sums = (f: number): number[] => {
    const t = mapTarget(f);
    lookAt(cam, t[0] + MAP_OFFSET[0], t[1] + MAP_OFFSET[1], t[2] + MAP_OFFSET[2], t[0], t[1], t[2]);
    updateCamera(cam, W / H);
    const frame = castFrame(mapScene(), cam, W, H), e = expectedReflection(frame, cam.proj, TRACE, 1);
    const s = [0, 0, 0];
    for (let p = 0; p < e.length; p++) {
      if (!(frame.depth[p] > 0 && frame.surface[p * 4 + 3] > 0)) continue;
      const r = frame.surface[p * 4 + 2];
      s[r < 0.1 ? 0 : r < 0.5 ? 1 : 2] += e[p];
    }
    return s;
  };
  const start = sums(0), end = sums(MAP_PAN_FRAMES);
  assert.ok(start[0] > 100);
  // Roughness 0.4: the twin's fade from ½ SSR_MAX_ROUGHNESS to SSR_MAX_ROUGHNESS, 1 − smoothstep(0.3, 0.6, 0.4).
  const t = (0.4 - 0.3) / 0.3, fade = 1 - t * t * (3 - 2 * t);
  assert.ok(Math.abs(start[1] / start[0] - fade) < 0.02, `${start[1] / start[0]} vs ${fade}`);
  assert.equal(start[2], 0);
  assert.deepEqual(end, [0, 0, 0]);
});

test('a frame cast of an empty scene draws nothing', () => {
  const cam = createCamera();
  lookAt(cam, 0, 1, 5, 0, 0, 0);
  updateCamera(cam, 1);
  const empty: ExpectedScene = { floor: [], boxes: [] };
  const f = castFrame(empty, cam, 8, 8);
  assert.equal(f.depth.reduce((s, d) => s + d, 0), 0);
});
