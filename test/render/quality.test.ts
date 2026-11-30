import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knobsFor, TIERS } from '../../src/render/quality.ts';
import {
  baseVariant, BASE_VARIANTS, pipelineVariant, PIPELINE_VARIANTS, variantColors, variantSpecular, variantTextures,
} from '../../src/render/forward-pipelines.ts';
import { materialTextures, SPECULAR_STATES, TEXTURE_SETS, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM } from '../../src/render/materials.ts';

test('quality tiers: every tier has every knob; MSAA 4× except low', () => {
  const keys = Object.keys(TIERS.high).sort();
  for (const [name, knobs] of Object.entries(TIERS)) {
    assert.deepEqual(Object.keys(knobs).sort(), keys, name);
    assert.equal(knobs.msaa, name === 'low' ? 1 : 4);
  }
  assert.equal(knobsFor('nonsense'), TIERS.high);
  assert.equal(knobsFor('low'), TIERS.low);
});

test('pipeline variants are a dense closed list', () => {
  const seen = new Set<number>();
  // A texture set is the 4 texture bits, the 3 bits of the textures placed on their own and the unlit bit;
  // vertex colours are one bit above it, a property of the geometry, and the specular state is above that.
  for (let specular = 0; specular < SPECULAR_STATES; specular++) for (let colors = 0; colors < 2; colors++) for (let tex = 0; tex < TEXTURE_SETS; tex++) {
    for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) for (let ds = 0; ds < 2; ds++) {
      const v = pipelineVariant(layout, alpha, ds, tex, colors, specular);
      seen.add(v);
      assert.equal(variantTextures(v), tex);
      assert.equal(variantColors(v), colors);
      assert.equal(variantSpecular(v), specular);
      assert.equal(baseVariant(v), pipelineVariant(layout, alpha, ds, 0));
      // Without vertex colours a variant keeps the number it had before they existed, and without
      // KHR_materials_specular the number it had before that.
      if (colors === 0 && specular === 0) assert.equal(v, tex * BASE_VARIANTS + layout * 6 + alpha * 2 + ds);
      if (specular === 0) assert.equal(v, (colors * TEXTURE_SETS + tex) * BASE_VARIANTS + layout * 6 + alpha * 2 + ds);
    }
  }
  assert.equal(seen.size, PIPELINE_VARIANTS);
  assert.equal(Math.max(...seen), PIPELINE_VARIANTS - 1);
  assert.equal(pipelineVariant(1, 2, 1), pipelineVariant(1, 2, 1, TEX_ALL));
  assert.ok(baseVariant(PIPELINE_VARIANTS - 1) < BASE_VARIANTS);
  assert.ok(PIPELINE_VARIANTS <= 65536); // the dynamic set keeps a variant in 16 bits
});

test('material texture sets: one bit per slot that holds a texture', () => {
  const m = { name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 1, metallicFactor: 0, normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque' as const, alphaCutoff: 0.5, doubleSided: false };
  assert.equal(materialTextures(m), 0);
  assert.equal(materialTextures({ ...m, baseColorTexture: 0 }), TEX_BASE);
  assert.equal(materialTextures({ ...m, normalTexture: 3, ormTexture: 0 }), TEX_NORMAL | TEX_ORM);
  assert.equal(materialTextures({ ...m, baseColorTexture: 1, normalTexture: 2, ormTexture: 3, emissiveTexture: 4 }), TEX_ALL);
  assert.equal(TEX_ALL, TEX_BASE | TEX_NORMAL | TEX_ORM | TEX_EMISSIVE);
});
