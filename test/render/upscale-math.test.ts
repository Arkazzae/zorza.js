// Temporal upscaling's maths (src/render/upscale-math.ts, the CPU twin of shaders/upscale.wgsl.ts) against values
// worked out by hand.

import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { FEATURE_AO, FEATURE_BUMP } from '../../src/render/state-layout.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import forwardWgsl, { forwardModuleWgsl, MODULE_EXTENDED, MODULE_SPECULAR } from '../../shaders/forward.wgsl.ts';
import velocityWgsl from '../../shaders/taa-velocity.wgsl.ts';
import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import dofWgsl from '../../shaders/post-dof.wgsl.ts';
import { taaJitterLength } from '../../src/render/taa-math.ts';
import { materialBias, materialBiasWgsl, upscaleDofWgsl, velocityDepthWgsl } from '../../src/render/upscale-webgpu.ts';
import {
  clipHistory, depthSlope, dilate, disoccluded, historyConfidence, historyLimit, nearestSample, packMeta, reprojectOutput,
  sampleWeight, thinFeature, unpackMeta,
} from '../../src/render/upscale-math.ts';

const near = (a: number, b: number, e = 1e-9): void => assert.ok(Math.abs(a - b) <= e, `${a} is not ${b}`);

test('the jitter is taken out once: the nearest sample and its offset', () => {
  // Output 4 px over a 2 px raster: pixel 1's centre is at 1.5 / 4 = 0.375 of the screen, raster position 0.75.
  const out = new Float64Array(4);
  nearestSample(1, 1, 2, 2, 4, 4, 0.25, 0, out);
  // Jittered by +0.25, texel 1 holds position 1.5 − 0.25 = 1.25, 0.5 past the pixel; y unjittered: texel 0 at 0.5, 0.25 short.
  assert.deepEqual([...out], [1, 0, 0.5, -0.25]);
});

test('a one-pixel translation reprojects by one raster pixel, the other way, at both sizes', () => {
  const out = new Float64Array(2);
  // A 100 px raster shown 200 px wide. The surface moved one raster pixel right and two down since last frame
  // (motion = current − previous, y down), so the pixel at the centre was left of and above it.
  assert.equal(reprojectOutput(0.5, 0.5, 1, 2, 100, 50, 200, 100, out), true);
  near(out[0], 98);
  near(out[1], 46);
  // A frame whose raster was another size changes nothing: the history is at output size.
  assert.equal(reprojectOutput(0.5, 0.5, -1, 0, 100, 50, 200, 100, out), true);
  near(out[0], 102);
});

test('history outside the last image, and an invalid motion, give no history', () => {
  const out = new Float64Array(2);
  assert.equal(reprojectOutput(0.005, 0.5, 1, 0, 100, 100, 200, 200, out), false);
  assert.equal(reprojectOutput(0.5, 0.995, 0, -1, 100, 100, 200, 200, out), false);
  assert.equal(reprojectOutput(0.5, 0.5, 10000, 0, 100, 100, 200, 200, out), false);
});

