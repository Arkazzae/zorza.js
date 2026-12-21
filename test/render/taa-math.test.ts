// The TAA resolve as the CPU computes it (src/render/taa-math.ts, the shader's twin): a cut gives the current frame
// exactly, stationary detail survives, newly uncovered pixels take no trail of what moved away, the sky follows the
// camera through the reprojection, and the jitter sequence stays inside the pixel.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import * as mat4 from '../../src/core/math/mat4.ts';
import {
  TAA_ALPHA, TAA_INVALID_VELOCITY, TAA_JITTER_LENGTH, TAA_RG11B10_CHROMA, taaBeginFrame, taaJitter, taaJitterLength, taaResolve, type TaaClock, type TaaFrame,
} from '../../src/render/taa-math.ts';
import { createViewRecord } from '../../src/render/view-record.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';

const W = 16, H = 12;
const IDENTITY = mat4.create();

function frame(paint: (x: number, y: number) => [number, number, number, number], options: Partial<TaaFrame> = {}): TaaFrame {
  const color = new Float32Array(W * H * 4), depth = new Float32Array(W * H).fill(0.5), velocity = new Float32Array(W * H * 2);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) color.set(paint(x, y), (y * W + x) * 4);
  return { width: W, height: H, renderWidth: W, renderHeight: H, color, depth, velocity, reproject: IDENTITY, ...options };
}

const checker = (x: number, y: number): [number, number, number, number] => ((x + y) & 1 ? [1, 0.2, 0.1, 1] : [0.05, 0.3, 0.9, 1]);

test('a reset, or no history, gives the current frame exactly', () => {
  const f = frame(checker), out = new Float32Array(W * H * 4);
  taaResolve(f, null, false, out);
  assert.deepEqual(out, f.color);
  const other = frame(() => [3, 3, 3, 0.5]);
  out.fill(0);
  taaResolve(f, { color: other.color, renderWidth: W, renderHeight: H }, true, out);
  assert.deepEqual(out, f.color);
});

test('stationary detail survives: a still image over its own history stays itself, a one-pixel checker included', () => {
  const f = frame(checker), out = new Float32Array(W * H * 4);
  taaResolve(f, { color: f.color, renderWidth: W, renderHeight: H }, false, out);
  for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i] - f.color[i]) < 1e-6, `${i}: ${out[i]} vs ${f.color[i]}`);
});

test('newly uncovered pixels take no trail: history of what moved away is clipped to what the pixel shows now', () => {
  // Last frame a bright square covered x 4..7; now it is at x 8..11 and the background shows where it was.
  const background: [number, number, number, number] = [0.2, 0.25, 0.3, 1], bright: [number, number, number, number] = [8, 6, 2, 1];
  const before = frame((x) => (x >= 4 && x <= 7 ? bright : background));
  const velocity = new Float32Array(W * H * 2), depth = new Float32Array(W * H).fill(0.2);
  for (let y = 0; y < H; y++) for (let x = 8; x <= 11; x++) { velocity[(y * W + x) * 2] = 4; depth[y * W + x] = 0.8; }
  const now = frame((x) => (x >= 8 && x <= 11 ? bright : background), { velocity, depth });
  const out = new Float32Array(W * H * 4);
  taaResolve(now, { color: before.color, renderWidth: W, renderHeight: H }, false, out);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 4; x <= 6; x++) {
      const o = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) assert.ok(Math.abs(out[o + k] - background[k]) < 1e-3, `(${x}, ${y}) channel ${k}: ${out[o + k]}`);
    }
    // The square itself, followed by its velocity, keeps its colour.
    const o = (y * W + 9) * 4;
    assert.ok(Math.abs(out[o] - bright[0]) < 1e-3, `square at (9, ${y}): ${out[o]}`);
  }
});

