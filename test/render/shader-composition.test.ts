import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { undoViewClip } from './view-lines.ts';
import { countShaderAnchor, editText } from '../../shaders/edit-text.ts';
import velocityWgsl from '../../shaders/taa-velocity.wgsl.ts';
import { temporalViewCopy } from '../../shaders/taa-view-copy.wgsl.ts';
import * as forward from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { impostorForwardGlsl } from '../../shaders/gl/impostor-draw.glsl.ts';
import { linesGlsl } from '../../shaders/gl/lines.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { undoJitterSlot } from './jitter-slot-lines.ts';
import { undoHalfVector } from './half-vector-lines.ts';
import { undoShadowStrength } from './shadow-strength-lines.ts';
import { undoMorphWindow } from './morph-window-lines.ts';
import { undoRatioStride } from './ratio-stride-lines.ts';
import {
  FEATURE_CLEARCOAT, FEATURE_COLORS, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS,
  FEATURE_IMPOSTOR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_STRETCH, TEX_ALL, TEX_ORM,
} from '../../src/render/materials.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await forward.loadCoatText();

test('shader edits check literal and regex counts before replacing, including captures', () => {
  assert.equal(editText('a1 a2 a3', [[/(a)(\d)/, '$2$1', 3]], 'probe'), '1a 2a 3a');
  assert.equal(editText('a b a', [['a', '$1', [1, 2]]], 'probe'), '$1 b $1');
  assert.throws(() => editText('a1 a2', [[/a\d/g, 'b', 1]], 'probe'), /expects 1 of .* the text has 2/);
  assert.throws(() => editText('a b', [['c', 'd', 1]], 'probe'), /expects 1 of .* the text has 0/);
});

test('the native temporal copy edits both colour formats and leaves camera velocity alone', () => {
  const read = 'textureLoad(resolvedTex, vec2i(v.position.xy), 0)';
  const filtered = 'copyViewPixel(vec2i(v.position.xy))';
  const binding = '@group(0) @binding(2) var resolvedTex';
  const view = temporalViewCopy(velocityWgsl);
  assert.equal(view.split(binding)[0], velocityWgsl.split(binding)[0]);
  assert.equal(countShaderAnchor(view, read), 0);
  for (const entry of ['fs_copy', 'fs_copy_rg11b10']) {
    const body = view.split('fn ' + entry + '(')[1].split('}')[0];
    assert.equal(countShaderAnchor(body, filtered), 1, entry);
  }
  assert.throws(() => temporalViewCopy(velocityWgsl.replace(read, 'vec4f(0.0)')), /expects 2 of .* the text has 1/);
});

test('forward shader composition preserves every stock module family and its combinations', async () => {
  await forward.loadImpostorText();
  const {
    MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH,
    MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_GLASS, MODULE_GLASS_FALLBACK,
    MODULE_SECONDARY_UV, MODULE_DISPERSION, MODULE_CLEARCOAT, MODULE_IMPOSTOR,
  } = forward;
  const digest = createHash('sha256');
  let variants = 0;
  // Engine words pick one geometry, one colour space and one material family. Other feature bits compose.
  for (const geometry of [0, MODULE_EXTENDED, MODULE_MORPH, MODULE_STRETCH, MODULE_MORPH | MODULE_STRETCH]) {
    for (const fog of [0, MODULE_FOG, MODULE_FOG | MODULE_DISPLAY_COLOR, MODULE_DISPLAY_COLOR]) {
      for (const material of [
        0, MODULE_SPECULAR, MODULE_CLEARCOAT, MODULE_CLEARCOAT | MODULE_SPECULAR, MODULE_ADDITIVE,
        MODULE_GLASS, MODULE_GLASS | MODULE_GLASS_FALLBACK, MODULE_GLASS | MODULE_DISPERSION,
      ]) {
        for (const placement of [0, MODULE_PLACED, MODULE_BASE_UV, MODULE_PLACED | MODULE_BASE_UV]) {
          for (const uv of [0, MODULE_SECONDARY_UV]) {
            const features = geometry | fog | material | placement | uv;
            const name = forward.forwardModuleName(features);
            digest.update(name).update('\0').update(undoJitterSlot(undoHalfVector(undoShadowStrength(undoRatioStride(undoViewClip(undoMorphWindow(forward.forwardModuleWgsl(features), name)), name), name), name), name)).update('\0');
            variants++;
          }
        }
      }
    }
  }
  for (const fog of [0, MODULE_FOG, MODULE_DISPLAY_COLOR, MODULE_FOG | MODULE_DISPLAY_COLOR]) {
    digest.update(undoJitterSlot(undoHalfVector(undoShadowStrength(undoViewClip(forward.forwardModuleWgsl(MODULE_IMPOSTOR | fog)), 'impostor'), 'impostor'), 'impostor')).update('\0');
    variants++;
  }
  assert.equal(variants, 1284);
  // The secondary tangent frame now turns after reconstruction in all 640 affected variants.
  assert.equal(digest.digest('hex'), 'c71cb1ca0dc3c390b350f48c483695402057ef5af9f559f509b3eca73e9e8b0a');
});

test('GLSL line, irradiance and impostor variants match the reviewed compositions', () => {
  const digest = createHash('sha256');
  const hash = (text: string): void => { digest.update(undoJitterSlot(undoHalfVector(undoShadowStrength(undoRatioStride(undoViewClip(text), 'glsl'), 'glsl'), 'glsl'), 'glsl')).update('\0'); };
  for (const range of [false, true]) {
    for (const [fog, display] of [[false, false], [true, false], [false, true], [true, true]]) {
      for (const shape of ['square', 'round', 'segment'] as const) {
        const { vertex, fragment } = linesGlsl(shape, range, fog, display);
        hash(vertex); hash(fragment);
      }
    }
    for (const display of [0, FEATURE_FOG, FEATURE_DISPLAY_COLOR, FEATURE_FOG | FEATURE_DISPLAY_COLOR]) {
      for (const alpha of [0, 1, 2]) {
        for (const material of [0, TEX_ALL, TEX_ALL | FEATURE_CLEARCOAT, TEX_ALL | FEATURE_GLASS]) {
          for (const layout of [0, 1]) {
            for (const geometry of [0, FEATURE_COLORS, FEATURE_MORPH, FEATURE_STRETCH, FEATURE_SECONDARY_UV]) {
              const opts = optionsOf(display | material | geometry, layout, alpha, true);
              hash(irradianceGridGlsl(forwardFragmentGlsl(opts, range)));
            }
          }
        }
        const opts = optionsOf(FEATURE_IMPOSTOR | TEX_ORM | display, 0, alpha);
        const { vertex, fragment } = impostorForwardGlsl(forwardVertexGlsl(opts, ''), forwardFragmentGlsl(opts, range));
        hash(vertex); hash(fragment);
      }
    }
  }
  // A negative grid count opts lightmapped fragments into additional diffuse light.
  // Line and impostor programs are unchanged. The digest includes the 960 single-grid variants.
  assert.equal(digest.digest('hex'), '78187e7905c789a0c85a4b5eb22fee0b631b2d15aa9ab3ae4505be31b6cccbad');
});

test('multiple irradiance grids keep the count when adding indirect light to lightmaps', () => {
  const shader = irradianceGridGlsl(forwardFragmentGlsl(optionsOf(FEATURE_SECONDARY_UV, 0, 0, true), false), true);
  assert.ok(shader.includes('int count = int(abs(gridRecord(0).w));'));
  assert.ok(shader.includes('lightmapped && gridRecord(0).w >= 0.0'));
  assert.ok(shader.includes('indirectDiffuse = lm + gridLight.xyz;'));
});
