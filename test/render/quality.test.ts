import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knobsFor, TIERS } from '../../src/render/quality.ts';
import { baseVariant, BASE_VARIANTS, pipelineVariant, PIPELINE_VARIANTS, variantTextures } from '../../src/render/forward-pipelines.ts';
import { materialTextures, TEXTURE_SETS, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM } from '../../src/render/materials.ts';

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
  // A texture set is the 4 texture bits and the 3 bits of the textures placed on their own.
  for (let tex = 0; tex < TEXTURE_SETS; tex++) {
    for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) for (let ds = 0; ds < 2; ds++) {
      const v = pipelineVariant(layout, alpha, ds, tex);
      seen.add(v);
      assert.equal(variantTextures(v), tex);
      assert.equal(baseVariant(v), pipelineVariant(layout, alpha, ds, 0));
    }
  }
  assert.equal(seen.size, PIPELINE_VARIANTS);
  assert.equal(Math.max(...seen), PIPELINE_VARIANTS - 1);
  assert.equal(pipelineVariant(1, 2, 1), pipelineVariant(1, 2, 1, TEX_ALL));
  assert.ok(baseVariant(PIPELINE_VARIANTS - 1) < BASE_VARIANTS);
});

test('material texture sets: one bit per slot that holds a texture', () => {
  const m = { name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 1, metallicFactor: 0, normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque' as const, alphaCutoff: 0.5, doubleSided: false };
  assert.equal(materialTextures(m), 0);
  assert.equal(materialTextures({ ...m, baseColorTexture: 0 }), TEX_BASE);
  assert.equal(materialTextures({ ...m, normalTexture: 3, ormTexture: 0 }), TEX_NORMAL | TEX_ORM);
  assert.equal(materialTextures({ ...m, baseColorTexture: 1, normalTexture: 2, ormTexture: 3, emissiveTexture: 4 }), TEX_ALL);
  assert.equal(TEX_ALL, TEX_BASE | TEX_NORMAL | TEX_ORM | TEX_EMISSIVE);
});