test('dilation takes the nearest surface, so the pixel beside a silhouette moves with it', () => {
  // Reverse-Z: one near texel at (2, 0) of a 4 × 3 image.
  const depth = new Float32Array([0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(dilate(depth, 4, 3, 1, 1), { depth: 0.5, index: 2 });
  assert.equal(dilate(depth, 4, 3, 0, 1).depth, 0);
});

test('a surface coming towards the camera is found at its own previous depth', () => {
  // A surface 5 m away now with near 0.1 has depth 0.02; 8 m away last frame, 0.0125.
  assert.equal(disoccluded(0.0125, [0.0125, 0.0125, 0.0125, 0.0125], 0), false);
  // Expecting the depth it has now would reject it.
  assert.equal(disoccluded(0.02, [0.0125, 0.0125, 0.0125, 0.0125], 0), true);
});

test('1% of depth is one surface; a slope widens it; uncovered background is not the object that hid it', () => {
  assert.equal(disoccluded(0.01, [0.01005], 0), false);
  assert.equal(disoccluded(0.01, [0.0102], 0), true);
  assert.equal(disoccluded(0.01, [0.0105], 0.001), false);
  assert.equal(disoccluded(0, [0.5, 0.5], 0), true);
  assert.equal(disoccluded(0, [0, 0.5], 0), false);
});

test('the slope step counts where depth runs through the centre, not at a ridge or a silhouette', () => {
  near(depthSlope(0.5, [0.4, 0.6, 0.5, 0.5]), 0.1);
  assert.equal(depthSlope(0.5, [0.4, 0.4, 0.5, 0.5]), 0);
});

test('samples are weighted by their distance in output pixels', () => {
  assert.equal(sampleWeight(0, 0, 2, 2), 1);
  // Half a raster pixel is one output pixel at 2×.
  // exp(-6 · 1²): a falloff whose variance, 1 / 12 of a pixel squared, is that of a one-pixel box.
  near(sampleWeight(0.5, 0, 2, 2), Math.exp(-6));
});

test('a one-pixel line or dot is a thin feature, the edge of an area is not', () => {
  assert.equal(thinFeature([0, 1, 0, 0, 1, 0, 0, 1, 0]), true);
  assert.equal(thinFeature([0, 0, 0, 0, 1, 0, 0, 0, 0]), true);
  assert.equal(thinFeature([0, 1, 1, 0, 1, 1, 0, 1, 1]), false);
  assert.equal(thinFeature([1, 1, 1, 1, 1, 1, 1, 1, 1]), false);
  // A step between a darker and a brighter neighbour is neither.
  assert.equal(thinFeature([0, 0.5, 1, 0, 0.5, 1, 0, 0.5, 1]), false);
});

test('history outside the neighbourhood is brought to its edge along the line to the current colour', () => {
  const out = new Float64Array(3);
  clipHistory([0.9, 0, 0], [0.5, 0, 0], [0.1, 0, 0], [0.5, 0, 0], 0, out);
  near(out[0], 0.600001, 1e-9);
  clipHistory([0.55, 0, 0], [0.5, 0, 0], [0.1, 0, 0], [0.5, 0, 0], 0, out);
  near(out[0], 0.55);
  // A surface that stands may keep twice as far from the mean.
  clipHistory([0.9, 0, 0], [0.5, 0, 0], [0.1, 0, 0], [0.5, 0, 0], 0, out, 1);
  near(out[0], 0.700001, 1e-9);
});

test('motion and clipping lower the weight the history keeps', () => {
  near(historyLimit(0.1), 9);
  near(historyConfidence(20, 9, 0, 0), 9);
  near(historyConfidence(20, 9, 4, 0), 4.5);
  near(historyConfidence(20, 9, 0, 0.5), 4.5);
  near(historyConfidence(2, 9, 0, 0), 2);
});

test('the meta word keeps weight, lock life and lock luma', () => {
  const [w, life, luma] = unpackMeta(packMeta(9, 1, 0.5));
  near(w, 9, 32 / 65535);
  near(life, 1);
  near(luma, 0.5, 1 / 255);
});

test('phases at 1×, 1.5× and 2× enlargement, and the material bias', () => {
  assert.deepEqual([taaJitterLength(384, 384), taaJitterLength(384, 256), taaJitterLength(384, 192)], [8, 18, 32]);
  assert.equal(materialBias(1), 0);
  assert.equal(materialBias(0.5), -2);
  near(materialBias(0.75), -1.4150374992788437);
});

test('the material bias edits the material lookups of every forward text and no others', () => {
  for (const module of [forwardWgsl, forwardModuleWgsl(MODULE_EXTENDED | MODULE_SPECULAR)]) {
    const out = materialBiasWgsl(module, 'test');
    assert.equal(out.includes('textureSample(baseColorTex'), false);
    assert.ok(out.includes('materialSample(baseColorTex, materialSampler, uv)'));
    assert.ok(out.includes('textureSampleBias(t, s, uv, frame.jitter.z)'));
    // The environment, shadow and lightmap lookups are not materials.
    assert.equal(out.split('textureSampleLevel(').length, module.split('textureSampleLevel(').length);
  }
});

test('the material bias reaches the maps with a sampler of their own, and the height taps shrink with it', () => {
  const out = materialBiasWgsl(forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_AO | FEATURE_BUMP), 'test');
  assert.ok(out.includes('materialSample(aoTex, aoSampler, aoUv)'));
  assert.equal(out.match(/materialSample\(bumpTex, bumpSampler, /g)!.length, 4);
  assert.ok(out.includes('0.5 * exp2(frame.jitter.z) * (abs(atX) + abs(atY))'));
  // A hook's textures, which share hookSampler, are its own.
  const hooked = 'fn h() { let c = textureSample(paint, hookSampler, uv); }';
  assert.equal(materialBiasWgsl(hooked, 'test'), hooked);
});

test('the upscaler\'s velocity and depth-of-field texts are edits; the stock texts keep theirs', () => {
  assert.ok(velocityDepthWgsl(velocityWgsl).includes('motion.y, prev.z / prev.w, 0.0)'));
  assert.ok(velocityDepthWgsl(velocityDrawWgsl).includes('motion.y, in.was.z / in.was.w, 0.0)'));
  assert.equal(velocityWgsl.includes('prev.z / prev.w'), false);
  assert.equal(velocityDrawWgsl.includes('in.was.z'), false);
  assert.ok(upscaleDofWgsl().includes('rect.xy') && upscaleDofWgsl().includes('@binding(6) var<uniform> rect'));
  assert.equal(dofWgsl.includes('post.adapt.w'), false);
});
