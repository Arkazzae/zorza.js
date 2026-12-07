// Auto exposure over the bloom chain as the CPU computes it (src/render/exposure-math.ts, the shaders' twin), on a
// transparent canvas whose left 40 % nothing covers: the opaque meter is pulled down by the uncovered texels' tiny
// premultiplied leftovers; the transparent meter reads the covered part's straight luminance, whatever its coverage;
// with nothing covered it holds; and the adaptation snaps first, then moves at its rates within the multiplier's range.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { bloomFirstLevel, bloomDownLevel, exposureFrame, meterExposure, type ExposureState, type RgbaImage } from '../../src/render/exposure-math.ts';
import { bloomMipSizes } from '../../src/render/post-settings.ts';

const W = 160, H = 96;

/** A scene: the left `uncovered` share of the width covered by nothing (tiny premultiplied leftovers), the rest a straight colour of luminance `lum` at coverage `alpha`. */
function scene(uncovered: number, lum: number, alpha: number): RgbaImage {
  const data = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (x < uncovered * W) {
        // What a cleared target gathers: no coverage, colour a hair above zero (blended particles, filtering).
        const tiny = 2e-6 * (1 + ((x * 7 + y * 13) % 11));
        data.set([tiny, tiny, tiny, 0], o);
      } else {
        data.set([lum * alpha, lum * alpha, lum * alpha, alpha], o);
      }
    }
  }
  return { width: W, height: H, data };
}

function smallestLevel(s: RgbaImage, transparent: boolean): RgbaImage {
  const sizes = bloomMipSizes(W, H, 2, 6);
  let level = bloomFirstLevel(s, W, H, sizes[0][0], sizes[0][1], transparent);
  for (let i = 1; i < sizes.length; i++) level = bloomDownLevel(level, sizes[i][0], sizes[i][1], transparent);
  return level;
}

test('a transparent canvas: the opaque meter is pulled down by what nothing covers; the transparent one reads the covered part', () => {
  const s = scene(0.4, 0.5, 1);
  const opaque = meterExposure(smallestLevel(s, false), false, 0), transparent = meterExposure(smallestLevel(s, true), true, 0);
  assert.ok(Math.abs(transparent - Math.log2(0.5)) < 0.05, `transparent ${transparent} vs ${Math.log2(0.5)}`);
  // By the smallest level the chain has averaged the uncovered strip into its neighbours: the bias is most of a stop.
  assert.ok(opaque < transparent - 0.5, `opaque ${opaque}: biased low by the uncovered texels`);
  // A fully covered frame meters the same either way.
  const full = scene(0, 0.5, 1);
  assert.ok(Math.abs(meterExposure(smallestLevel(full, false), false, 0) - meterExposure(smallestLevel(full, true), true, 0)) < 1e-9);
});

test('the transparent meter reads straight luminance: the covered part\'s coverage does not move it', () => {
  const at = (alpha: number): number => meterExposure(smallestLevel(scene(0.4, 2, alpha), true), true, 0);
  for (const alpha of [0.25, 0.6, 1]) assert.ok(Math.abs(at(alpha) - 1) < 0.05, `coverage ${alpha}: ${at(alpha)}`);
});

test('nothing covered: the transparent meter holds the adapted value', () => {
  const empty = scene(1, 1, 1);
  assert.equal(meterExposure(smallestLevel(empty, true), true, -3.25), -3.25);
});

test('adaptation snaps on its first frame, then moves toward the metered value at its rates, within the range', () => {
  const p = { key: 0.18, min: 2 ** -4, max: 2 ** 4, snap: false, brighter: 3, darker: 1, dt: 1 / 60 };
  const dark = smallestLevel(scene(0, 0.05, 1), false), bright = smallestLevel(scene(0, 2, 1), false);
  const state: ExposureState = { adapted: 0, multiplier: 1, initialised: false, metered: 0 };
  exposureFrame(dark, false, state, p);
  assert.ok(Math.abs(state.adapted - Math.log2(0.05)) < 0.05, 'the first frame snaps');
  assert.ok(Math.abs(state.multiplier - Math.min(0.18 / 0.05, 16)) < 0.05);
  const before = state.adapted;
  exposureFrame(bright, false, state, p);
  const k = 1 - Math.exp(-p.dt * p.brighter);
  assert.ok(Math.abs(state.adapted - (before + (state.metered - before) * k)) < 1e-12, 'toward brighter at its rate');
  for (let f = 0; f < 600; f++) exposureFrame(bright, false, state, p);
  assert.ok(Math.abs(state.adapted - 1) < 0.05);
  assert.ok(Math.abs(state.multiplier - 0.09) < 0.01);
  exposureFrame(smallestLevel(scene(0, 1e4, 1), false), false, state, { ...p, snap: true });
  assert.equal(state.multiplier, 2 ** -4, 'clamped to the smallest multiplier');
});

test('the chain keeps a uniform image uniform, and a transparent chain its coverage', () => {
  const uniform = scene(0, 0.3, 0.5);
  const level = smallestLevel(uniform, true);
  for (let i = 0; i < level.width * level.height; i++) {
    assert.ok(Math.abs(level.data[i * 4] - 0.15) < 1e-6 && Math.abs(level.data[i * 4 + 3] - 0.5) < 1e-6);
  }
});
