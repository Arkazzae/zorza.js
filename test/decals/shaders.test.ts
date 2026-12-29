// The decal edit of the forward texts (shaders/decals.wgsl.ts, shaders/gl/decals.glsl.ts): it goes into every module
// kind once, also over the irradiance grid's edit and the direct text, and changes nothing else.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { decalsWgsl } from '../../shaders/decals.wgsl.ts';
import {
  forwardModuleWgsl, loadGlassText, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS, MODULE_GLASS_FALLBACK,
  MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { decalsGlsl } from '../../shaders/gl/decals.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { volumeForwardGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { directWgsl } from '../../src/render/forward-direct-text.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { GL_IRRADIANCE_GRID } from '../../src/render/gl/program-store.ts';
import { UNLIT, TEX_ALL, ALPHA_BLEND, ALPHA_MASK, FEATURE_FOG, FEATURE_DISPLAY_COLOR, FEATURE_STRETCH } from '../../src/render/materials.ts';

await loadGlassText();

const count = (text: string, part: string): number => text.split(part).length - 1;
const MODULES = [
  0, MODULE_PLACED, MODULE_EXTENDED, MODULE_EXTENDED | MODULE_MORPH, MODULE_SPECULAR, MODULE_STRETCH, MODULE_FOG,
  MODULE_DISPLAY_COLOR, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_STRETCH | MODULE_FOG,
  MODULE_GLASS | MODULE_GLASS_FALLBACK,
];

/** `edited` without what the edit put in is `stock` again. */
function onlyAdds(stock: string, edited: string): void {
  const start = edited.indexOf('\n@group(0) @binding(12)'), call = '  if (DECALS) { decalApply(in, &s); }';
  const end = edited.indexOf('fn shadeSurface(in: VsOut, bare: Surface)');
  assert.ok(start >= 0 && end > start);
  const back = (edited.slice(0, start) + edited.slice(end))
    .replace(`fn shadeSurface(in: VsOut, bare: Surface) -> vec3f {\n  var s = bare;\n${call}`, 'fn shadeSurface(in: VsOut, s: Surface) -> vec3f {');
  assert.equal(back, stock);
}

test('every forward module takes the decals at shadeSurface and keeps the rest of its text', () => {
  for (const features of MODULES) {
    const stock = forwardModuleWgsl(features), edited = decalsWgsl(stock);
    assert.equal(count(edited, 'decalApply(in, &s)'), 1, `module ${features}`);
    assert.equal(count(edited, 'fn decalApply('), 1);
    onlyAdds(stock, edited);
  }
});

test('decals compose with the irradiance grid and with the direct text', () => {
  for (const multiple of [false, true]) {
    for (const features of [0, MODULE_EXTENDED, MODULE_SPECULAR | MODULE_FOG]) {
      const grid = irradianceGridWgsl(forwardModuleWgsl(features), multiple);
      const edited = decalsWgsl(grid);
      assert.equal(count(edited, 'decalApply(in, &s)'), 1);
      onlyAdds(grid, edited);
    }
  }
  const direct = directWgsl(forwardModuleWgsl(0), 'forward');
  assert.equal(count(decalsWgsl(direct), 'decalApply(in, &s)'), 1);
});

test('WebGL 2: the surface is changed after the alpha test and before the lighting; blend and glass declare nothing', async () => {
  const words = [0, TEX_ALL, UNLIT, FEATURE_FOG, FEATURE_DISPLAY_COLOR, FEATURE_STRETCH];
  for (const word of words) {
    for (const alpha of [0, ALPHA_MASK, ALPHA_BLEND]) {
      for (const grid of [false, true]) {
        const o = { ...optionsOf(word, 0, alpha), ...(grid ? { irradianceGrid: GL_IRRADIANCE_GRID } : {}) };
        await loadForwardText(o);
        const stock = forwardFragmentGlsl(o), edited = decalsGlsl(stock);
        assert.equal(count(edited, '  decalApply(s);\n'), 1, `word ${word}, alpha ${alpha}`);
        assert.ok(edited.indexOf('decalApply(s);') > edited.indexOf('{ discard; }'));
        const added = edited.replace(/#if ALPHA != 2 && !defined\(GLASS\)\n(uniform highp sampler2D decalData|  decalApply)[\s\S]*?#endif\n\n?/g, '');
        assert.equal(added, stock);
      }
    }
  }
});

test('WebGL 2: the volume-fade edit still finds its places over the decals', async () => {
  for (const word of [0, UNLIT, FEATURE_FOG]) {
    const o = optionsOf(word, 0, ALPHA_BLEND);
    await loadForwardText(o);
    const stock = forwardFragmentGlsl(o);
    assert.doesNotThrow(() => volumeForwardGlsl(decalsGlsl(stock), false, false));
  }
});
