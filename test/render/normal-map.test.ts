// normalMapFromHeight (src/render/normal-map.ts): normals against analytic height fields (a ramp, a hemisphere, a
// Gaussian bump from 8-bit heights), the edge rules ('repeat' tiles without a seam, 'clamp' is one-sided), the
// green-up convention, and the whole chain a normal-mapped surface goes through: the engine's own tangent generator
// and the forward shader's decode give the normal of the displaced surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { generateTangents, type VertexStreams } from '../../src/asset/vertex-streams.ts';
import { normalMapFromHeight, type HeightPixels, type NormalMapOptions } from '../../src/render/normal-map.ts';
import { rivetNormal } from '../../examples/shared/texture-gen.ts';

const DEG = 180 / Math.PI;

/** The normal the forward shader reads from texel i (shaders/forward.wgsl.ts): xy from R and G, z reconstructed. */
function decode(data: Uint8Array, i: number): [number, number, number] {
  const x = (data[i * 4] / 255) * 2 - 1, y = (data[i * 4 + 1] / 255) * 2 - 1;
  return [x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y))];
}

function angle(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const la = Math.hypot(a[0], a[1], a[2]), lb = Math.hypot(b[0], b[1], b[2]);
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb);
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
}

function field(w: number, h: number, fn: (x: number, y: number) => number): HeightPixels {
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = fn(x, y);
  return { width: w, height: h, data };
}

/** The largest angle between the map's normals and `expected` (tangent space, +y towards the top of the image). */
function worstAngle(map: { width: number; height: number; data: Uint8Array }, expected: (x: number, y: number) => number[] | null): number {
  let worst = 0;
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const e = expected(x, y);
      if (e !== null) worst = Math.max(worst, angle(decode(map.data, y * map.width + x), e));
    }
  }
  return worst;
}

/**
 * 8-bit storage of x and y: half a step of 2/255 in each (and 128, the nearest code to 0, reads as +1/255). With z
 * reconstructed, a normal tilted until its z is nz turns by up to this divided by nz.
 */
const QUANTISATION = Math.hypot(1 / 255, 1 / 255) * DEG;

test('output: RGBA, flat height is (128, 128, 255, 255), and B is the z that R and G leave', () => {
  const flat = normalMapFromHeight(field(4, 3, () => 0.3), { strength: 0.1 });
  assert.deepEqual([flat.width, flat.height, flat.data.length], [4, 3, 48]);
  for (let i = 0; i < 12; i++) assert.deepEqual(Array.from(flat.data.subarray(i * 4, i * 4 + 4)), [128, 128, 255, 255]);
  const bumpy = normalMapFromHeight(field(32, 32, (x, y) => Math.sin(x * 0.7) * Math.cos(y * 0.4)), { strength: 0.05 });
  for (let i = 0; i < 32 * 32; i++) {
    const [, , z] = decode(bumpy.data, i);
    assert.ok(Math.abs((bumpy.data[i * 4 + 2] / 255) * 2 - 1 - z) < 0.02, `texel ${i}: B agrees with the z the shader reconstructs`);
    assert.equal(bumpy.data[i * 4 + 3], 255);
  }
});

test('a ramp gives one exact normal everywhere with clamp, the edges included; strength is relief depth over the texture width', () => {
  for (const [w, s] of [[16, 0.05], [64, 0.05], [64, 0.4], [64, -0.2]] as const) {
    // h rises from 0 to 1 across the texture; the relief is s × width texels deep, so the slope is s·w/(w − 1) per texel.
    const map = normalMapFromHeight(field(w, 8, (x) => x / (w - 1)), { strength: s, wrap: 'clamp' });
    const slope = (s * w) / (w - 1);
    const worst = worstAngle(map, () => [-slope, 0, 1]);
    assert.ok(worst <= QUANTISATION * Math.hypot(slope, 1), `width ${w}, strength ${s}: worst ${worst.toFixed(3)}°`);
  }
  // Resolution does not change the normal: the same ramp at 32 and at 256 texels.
  const coarse = normalMapFromHeight(field(32, 4, (x) => (x + 0.5) / 32), { strength: 0.3, wrap: 'clamp' });
  const fine = normalMapFromHeight(field(256, 4, (x) => (x + 0.5) / 256), { strength: 0.3, wrap: 'clamp' });
  assert.deepEqual(Array.from(coarse.data.subarray(0, 4)), Array.from(fine.data.subarray(0, 4)));
});

