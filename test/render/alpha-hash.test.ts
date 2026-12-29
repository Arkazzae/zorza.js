// MaterialDesc.alphaHash: what is accepted, and its text beside the cutoff's fade, which calls the same ordered dither.
// The picture is examples/render-states-check.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameSpecializedWgsl } from '../../src/render/forward-frame.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { forwardFragmentGlsl, forwardVertexGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { forwardStatesGlsl } from '../../shaders/gl/material-states.glsl.ts';
import { cutFadeGlsl } from '../../shaders/gl/cutoff-fade.glsl.ts';
import { createCutoffs, FRAME_CUTOFF_FADE } from '../../src/render/cutoff.ts';
import { CONDITIONS } from '../../src/render/forward-frame.ts';
import { glVertexLayout } from '../../src/render/gl/vertex.ts';
import { optionsOf, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { materialState } from '../../src/render/render-states.ts';
import { checkStates, stateFeatures } from '../../src/render/material-states.ts';
import { ALPHA_MASK, materialFeatures } from '../../src/render/materials.ts';
import { FEATURE_HASH } from '../../src/render/state-layout.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';

const HAIR: MaterialDesc = { name: 'hair', alphaMode: 'mask', alphaHash: true };
const count = (text: string): number => text.split('orderedDither(vec').length - 1;

test('one bit of the second word, for a mask material only', () => {
  assert.equal(stateFeatures(HAIR), FEATURE_HASH);
  assert.equal(materialState(HAIR, 'x'), null);
  assert.equal(unsupportedFeatures(materialFeatures(HAIR), FEATURE_HASH), null);
  for (const [bad, message] of [
    [{ alphaMode: 'blend' }, /alphaHash needs alphaMode 'mask'/], [{ alphaHash: 1 }, /alphaHash must be a boolean/],
    [{ alphaToCoverage: true }, /alphaHash and alphaToCoverage cannot be combined/], [{ hook: 'h' }, /alphaHash cannot be combined with a hook/],
  ] as const) assert.throws(() => checkStates({ ...HAIR, ...bad } as MaterialDesc, 'material 0 (hair)', 0), message);
});

test('the dither is declared once, alone and beside the cutoff\'s fade, on both backends', async () => {
  createCutoffs({ size: { hideBelow: 1, showAbove: 2 }, fade: true }, undefined, CONDITIONS);
  const wgsl = forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_HASH);
  for (const text of [wgsl, frameSpecializedWgsl(wgsl, FRAME_CUTOFF_FADE, 'm'), frameSpecializedWgsl(forwardModuleWgsl(0), FRAME_CUTOFF_FADE, 'm')]) {
    assert.equal(text.split('fn orderedDither(').length, 2);
  }
  await loadForwardText({ glass: false, clearcoat: false, specular: false, secondaryUv: false, customEnvironment: false });
  const o = optionsOf(materialFeatures(HAIR), 0, ALPHA_MASK, false, 0, FEATURE_HASH);
  const vertex = forwardVertexGlsl(o, glVertexLayout('static').glsl), stock = forwardFragmentGlsl(o), hashed = forwardStatesGlsl(stock, FEATURE_HASH);
  assert.match(hashed, /if \(s\.alpha \+ orderedDither\(gl_FragCoord\.xy\) < 1\.0\) \{ discard; \}/);
  for (const text of [hashed, cutFadeGlsl(vertex, hashed).fragment, cutFadeGlsl(vertex, stock).fragment]) assert.equal(count(text), 1);
});