test('a pixel without a valid previous position, or one that came from outside last frame, takes the current colour', () => {
  const velocity = new Float32Array(W * H * 2);
  velocity[(5 * W + 5) * 2] = TAA_INVALID_VELOCITY;
  velocity[(5 * W + 0) * 2] = 3; // from x = −2.5
  const f = frame(checker, { velocity });
  const old = frame(() => [0, 0, 0, 1]), out = new Float32Array(W * H * 4);
  taaResolve(f, { color: old.color, renderWidth: W, renderHeight: H }, false, out);
  // The marked pixel is the nearest of its neighbourhood only if its depth is: give every pixel the same depth, and
  // the first nearest found is the top-left neighbour; mark the whole neighbourhood instead.
  const marked = new Float32Array(W * H * 2);
  for (let y = 4; y <= 6; y++) for (let x = 4; x <= 6; x++) marked[(y * W + x) * 2] = TAA_INVALID_VELOCITY;
  taaResolve(frame(checker, { velocity: marked }), { color: old.color, renderWidth: W, renderHeight: H }, false, out);
  assert.deepEqual([...out.subarray((5 * W + 5) * 4, (5 * W + 5) * 4 + 4)], [...f.color.subarray((5 * W + 5) * 4, (5 * W + 5) * 4 + 4)]);
});

test('the sky follows the camera: background pixels are reprojected through last frame\'s view-projection', () => {
  // The camera turned so the sky moved 2 pixels right: last frame's pixel x is this frame's x − 2.
  const shift = mat4.create();
  shift[12] = -2 * 2 / W; // in NDC: x_prev = x_now − 4 / W
  const sky = (x: number): [number, number, number, number] => [x / W, 0.5, 1 - x / W, 1];
  const before = frame((x) => sky(x + 2));
  const now = frame((x) => sky(x), { depth: new Float32Array(W * H), reproject: shift });
  const out = new Float32Array(W * H * 4);
  taaResolve(now, { color: before.color, renderWidth: W, renderHeight: H }, false, out);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 3; x++) {
      const o = (y * W + x) * 4;
      assert.ok(Math.abs(out[o] - now.color[o]) < 1e-6, `(${x}, ${y}): ${out[o]} vs ${now.color[o]}`);
    }
  }
  // Without the reprojection the history would be 2 pixels off, and the blend would show it.
  taaResolve(frame((x) => sky(x), { depth: new Float32Array(W * H) }), { color: before.color, renderWidth: W, renderHeight: H }, false, out);
  const o = (6 * W + 6) * 4;
  assert.ok(Math.abs(out[o] - now.color[o]) > 0.01);
});

test('the blend takes TAA_ALPHA of the current frame where history agrees with the neighbourhood', () => {
  const f = frame(() => [1, 1, 1, 1]);
  const h = frame(() => [1, 1, 1, 1]);
  const out = new Float32Array(W * H * 4);
  taaResolve(f, { color: h.color, renderWidth: W, renderHeight: H }, false, out);
  assert.equal(out[0], 1);
  assert.ok(TAA_ALPHA > 0 && TAA_ALPHA < 0.5);
});

test('the jitter stays inside the pixel, cycles, and averages near the centre', () => {
  const out = new Float64Array(2);
  let sx = 0, sy = 0;
  for (let f = 0; f < TAA_JITTER_LENGTH; f++) {
    taaJitter(f, out);
    assert.ok(Math.abs(out[0]) < 0.5 && Math.abs(out[1]) < 0.5);
    sx += out[0]; sy += out[1];
  }
  assert.ok(Math.abs(sx / TAA_JITTER_LENGTH) < 0.1 && Math.abs(sy / TAA_JITTER_LENGTH) < 0.1);
  const a = new Float64Array(2);
  taaJitter(TAA_JITTER_LENGTH + 3, a);
  taaJitter(3, out);
  assert.deepEqual(a, out);
});