test('green up: a height rising towards the bottom of the image tilts the normal towards its top (+Y), as glTF and the shaders read it', () => {
  const down = normalMapFromHeight(field(8, 8, (_x, y) => y / 7), { strength: 0.2, wrap: 'clamp' });
  const right = normalMapFromHeight(field(8, 8, (x) => x / 7), { strength: 0.2, wrap: 'clamp' });
  const inverted = normalMapFromHeight(field(8, 8, (_x, y) => y / 7), { strength: 0.2, wrap: 'clamp', invertY: true });
  for (let i = 0; i < 64; i++) {
    assert.equal(down.data[i * 4], 128);
    assert.ok(down.data[i * 4 + 1] > 128, 'rising towards larger rows: green above 128');
    assert.ok(right.data[i * 4] < 128, 'rising to the right: red below 128');
    assert.equal(right.data[i * 4 + 1], 128);
    assert.equal(inverted.data[i * 4 + 1], 255 - down.data[i * 4 + 1], 'invertY stores green down');
  }
});

test('a hemisphere bump: normals within 0.7° of the sphere\'s, and its upper half tilts green up', () => {
  const W = 96, R = 30, c = W / 2;
  // Heights in texture widths, so strength 1 makes the bump exactly R texels tall.
  const sphere = field(W, W, (x, y) => {
    const dx = x + 0.5 - c, dy = y + 0.5 - c;
    return Math.sqrt(Math.max(0, R * R - dx * dx - dy * dy)) / W;
  });
  const map = normalMapFromHeight(sphere, { strength: 1 });
  const sphereNormal = (x: number, y: number): number[] | null => {
    const dx = x + 0.5 - c, dy = y + 0.5 - c, r = Math.hypot(dx, dy);
    // Up to 0.7 R, where the stencil stays on the cap (its slope there is about 1).
    return r <= 0.7 * R ? [dx, -dy, Math.sqrt(R * R - r * r)] : null;
  };
  const worst = worstAngle(map, sphereNormal);
  assert.ok(worst < 0.7, `worst ${worst.toFixed(3)}°`);
  // Above the centre (smaller rows) the surface faces the top of the image: green over 128; left of it, red under.
  for (let y = c - 15; y < c - 5; y++) assert.ok(map.data[(y * W + c) * 4 + 1] > 140);
  for (let y = c + 5; y < c + 15; y++) assert.ok(map.data[(y * W + c) * 4 + 1] < 116);
  for (let x = c - 15; x < c - 5; x++) assert.ok(map.data[(c * W + x) * 4] < 116);
});

test('8-bit heights: a Gaussian bump read from one channel of RGBA bytes, within the budget its rounding allows', () => {
  const W = 128, c = W / 2, sigma = 12, s = 0.06;
  const hAt = (x: number, y: number): number => Math.exp(-((x + 0.5 - c) ** 2 + (y + 0.5 - c) ** 2) / (2 * sigma * sigma));
  const rgba = new Uint8Array(W * W * 4);
  const single = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const b = Math.round(hAt(x, y) * 255), i = y * W + x;
      single[i] = b;
      rgba[i * 4] = 17; rgba[i * 4 + 1] = b; rgba[i * 4 + 2] = 255 - b; rgba[i * 4 + 3] = (i * 7) & 255;
    }
  }
  const fromRgba = normalMapFromHeight({ width: W, height: W, data: rgba }, { strength: s, channel: 'g' });
  const fromSingle = normalMapFromHeight({ width: W, height: W, data: single }, { strength: s });
  assert.deepEqual(fromRgba.data, fromSingle.data, 'channel g of RGBA reads as one byte per texel');
  const fromFloat = normalMapFromHeight(field(W, W, hAt), { strength: s });
  const analytic = (x: number, y: number): number[] => {
    const dx = x + 0.5 - c, dy = y + 0.5 - c, h = hAt(x, y);
    // ∂h/∂x = −dx/σ² · h per texel; slope = s · W · that; the normal is (−slope_x, +slope_row, 1).
    return [s * W * (dx / (sigma * sigma)) * h, -s * W * (dy / (sigma * sigma)) * h, 1];
  };
  const floatWorst = worstAngle(fromFloat, analytic), byteWorst = worstAngle(fromSingle, analytic);
  // The steepest slope is s·W·h'max ≈ 0.39: rounding the height to 1/255 moves a Sobel difference by up to
  // s·W/255 ≈ 0.03 (1.7°) at worst; the float field shows the stencil's own error.
  assert.ok(floatWorst < 0.6, `float heights: worst ${floatWorst.toFixed(3)}°`);
  assert.ok(byteWorst < 1.8, `8-bit heights: worst ${byteWorst.toFixed(3)}°`);
  assert.ok(byteWorst > floatWorst);
});

