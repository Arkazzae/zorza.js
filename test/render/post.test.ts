import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACES_INPUT_WGSL, ACES_OUTPUT_WGSL, AGX_INSET_COLUMNS, AGX_MAX_EV, AGX_MIN_EV, AGX_POLY, debugRampValue, linearToSrgb,
  rowsToColumns, toneMap, toneMapAces, toneMapAgx, toneMapNeutral, wgslFloat, TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, TONEMAP_NEUTRAL,
  ACES_INPUT_ROWS,
} from '../../src/render/post-tonemap.ts';
import tonemapWgsl from '../../shaders/post-tonemap.wgsl.ts';
import outputWgsl from '../../shaders/output.wgsl.ts';
import { generateLut, lutFromStrip, lutIndex, neutralLut, neutralStrip, sampleLut } from '../../src/render/post-lut.ts';
import { bloomMipSizes } from '../../src/render/bloom-pass.ts';
import { dofSizes } from '../../src/render/post-dof-pass.ts';
import { allocatedSize } from '../../src/render/targets.ts';
import {
  cocAtInfinity, createPostFrame, createPostSettings, settingsFlags, toneMapperId, writePostUniforms, PostStruct, POST_FLOATS,
  FLAG_BLOOM, FLAG_DITHER, FLAG_DOF, FLAG_LUT, FLAG_SHARPEN, FLAG_VIGNETTE,
} from '../../src/render/post-settings.ts';
import { TONEMAP_NONE, TONEMAP_PBR_NEUTRAL } from '../../src/render/frame-uniforms.ts';
import { TIERS } from '../../src/render/quality.ts';