/** The jitter as 0.7.1 computed it (Halton (2, 3) from its second point, 8 long): native size keeps it value for value. */
function jitter071(frame: number): [number, number] {
  const halton = (index: number, base: number): number => {
    let f = 1, r = 0;
    for (let i = index; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
    return r;
  };
  const i = (frame % 8) + 1;
  return [halton(i, 2) - 0.5, halton(i, 3) - 0.5];
}

function clock(): TaaClock {
  return {
    frames: 0, reset: true,
    jitter: new Float32Array(2), jitterX: 0, jitterY: 0, proj: new Float32Array(16), viewProj: new Float32Array(16),
    invViewProj: new Float32Array(16), scratch: new Float32Array(16), prevViewProj: new Float32Array(16), reproject: new Float32Array(16),
  };
}

/** The clock's jitter at frames 0 … count − 1 of one history, rasterizing `rw` pixels across into `output` (0: as many). */
function clockJitter(output: number, rw: number, count: number): [number, number][] {
  const c = clock(), record = createViewRecord(), scene = {}, out: [number, number][] = [];
  const camera = { proj: mat4.create(), view: mat4.create(), viewProj: mat4.create(), planes: new Float32Array(24) } as unknown as Camera;
  c.outputWidth = output;
  for (let f = 0; f < count; f++) {
    record.write(scene, camera, f + 1, rw, 90, 0, 0, rw, 90, true, false);
    taaBeginFrame(c, record, camera);
    assert.equal(c.frames, f);
    out.push([c.jitterX, c.jitterY]);
    c.frames++; c.reset = false;
  }
  return out;
}

test('the jitter sequence lengthens with the square of the upscale ratio in width and stays 8 at native size', () => {
  assert.equal(TAA_JITTER_LENGTH, 8);
  for (const [display, render, length] of [
    [1920, 1920, 8], [64, 64, 8], [1, 1, 8], [100, 200, 8], [0, 7, 8],
    [1920, 1280, 18], [3, 2, 18], [1920, 1440, 15],
    [1920, 960, 32], [64, 32, 32], [65, 33, 32], [3840, 1920, 32],
  ] as const) {
    assert.equal(taaJitterLength(display, render), length, `${display} from ${render}`);
  }
});

test('at native size the jitter is the 0.7.1 sequence value for value, on its own and through the frame clock', () => {
  const out = new Float64Array(2), own = new Float64Array(2);
  for (let f = 0; f < 64; f++) {
    taaJitter(f, out);
    assert.deepEqual([...out], jitter071(f));
    taaJitter(f, own, taaJitterLength(1920, 1920));
    assert.deepEqual([...own], jitter071(f));
  }
  const expected = Array.from({ length: 64 }, (_, f) => jitter071(f).map(Math.fround));
  assert.deepEqual(clockJitter(0, 160, 64), expected);
  assert.deepEqual(clockJitter(160, 160, 64), expected);
});

test('an upscaling resolve continues the same Halton points before it repeats', () => {
  const half = clockJitter(320, 160, 72), native = clockJitter(0, 160, 8);
  assert.deepEqual(half.slice(0, 8), native);
  assert.equal(new Set(half.slice(0, 32).map(String)).size, 32);
  assert.deepEqual(half.slice(32, 64), half.slice(0, 32));
  for (const [x, y] of half) assert.ok(Math.abs(x) < 0.5 && Math.abs(y) < 0.5);
  const third = clockJitter(240, 160, 19);
  assert.notDeepEqual(third[8], third[0]);
  assert.deepEqual(third[18], third[0]);
});

test('beside thin dark detail, a history off the box in chroma alone keeps the pixel\'s colour: the clip never goes beyond both', () => {
  // examples/taa-check's trail: a wall pixel beside a railing bar, where a walking character's tint lingered in
  // history. Clipped toward the mean (which the bar darkens), the pixel came out darker than both current and history.
  const bg: [number, number, number, number] = [0.3552, 0.3435, 0.3281, 1], dark: [number, number, number, number] = [0.268, 0.255, 0.242, 1];
  const paint = (x: number): [number, number, number, number] => (x === 9 ? dark : bg);
  const f = frame(paint);
  const history = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) history.set(paint(x), (y * W + x) * 4);
  const at = (5 * W + 8) * 4;
  history.set([0.3572, 0.3435, 0.3261, 1], at);
  const out = new Float32Array(W * H * 4);
  taaResolve(f, { color: history, renderWidth: W, renderHeight: H }, false, out);
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(out[at + k] - bg[k]) < 2e-3, `channel ${k}: ${out[at + k]} against ${bg[k]}`);
  // Any neighbourhood and history: each channel of the result lies between the current colour and the history.
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 300; i++) {
    const cells: [number, number, number, number][] = Array.from({ length: W * H }, () => [rnd() * 2, rnd() * 2, rnd() * 2, 1]);
    const g = frame((x, y) => cells[y * W + x]);
    const h = new Float32Array(W * H * 4);
    for (let p = 0; p < W * H; p++) h.set([rnd() * 2, rnd() * 2, rnd() * 2, 1], p * 4);
    const o = new Float32Array(W * H * 4);
    taaResolve(g, { color: h, renderWidth: W, renderHeight: H }, false, o);
    for (let p = 0; p < W * H; p++) {
      for (let k = 0; k < 3; k++) {
        const c = cells[p][k], v = h[p * 4 + k], r = o[p * 4 + k];
        assert.ok(r >= Math.min(c, v) - 1e-4 && r <= Math.max(c, v) + 1e-4, `case ${i} pixel ${p} channel ${k}: ${r} outside [${c}, ${v}]`);
      }
    }
  }
});

