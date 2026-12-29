// The temporal histories are half floats, and how a device converts an f32 to one is not fixed: rounding to the
// nearest, or cutting off (as the Vulkan device these pictures were measured on does). The rounding the three shaders do
// before the store is read out of their texts and run here against both conversions.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { TAA_FRAGMENT_GLSL } from '../../shaders/gl/taa.glsl.ts';
import taa from '../../shaders/taa.wgsl.ts';
import { UPSCALE_ACCUMULATE_WGSL } from '../../shaders/upscale.wgsl.ts';

const nearest = Math.f16round;
/** Toward zero: the next half float inward when the nearest one is farther from zero. */
function cut(x: number): number {
  const r = Math.f16round(x);
  if (Math.abs(r) <= Math.abs(x)) return r;
  const half = new Float16Array([r]), bits = new Uint16Array(half.buffer);
  bits[0]--;
  return half[0];
}

/** The `storable` of one shader text as a function of one channel. */
function storable(source: string): (v: number) => number {
  const found = /clamp\(v, vec4f?\(-([\d.]+)\), vec4f?\(([\d.]+)\)\);\n.*\+ [a-z0-9]+\((\d+)u\)\) & [a-z0-9]+\((\d+)u\)\);/.exec(source);
  assert.ok(found, 'the rounding');
  const [lo, hi, add, mask] = [-found[1], +found[2], +found[3], +found[4]];
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  return (v) => {
    f[0] = Math.min(Math.max(v, lo), hi);
    u[0] = (u[0] + add) & mask;
    return f[0];
  };
}

const SHADERS = [['upscale', UPSCALE_ACCUMULATE_WGSL], ['TAA', taa], ['TAA, WebGL 2', TAA_FRAGMENT_GLSL]] as const;

test('every store of a history goes through the rounding', () => {
  assert.deepEqual(UPSCALE_ACCUMULATE_WGSL.match(/textureStore\(historyOut, o, .*;/g)?.map((line) => line.includes('storable(')), [true, true]);
  assert.match(taa, /return storable\(vec4f\(c\.rgb \* wc \+ hc \* wh, /);
  assert.match(TAA_FRAGMENT_GLSL, /fragColor = storable\(vec4\(c\.rgb \* wc \+ hc \* wh, /);
});

for (const [name, source] of SHADERS) {
  test(`${name}: a rounded value is the nearest half float and no conversion changes it`, () => {
    const round = storable(source);
    const values = [0, 1, -1, 0.1, -0.1, 1 + 0.75 / 1024, -1 - 0.75 / 1024, 1 + 0.25 / 1024, 2 - 1e-7, 1234.567, 2 ** -14, 65503.9];
    for (const v of values) {
      const r = round(v);
      assert.equal(cut(r), r, `${v} cut off`);
      assert.equal(nearest(r), r, `${v} rounded`);
      assert.equal(r, nearest(Math.fround(v)), `${v} to the nearest`);
    }
    // The top of the range stays finite, and zero stays zero.
    for (const v of [65504, 65519.9, 65520, 1e9]) assert.equal(cut(round(v)), 65504);
    assert.equal(round(-1e9), -65504);
    assert.equal(round(0), 0);
    // Below the smallest normal half float the step is 2^-24, and a cut loses less than that.
    for (const v of [2 ** -15 * 1.37, 2 ** -20 * 1.9, 1e-9]) assert.ok(Math.abs(cut(round(v)) - v) < 2 ** -24);
  });

  test(`${name}: a still picture's history ends within half a step over its weight, whichever way the device converts`, () => {
    const round = storable(source);
    /** 2,000 frames of one colour from a history at `start`, each frame's sample at weight `w`. */
    const run = (current: number, start: number, w: number, store: (v: number) => number, convert: (v: number) => number): number => {
      let h = start;
      for (let i = 0; i < 2000; i++) h = convert(store(Math.fround(current * w + h * (1 - w))));
      return h;
    };
    const as = (v: number): number => v;
    for (const w of [0.5, 0.1, 1 / 32]) {
      for (const [current, start] of [[0.75, 0.1], [0.75, 4], [3.5, 0]]) {
        const step = 2 ** (Math.floor(Math.log2(current)) - 10);
        const a = run(current, start, w, round, cut), b = run(current, start, w, round, nearest);
        assert.equal(a, b, `w ${w}, ${start} → ${current}: the same on both devices`);
        // A weight below a half cannot move the history once w times the difference is under half a step.
        const room = step * Math.max(0.5, 0.5 / w);
        assert.ok(Math.abs(a - current) <= room, `w ${w}: ${a} for ${current}, ${Math.abs(a - current) / step} steps`);
      }
      // Without the rounding, a device that cuts off stops farther below than that.
      const short = 0.75 - run(0.75, 0.1, w, as, cut);
      if (w < 0.5) assert.ok(short > 2 ** -11 * 0.5 / w, `w ${w}: ${short / 2 ** -11} steps short without the rounding`);
    }
  });
}