const o = new Float64Array(3);
const near = (a: number, b: number, eps: number, msg?: string): void => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b}`);

test('PBR Neutral: identity minus the toe offset below the shoulder, published shoulder above it', () => {
  // x ≥ 0.08: offset 0.04, no compression while the peak stays below 0.76.
  near(toneMapNeutral(o, 0.5, 0.5, 0.5)[0], 0.46, 1e-12);
  // x < 0.08: offset x − 6.25 x², so a grey value g maps to 6.25 g².
  near(toneMapNeutral(o, 0.05, 0.05, 0.05)[0], 6.25 * 0.05 * 0.05, 1e-12);
  // Grey 1.0: peak 0.96, d = 0.24, newPeak = 1 − d² / (peak + d − 0.76) = 1 − 0.0576 / 0.44.
  near(toneMapNeutral(o, 1, 1, 1)[0], 1 - 0.0576 / 0.44, 1e-12);
  // Monotonic and bounded by 1 on a long grey ramp.
  let prev = -1;
  for (let ev = -10; ev <= 12; ev += 0.25) {
    const v = toneMapNeutral(o, 2 ** ev, 2 ** ev, 2 ** ev)[0];
    assert.ok(v > prev && v < 1, `neutral ramp at ${ev} EV`);
    prev = v;
  }
});

test('ACES fitted (Hill): rows of both matrices sum to one, so grey follows the rational fit', () => {
  for (let r = 0; r < 3; r++) near(ACES_INPUT_ROWS[r * 3] + ACES_INPUT_ROWS[r * 3 + 1] + ACES_INPUT_ROWS[r * 3 + 2], 1, 1e-4);
  // RRTAndODTFit(1) = (1.0245786 − 0.000090537) / (0.983729 + 0.432951 + 0.238081).
  near(toneMapAces(o, 1, 1, 1)[1], (1.0245786 - 0.000090537) / 1.654761, 2e-4);
  near(toneMapAces(o, 0.18, 0.18, 0.18)[1], 0.1056, 5e-4);
  assert.equal(toneMapAces(o, 0, 0, 0)[0], 0, 'black clamps to 0');
  near(toneMapAces(o, 1e4, 1e4, 1e4)[0], 1, 1e-3);
});

test('AgX: mid grey lands at display 0.5 (log encoding + sigmoid), saturated warm colours keep their hue order', () => {
  // log2(0.18) normalised over [MIN_EV, MAX_EV] ≈ 0.606; the sigmoid gives ≈ 0.497 display-encoded.
  const x = (Math.log2(0.18) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV);
  near(x, 0.60606, 1e-4);
  let p = 0;
  for (const c of AGX_POLY) p = p * x + c;
  near(p, 0.4968, 5e-4);
  near(Math.pow(toneMapAgx(o, 0.18, 0.18, 0.18)[0], 1 / 2.2), 0.4968, 2e-3);
  const [r, g, b] = toneMapAgx(o, 4, 1.2, 0.2);
  assert.ok(r > g && g > b, 'orange stays orange');
  // Inset matrix columns are the published GLSL mat3 columns.
  assert.equal(AGX_INSET_COLUMNS.length, 9);
});

test('tone mapper ids match the frame uniform constants and dispatch to the right operator', () => {
  assert.equal(TONEMAP_NEUTRAL, TONEMAP_PBR_NEUTRAL);
  assert.equal(TONEMAP_LINEAR, TONEMAP_NONE);
  assert.equal(toneMapperId('neutral'), TONEMAP_NEUTRAL);
  assert.equal(toneMapperId('aces'), TONEMAP_ACES);
  assert.equal(toneMapperId('agx'), TONEMAP_AGX);
  assert.equal(toneMapperId('none'), TONEMAP_LINEAR);
  assert.deepEqual([...toneMap(o, TONEMAP_LINEAR, 2, 3, 4)], [2, 3, 4]);
  const a = [...toneMap(new Float64Array(3), TONEMAP_ACES, 0.7, 0.3, 0.1)];
  assert.deepEqual(a, [...toneMapAces(new Float64Array(3), 0.7, 0.3, 0.1)]);
});

test('sRGB encoding reference points', () => {
  near(linearToSrgb(0), 0, 1e-12);
  near(linearToSrgb(0.0031308), 0.04045, 1e-5);
  near(linearToSrgb(0.5), 0.735357, 1e-5);
  near(linearToSrgb(1), 1, 1e-9);
});

test('WGSL tone mappers and debug ramp are generated from the TypeScript constants', () => {
  assert.ok(tonemapWgsl.includes(ACES_INPUT_WGSL) && tonemapWgsl.includes(ACES_OUTPUT_WGSL));
  assert.equal(ACES_INPUT_WGSL, `mat3x3f(${rowsToColumns(ACES_INPUT_ROWS).map(wgslFloat).join(', ')})`);
  for (const c of AGX_POLY) assert.ok(tonemapWgsl.includes(wgslFloat(c)), `poly ${c}`);
  assert.ok(tonemapWgsl.includes(wgslFloat(AGX_MIN_EV)) && tonemapWgsl.includes(wgslFloat(AGX_MAX_EV)));
  assert.ok(outputWgsl.includes(tonemapWgsl), 'the output pass embeds the chunk');
  // Ramp CPU twin: band 0 is white at 2^(−8 + 14 u); the last band is a dark linear gradient.
  near(debugRampValue(o, 0.5, 0.01)[0], 2 ** -1, 1e-12);
  near(debugRampValue(o, 0.5, 0.99)[0], 0.025, 1e-12);
});

test('LUT indexing: red fastest, then green, then blue (3D upload order)', () => {
  assert.equal(lutIndex(4, 0, 0, 0), 0);
  assert.equal(lutIndex(4, 1, 0, 0), 4);
  assert.equal(lutIndex(4, 0, 1, 0), 16);
  assert.equal(lutIndex(4, 1, 2, 3), ((3 * 4 + 2) * 4 + 1) * 4);
  const n = neutralLut(17);
  assert.equal(n.data.length, 17 ** 3 * 4);
  const i = lutIndex(17, 16, 8, 4);
  assert.deepEqual([...n.data.subarray(i, i + 4)], [255, Math.round((8 / 16) * 255), Math.round((4 / 16) * 255), 255]);
});

test('LUT strips: horizontal and vertical neutral strips round-trip to the neutral LUT', () => {
  const size = 8;
  const strip = neutralStrip(size);
  assert.equal(strip.width, 64); assert.equal(strip.height, 8);
  assert.deepEqual(lutFromStrip(strip.pixels, strip.width, strip.height).data, neutralLut(size).data);
  // Vertical layout: slice b stacked below slice b − 1.
  const vertical = new Uint8Array(strip.pixels.length);
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const src = (g * strip.width + r + b * size) * 4, dst = ((g + b * size) * size + r) * 4;
    vertical.set(strip.pixels.subarray(src, src + 4), dst);
  }
  assert.deepEqual(lutFromStrip(vertical, size, size * size).data, neutralLut(size).data);
  assert.throws(() => lutFromStrip(strip.pixels, 60, 8), /expected size²/);
});

test('LUT lookup (CPU twin of the shader mapping) is the identity on the neutral LUT and applies a generated grade', () => {
  const neutral = neutralLut(32);
  for (const c of [[0, 0, 0], [1, 1, 1], [0.21, 0.5, 0.93], [0.999, 0.001, 0.4]]) {
    sampleLut(o, neutral, c[0], c[1], c[2]);
    for (let k = 0; k < 3; k++) near(o[k], c[k], 1 / 255);
  }
  const invert = generateLut(16, rgb => { rgb[0] = 1 - rgb[0]; });
  sampleLut(o, invert, 0.25, 0.5, 0.75);
  near(o[0], 0.75, 1 / 255); near(o[1], 0.5, 1 / 255); near(o[2], 0.75, 1 / 255);
});

test('bloom mip sizes follow the canvas, the divisor and the knob, with the WebGPU mip rule', () => {
  assert.deepEqual(bloomMipSizes(1920, 1080, 2, 6), [[960, 540], [480, 270], [240, 135], [120, 67], [60, 33], [30, 16]]);
  assert.deepEqual(bloomMipSizes(2560, 1664, 2, 6), [[1280, 832], [640, 416], [320, 208], [160, 104], [80, 52], [40, 26]]);
  assert.deepEqual(bloomMipSizes(1920, 1080, 4, 4), [[480, 270], [240, 135], [120, 67], [60, 33]]);
  assert.deepEqual(bloomMipSizes(3, 2, 2, 6), [[1, 1]]);
  assert.equal(bloomMipSizes(64, 64, 2, 0).length, 0);
  assert.equal(bloomMipSizes(16, 4, 2, 10).length, 4, 'never more levels than the largest side allows');
});

test('targets and depth-of-field sizes', () => {
  assert.equal(allocatedSize(1920, 1), 1920);
  assert.equal(allocatedSize(1920, 0.85), 1632);
  assert.equal(allocatedSize(1, 0.5), 1);
  assert.deepEqual(dofSizes(1920, 1080), { half: [960, 540], tiles: [60, 34] });
  assert.deepEqual(dofSizes(2560, 1664), { half: [1280, 832], tiles: [80, 52] });
});

test('settings flags: defaults switch on only LUT (dropped while the LUT is neutral) and dither', () => {
  const s = createPostSettings();
  assert.equal(settingsFlags(s, false), FLAG_LUT | FLAG_DITHER);
  assert.equal(settingsFlags(s, true), FLAG_LUT | FLAG_DITHER | FLAG_SHARPEN, 'sharpening only when upscaling');
  s.bloom = 0.05; s.vignette = 0.2; s.depthOfField = true; s.dither = 0;
  assert.equal(settingsFlags(s, false), FLAG_LUT | FLAG_BLOOM | FLAG_VIGNETTE | FLAG_DOF);
});

test('post uniform: full-resolution frames do not clamp; scaled frames clamp to the last rendered texel', () => {
  const f32 = new Float32Array(POST_FLOATS), u32 = new Uint32Array(f32.buffer);
  const s = createPostSettings(), p = createPostFrame();
  const at = (field: string): number => PostStruct.offset[field] >> 2;
  p.canvasWidth = 1920; p.canvasHeight = 1080; p.allocWidth = 1920; p.allocHeight = 1080; p.renderWidth = 1920; p.renderHeight = 1080;
  p.bloomWidth = 960; p.bloomHeight = 540; p.flags = FLAG_DITHER; p.frame = 77;
  writePostUniforms(f32, u32, s, p);
  assert.deepEqual([...f32.subarray(at('sceneUv'), at('sceneUv') + 4)], [1, 1, 1, 1]);
  assert.equal(u32[at('mode') + 1], FLAG_DITHER);
  assert.equal(u32[at('mode') + 2], 77, 'grain seed follows the frame when grainSeed < 0');
  near(f32[at('bloom') + 2] * 1920, 1, 1e-6, 'first downsample taps one scene texel apart at half resolution');
  p.renderWidth = 1344; p.renderHeight = 756;
  writePostUniforms(f32, u32, s, p);
  near(f32[at('sceneUv')], 1344 / 1920, 1e-6);
  near(f32[at('sceneUv') + 2], 1343.5 / 1920, 1e-6);
  near(f32[at('sceneUv') + 3], 755.5 / 1080, 1e-6);
  near(f32[at('bloom') + 2] * 1920, 0.5 * 1344 / 960, 1e-5, 'never wider than half a bloom texel');
  s.grainSeed = 5;
  writePostUniforms(f32, u32, s, p);
  assert.equal(u32[at('mode') + 2], 5);
});

test('depth of field: circle of confusion follows the thin lens', () => {
  const fov = (50 * Math.PI) / 180;
  const focalPx = 1080 / (2 * Math.tan(fov / 2));
  near(cocAtInfinity(fov, 0.05, 5, 1080), (0.05 / 5) * focalPx * 0.5, 1e-9);
  // Narrower field of view (longer lens) → proportionally more blur.
  assert.ok(cocAtInfinity(fov / 2, 0.05, 5, 1080) > 2 * cocAtInfinity(fov, 0.05, 5, 1080));
  assert.equal(cocAtInfinity(fov, 0, 5, 1080), 0);
});

test('quality tiers: depth of field off below high; bloom and resolution knobs are sane', () => {
  assert.equal(TIERS.low.depthOfField, false);
  assert.equal(TIERS.medium.depthOfField, false);
  assert.equal(TIERS.high.depthOfField, true);
  assert.equal(TIERS.ultra.depthOfField, true);
  for (const [name, k] of Object.entries(TIERS)) {
    assert.ok(k.bloomDivisor === 2 || k.bloomDivisor === 4, name);
    assert.ok(k.minRenderScale > 0 && k.minRenderScale <= k.maxRenderScale && k.maxRenderScale <= 1, name);
    assert.ok(k.depthOfField ? k.dofSamples >= 8 : true, name);
  }
});