test('over exact greys, history a grey kept through rg11b10ufloat survives the clip, and a tint off its rounding does not', () => {
  // examples/flight-check's bright-edge probe: grey rows over a bright one, and a pixel whose history, blended from edge
  // texels the format rounded (6 mantissa bits for red and green, 5 for blue), is a lighter grey with a little chroma.
  const round = (v: number, bits: number): number => { const q = 2 ** (bits - Math.floor(Math.log2(v))); return Math.round(v * q) / q; };
  const grey: [number, number, number, number] = [0.2, 0.2, 0.2, 1], paint = (_x: number, y: number): [number, number, number, number] => (y >= 6 ? [16, 16, 16, 1] : grey);
  const at = (5 * W + 8) * 4, resolve = (h: number[], chroma: number): number[] => {
    const history = frame(paint).color, out = new Float32Array(W * H * 4);
    history.set(h, at);
    taaResolve(frame(paint, { chroma }), { color: history, renderWidth: W, renderHeight: H }, false, out);
    return [...out.subarray(at, at + 3)];
  };
  const kept = [round(0.87, 6), round(0.87, 6), round(0.87, 5), 1];
  assert.notEqual(kept[0], kept[2]);
  const [r, g, b] = resolve(kept, TAA_RG11B10_CHROMA);
  assert.ok(r > 0.75 && Math.abs(r - g) < 1e-6 && Math.abs(r - b) < 1e-6, `kept: ${r}, ${g}, ${b}`);
  // Without it the box has no chroma width, and the clip took the current grey alone.
  for (const v of resolve(kept, 0)) assert.ok(Math.abs(v - 0.2) < 1e-3, `without: ${v}`);
  // Red against green is no rounding of blue: such a tint is clipped to the grey the pixel shows, as without.
  for (const tint of [[0.9, 0.87, 0.87, 1], [0.87, 0.9, 0.87, 1], [1, 0.87, 0.6, 1]]) {
    const off = resolve(tint, TAA_RG11B10_CHROMA), plain = resolve(tint, 0);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(off[k] - 0.2) < 1e-3 && Math.abs(off[k] - plain[k]) < 1e-4, `${tint}: ${off} against ${plain}`);
  }
});

test('the rg11b10ufloat take-back reaches the worst grey one store makes and no tint past it on the same line', () => {
  // The same probe. The worst grey a single store makes: blue at the bottom of its binade, red and green one 6-bit step
  // above it, at 2⁻⁷ · 256 / 259 of its luma in Co (taa-math.ts). A wider allowance would let a tint along the same
  // line through, blue against yellow, that no rounding of a grey makes.
  const paint = (_x: number, y: number): [number, number, number, number] => (y >= 6 ? [16, 16, 16, 1] : [0.2, 0.2, 0.2, 1]);
  const at = (5 * W + 8) * 4, resolve = (h: number[]): number[] => {
    const history = frame(paint).color, out = new Float32Array(W * H * 4);
    history.set(h, at);
    taaResolve(frame(paint, { chroma: TAA_RG11B10_CHROMA }), { color: history, renderWidth: W, renderHeight: H }, false, out);
    return [...out.subarray(at, at + 3)];
  };
  const worst = [1 + 2 ** -6, 1 + 2 ** -6, 1, 1], luma = (worst[0] + 2 * worst[1] + worst[2]) / 4;
  assert.equal((worst[0] - worst[2]) / 2 / luma, 2 ** -7 * 256 / 259);
  const [r, g, b] = resolve(worst);
  assert.ok(r > 0.8 && Math.abs(r - g) < 1e-6 && Math.abs(r - b) < 1e-6, `worst grey kept: ${r}, ${g}, ${b}`);
  // Half the bound again along Co = 2 · Cg at the same luma (red = green, blue below): clipped to the grey the pixel shows.
  const co = 1.5 * 2 ** -7 * luma, tint = [luma + co / 2, luma + co / 2, luma - 1.5 * co, 1];
  for (const v of resolve(tint)) assert.ok(Math.abs(v - 0.2) < 1e-3, `tint past the bound: ${resolve(tint)}`);
});