test('repeat tiles: the map of a shifted tiling height is the shifted map, and its edge texels are as right as its middle', () => {
  const W = 48, H = 32;
  const tile = (x: number, y: number): number => 0.5 + 0.25 * Math.sin((2 * Math.PI * x) / W) * Math.cos((2 * Math.PI * 2 * y) / H);
  const map = normalMapFromHeight(field(W, H, tile), { strength: 0.2 });
  const sx = 13, sy = 7;
  const shifted = normalMapFromHeight(field(W, H, (x, y) => tile((x + sx) % W, (y + sy) % H)), { strength: 0.2 });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = ((y + sy) % H) * W + ((x + sx) % W), b = y * W + x;
      assert.deepEqual(Array.from(shifted.data.subarray(b * 4, b * 4 + 4)), Array.from(map.data.subarray(a * 4, a * 4 + 4)));
    }
  }
  const analytic = (x: number, y: number): number[] => {
    const ax = 2 * Math.PI / W, ay = 4 * Math.PI / H;
    const gx = 0.25 * ax * Math.cos(ax * x) * Math.cos(ay * y), gy = -0.25 * ay * Math.sin(ax * x) * Math.sin(ay * y);
    return [-0.2 * W * gx, 0.2 * W * gy, 1];
  };
  const edges = worstAngle(map, (x, y) => (x === 0 || y === 0 || x === W - 1 || y === H - 1 ? analytic(x, y) : null));
  const middle = worstAngle(map, (x, y) => (x > 0 && y > 0 && x < W - 1 && y < H - 1 ? analytic(x, y) : null));
  // At 16 texels per period (along y) the stencil reads a sine's slope 3 % low: sin(ω)/ω = 0.975 for the difference,
  // (1 + cos ω′)/2 = 0.996 for the smoothing across it; at the steepest slope here (0.94) that is about 0.85°.
  assert.ok(middle < 1.2, `middle ${middle.toFixed(3)}°`);
  assert.ok(edges <= middle + 0.01, `edges ${edges.toFixed(3)}°, no worse than the middle`);
  // The same tiling height under clamp: one-sided at the edges, so its border differs from the tiling map's.
  const clamped = normalMapFromHeight(field(W, H, tile), { strength: 0.2, wrap: 'clamp' });
  assert.notDeepEqual(clamped.data.subarray(0, 4 * W), map.data.subarray(0, 4 * W));
  assert.deepEqual(clamped.data.subarray(4 * W * 2, 4 * W * (H - 2)).filter((_, i) => i % (4 * W) >= 8 && i % (4 * W) < 4 * W - 8),
    map.data.subarray(4 * W * 2, 4 * W * (H - 2)).filter((_, i) => i % (4 * W) >= 8 && i % (4 * W) < 4 * W - 8), 'away from the edges the two agree');
  // A ramp does not tile: under repeat its edges see the far end (the seam a tiled ramp has), under clamp they do not.
  const ramp = field(16, 4, (x) => x / 15);
  const seam = normalMapFromHeight(ramp, { strength: 0.1 });
  assert.ok(seam.data[0] > 128 && seam.data[15 * 4] > 128, 'repeat: the edge columns tilt the other way');
  assert.ok(seam.data[7 * 4] < 128);
});

test('the whole chain: engine tangents and the shader\'s decode give the normal of the displaced surface, on mapped and mirrored quads', () => {
  const W = 64;
  const hUv = (u: number, v: number): number => 0.5 + 0.3 * Math.sin(2 * Math.PI * u) * Math.sin(4 * Math.PI * v);
  const dhdu = (u: number, v: number): number => 0.3 * 2 * Math.PI * Math.cos(2 * Math.PI * u) * Math.sin(4 * Math.PI * v);
  const dhdv = (u: number, v: number): number => 0.3 * 4 * Math.PI * Math.sin(2 * Math.PI * u) * Math.cos(4 * Math.PI * v);
  const strength = 0.04;
  const map = normalMapFromHeight(field(W, W, (x, y) => hUv((x + 0.5) / W, (y + 0.5) / W)), { strength });
  // A square of side L whose uv0 runs from corner p0 along eu (u) and ev (v), eu ⟂ ev: the texture covers L × L, so
  // the relief is strength × L deep, displaced along the face normal n = facing · (eu × ev) / L², which the winding
  // follows. `w` is the bitangent sign the engine's generator must find: −1 where the UVs are mirrored on the face.
  const quads: { name: string; p0: number[]; eu: number[]; ev: number[]; facing: number; w: number }[] = [
    { name: 'floor facing up, v towards +z', p0: [-1, 0, -1], eu: [2, 0, 0], ev: [0, 0, 2], facing: -1, w: 1 },
    { name: 'floor facing up, v towards −z (mirrored)', p0: [-1, 0, 1], eu: [2, 0, 0], ev: [0, 0, -2], facing: 1, w: -1 },
    { name: 'wall facing +z, v down', p0: [-1.5, 3, 0], eu: [3, 0, 0], ev: [0, -3, 0], facing: -1, w: 1 },
    { name: 'tilted', p0: [0, 0, 0], eu: [1.2, 0.9, 0], ev: [0, 0, -1.5], facing: 1, w: -1 },
  ];
  const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  for (const q of quads) {
    const L = Math.hypot(q.eu[0], q.eu[1], q.eu[2]);
    const n = cross(q.eu, q.ev).map((c) => (q.facing * c) / (L * L));
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const position = new Float32Array(12), uv0 = new Float32Array(8), normal = new Float32Array(12);
    corners.forEach(([u, v], i) => {
      for (let k = 0; k < 3; k++) position[i * 3 + k] = q.p0[k] + u * q.eu[k] + v * q.ev[k];
      uv0[i * 2] = u; uv0[i * 2 + 1] = v;
      normal.set(n, i * 3);
    });
    const indices = new Uint32Array(q.facing > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]);
    const streams: VertexStreams = { count: 4, position, normal, tangent: null, uv0, uv1: null, color: null, joints: null, weights: null };
    const t = generateTangents(streams, indices, true).streams.tangent!;
    const T = [t[0], t[1], t[2]], w = t[3];
    assert.equal(w, q.w, `${q.name}: bitangent sign`);
    const B = cross(n, T).map((c) => c * w);
    const eu = q.eu.map((c) => c / L), ev = q.ev.map((c) => c / L);
    let worst = 0;
    for (let y = 0; y < W; y++) {
      for (let x = 0; x < W; x++) {
        const u = (x + 0.5) / W, v = (y + 0.5) / W;
        // Displacement d = strength · L · h(u, v) along n; on the quad, ∂u/∂s = 1/L along eu and ∂v/∂s = 1/L along ev.
        const gu = strength * dhdu(u, v), gv = strength * dhdv(u, v);
        const expected = [0, 1, 2].map((k) => n[k] - gu * eu[k] - gv * ev[k]);
        const [tx, ty, tz] = decode(map.data, y * W + x);
        const got = [0, 1, 2].map((k) => T[k] * tx + B[k] * ty + n[k] * tz);
        worst = Math.max(worst, angle(got, expected));
      }
    }
    assert.ok(worst < 1.2, `${q.name}: worst ${worst.toFixed(3)}°`);
  }
});

test('agrees in sign with the rivet normal map the materials scene draws (examples/shared/texture-gen.ts)', () => {
  // That map's own height (copied from texture-gen.ts): rivets on a grid and a diagonal groove.
  const rivetHeight = (u: number, v: number, cells: number): number => {
    const fu = (u * cells) % 1 - 0.5, fv = (v * cells) % 1 - 0.5;
    const d = Math.hypot(fu, fv);
    const rivet = d < 0.32 ? Math.sqrt(1 - (d / 0.32) ** 2) : 0;
    const g = Math.abs(((u + v) * cells * 0.5) % 1 - 0.5);
    return rivet + (g < 0.04 ? -(1 - g / 0.04) * 0.6 : 0);
  };
  const size = 192, cells = 6, strength = 1.6;
  const theirs = new Uint8ClampedArray(size * size * 4);
  const pixel = rivetNormal(size, cells, strength);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) pixel(x, y, theirs, (y * size + x) * 4);
  // rivetNormal's slope is ∂h/∂u × strength / (cells · 4), ∂h/∂u per whole texture: strength in texture widths.
  const ours = normalMapFromHeight(field(size, size, (x, y) => rivetHeight((x + 0.5) / size, (y + 0.5) / size, cells)), { strength: strength / (cells * 4) });
  for (const c of [0, 1]) {
    let tilted = 0, agree = 0;
    for (let i = 0; i < size * size; i++) {
      const a = theirs[i * 4 + c] - 127.5, b = ours.data[i * 4 + c] - 127.5;
      if (Math.abs(a) < 12) continue;
      tilted++;
      if (Math.sign(a) === Math.sign(b)) agree++;
    }
    assert.ok(tilted > 2000);
    assert.ok(agree / tilted > 0.99, `${c === 0 ? 'red' : 'green'}: ${agree} of ${tilted} tilted texels agree`);
  }
});

test('bad input fails with an EngineError', () => {
  const ok = field(2, 2, () => 0);
  const bad = (source: unknown, options: unknown, pattern: RegExp): void => {
    assert.throws(() => normalMapFromHeight(source as HeightPixels, options as NormalMapOptions), (e: unknown) => e instanceof EngineError && pattern.test(e.message));
  };
  bad(ok, {}, /strength must be a finite number/);
  bad(ok, { strength: NaN }, /strength/);
  bad(ok, undefined, /needs options with a strength/);
  bad(ok, { strength: 1, wrap: 'mirror' }, /wrap must be 'repeat' or 'clamp'/);
  bad(ok, { strength: 1, channel: 'x' }, /channel must be/);
  bad({ width: 0, height: 2, data: new Float32Array(0) }, { strength: 1 }, /whole numbers of at least 1/);
  bad({ width: 2, height: 2, data: new Uint8Array(5) }, { strength: 1 }, /holds 5 values; 2 × 2 needs 4 \(one per texel\) or 16 \(RGBA\)/);
  bad({ width: 2, height: 2, data: new Float32Array(16) }, { strength: 1 }, /holds 16 values; 2 × 2 needs 4 \(one per texel\)$/);
  bad({ width: 2, height: 2, data: [0, 0, 0, 0] }, { strength: 1 }, /Float32Array, Uint8Array or Uint8ClampedArray/);
  bad({ width: 2, height: 1, data: new Float32Array([0, Infinity]) }, { strength: 1 }, /height 1 is not a finite number/);
  bad({ width: 4, height: 4, getContext: () => null }, { strength: 1 }, /needs a browser/);
  // A single texel, and a single row or column, have no neighbour to differentiate against: flat, under either rule.
  for (const wrap of ['repeat', 'clamp'] as const) {
    assert.deepEqual(Array.from(normalMapFromHeight(field(1, 1, () => 0.7), { strength: 1, wrap }).data), [128, 128, 255, 255]);
    const row = normalMapFromHeight(field(5, 1, (x) => x * 0.1), { strength: 0.2, wrap });
    for (let i = 0; i < 5; i++) assert.equal(row.data[i * 4 + 1], 128);
  }
});
