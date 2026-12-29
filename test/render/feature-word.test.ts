// The feature word and its table (ARCHITECTURE §6, §20 Material features): a word with nothing above bit 11 is its
// own index, so every variant number of the content that existed before the word is what it was; any other word
// gets an index from one table kept for the engine's life, numbered in the order scene builds meet them and never
// reordered; past the last index a scene build fails naming the material; the variant numbers stay below the
// custom pipelines' 61 440–65 535 and inside the 16 bits of the item variant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import type { MaterialDesc, MeshDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import {
  BASE_VARIANTS, baseVariant, createFeatureTable, createForwardPipelines, CUSTOM_VARIANT_FIRST, CUSTOM_VARIANTS, ensureForwardVariants,
  FEATURE_INDEX_FIRST, FEATURE_INDICES, featureIndex, featureIndexOf, featureWord, moduleFeatures, pipelineVariant, PIPELINE_VARIANTS,
  VARIANT_SLOTS, holdsWords, variantWord2, variantColors, variantOf, variantSpecular, variantTextures, variantWord,
} from '../../src/render/forward-pipelines.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, FEATURE_COLORS, FEATURE_LOW, FEATURE_MORPH, FEATURE_SPECULAR, FEATURE_TEXTURES, GROUP_SPECULAR, SPECULAR_BOTH_MAPS,
  SPECULAR_FACTORS, SPECULAR_STATES, TEXTURE_SETS, TEX_ALL, TEX_BASE, UNLIT, UVX_NORMAL, featureSpecular, geometryFeatures, groupFeatures,
  glassMapsText, materialFeatures, FEATURE_MIRROR, FEATURE_STRETCH,
} from '../../src/render/materials.ts';
import { customIndex, wordIndexOf } from '../../src/render/forward-variants.ts';
import { optionsOf, programKey, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { tablePages } from '../../src/render/pipeline-table.ts';
import { createShadowPipelines, ensureShadowMorph, fillShadowDepth } from '../../src/render/shadow-pipelines.ts';
import { loadCoatText, MODULE_EXTENDED, MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR } from '../../shaders/forward.wgsl.ts';

const MATERIAL: MaterialDesc = {
  name: 'm',
};

function recordingCache() {
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => ({ label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createBindGroupLayout: (d: { label: string }) => ({ label: d.label }),
    createPipelineLayout: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), pipelines };
}

/** A mesh as forwardVariantsFor reads it: its layout, vertex colours and morph targets. */
function mesh(layout: 'static' | 'skinned', colors: boolean, morph: boolean): MeshDesc {
  return {
    name: `${layout}${colors ? '.vc' : ''}${morph ? '.morph' : ''}`, layout, vertexCount: 0, vertices: new Uint8Array(0), indices: new Uint8Array(0),
    indexFormat: 'uint16', aabbMin: [0, 0, 0], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [],
    ...(colors ? { vertexColors: true } : {}),
    ...(morph ? { morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(0), scales: [0, 0, 0] } } : {}),
  } as unknown as MeshDesc;
}

test('the word: the texture set in bits 0–7, vertex colours in bit 8, the specular state in bits 9–11, morph targets in bit 25', () => {
  assert.deepEqual([FEATURE_TEXTURES, FEATURE_COLORS, FEATURE_SPECULAR, FEATURE_LOW, FEATURE_MORPH], [0xff, 0x100, 0xe00, 0xfff, 1 << 25]);
  assert.equal(TEXTURE_SETS, FEATURE_TEXTURES + 1);
  // The material's half: texture set and specular state; the geometry's: colours and morph targets.
  assert.equal(materialFeatures(MATERIAL), 0);
  assert.equal(materialFeatures({ ...MATERIAL, colorTexture: 0, normalTexture: 1, normalUv: [2, 0, 0, 2, 0, 0], specular: { strengthTexture: 0, colorTexture: 0 } }),
    TEX_BASE | 2 | UVX_NORMAL | (SPECULAR_BOTH_MAPS << 9));
  assert.equal(materialFeatures({ ...MATERIAL, unlit: true, colorTexture: 0, specular: {} }), TEX_BASE | UNLIT);
  assert.equal(geometryFeatures(mesh('static', false, false)), 0);
  assert.equal(geometryFeatures(mesh('static', true, false)), FEATURE_COLORS);
  assert.equal(geometryFeatures(mesh('skinned', true, true)), FEATURE_COLORS | FEATURE_MORPH);
  // The halves never share a bit.
  assert.equal((FEATURE_TEXTURES | FEATURE_SPECULAR) & (FEATURE_COLORS | FEATURE_MORPH), 0);
  assert.equal(featureWord(TEX_ALL, 1, SPECULAR_FACTORS), TEX_ALL | FEATURE_COLORS | (SPECULAR_FACTORS << 9));
  assert.equal(featureSpecular(featureWord(0, 0, SPECULAR_BOTH_MAPS) | FEATURE_MORPH), SPECULAR_BOTH_MAPS);
});

test('every variant number of the 12 × 256 × 2 × 5 that existed before the word is its old one, and the table numbers none of them', () => {
  const table = createFeatureTable();
  const seen = new Set<number>();
  for (let specular = 0; specular < SPECULAR_STATES; specular++) for (let colors = 0; colors < 2; colors++) for (let tex = 0; tex < TEXTURE_SETS; tex++) {
    const word = featureWord(tex, colors, specular);
    const index = featureIndex(table, word, 'm');
    assert.equal(index, word);
    assert.equal(featureIndexOf(table, word), word);
    for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) for (let ds = 0; ds < 2; ds++) {
      const v = variantOf(index, layout, alpha, ds);
      // The product the variant number was before the word: (specular × 2 + colours) × 256 + texture set, × 12 + base.
      assert.equal(v, ((specular * 2 + colors) * TEXTURE_SETS + tex) * BASE_VARIANTS + layout * 6 + alpha * 2 + ds);
      assert.equal(v, pipelineVariant(layout, alpha, ds, tex, colors, specular));
      assert.equal(variantWord(table, v), word);
      assert.deepEqual([variantTextures(v), variantColors(v), variantSpecular(v), baseVariant(v)], [tex, colors, specular, layout * 6 + alpha * 2 + ds]);
      seen.add(v);
    }
  }
  assert.equal(seen.size, PIPELINE_VARIANTS);
  assert.equal(Math.max(...seen), PIPELINE_VARIANTS - 1);
  assert.equal(PIPELINE_VARIANTS, 30720);
  assert.equal(table.next, FEATURE_INDEX_FIRST);
  // A word of today's bits with a specular state that does not exist is refused, not numbered.
  assert.throws(() => featureIndex(table, SPECULAR_STATES << 9, 'material 3 (odd)'), /material 3 \(odd\): .*no specular state 5/);
});

test('the table: words above bit 11 numbered from 2 560 in the order scene builds meet them, kept for the engine\'s life', () => {
  const forward = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const table = forward.features;
  assert.equal(FEATURE_INDEX_FIRST, 2560);
  const words = [FEATURE_MORPH, featureWord(TEX_ALL, 1, SPECULAR_FACTORS) | FEATURE_MORPH, 1 << 12, (1 << 30) | 5, (1 << 31) | 7];
  words.forEach((w, k) => assert.equal(featureIndex(table, w, 'm'), FEATURE_INDEX_FIRST + k));
  // Met again, in any order, by later scene builds: the same index; and the allocation-free lookup of spawns agrees.
  for (const w of [...words].reverse()) {
    const index = featureIndex(table, w, 'm');
    assert.equal(featureIndexOf(table, w), index);
    assert.equal(table.words[index], w | 0);
  }
  assert.equal(table.next, FEATURE_INDEX_FIRST + words.length);
  // A scene build numbers its content's words: materials on morphed meshes get indices, the rest keep their own.
  const content: SceneContent = {
    meshes: [mesh('static', false, false), mesh('skinned', true, true)], textures: [], statics: [], lights: [],
    materials: [{ ...MATERIAL, name: 'a', specular: { strength: 0.5 } }, { ...MATERIAL, name: 'b', alphaMode: 'mask', doubleSided: true, colorTexture: 0 }],
  };
  const textured = [{ usage: 'color', image: { width: 1, height: 1, data: new Uint8Array(4) } }] satisfies SceneContent['textures'];
  const first = forwardVariantsFor({ ...content, textures: textured }, forward);
  const a = featureWord(0, 0, SPECULAR_FACTORS), b = featureWord(TEX_BASE);
  assert.deepEqual([...first].sort((x, y) => x - y), [
    variantOf(a, LAYOUT_STATIC, 0, 0), variantOf(b, LAYOUT_STATIC, ALPHA_MASK, 1),
    variantOf(FEATURE_INDEX_FIRST + words.length, LAYOUT_SKINNED, 0, 0), variantOf(FEATURE_INDEX_FIRST + words.length + 1, LAYOUT_SKINNED, ALPHA_MASK, 1),
  ].sort((x, y) => x - y));
  assert.equal(variantWord(table, variantOf(FEATURE_INDEX_FIRST + words.length, 0, 0, 0)), a | FEATURE_COLORS | FEATURE_MORPH);
  // The same content again (another scene of the same engine) asks for the very same numbers; a fresh engine's table starts over.
  assert.deepEqual([...forwardVariantsFor({ ...content, textures: textured }, forward)], [...first]);
  assert.equal(createForwardPipelines(recordingCache().cache, 'rgba16float', 4).features.next, FEATURE_INDEX_FIRST);
});

test('past index 5 119 a scene build fails with an EngineError naming the material; the variants stay below the custom pipelines and in 16 bits', async () => {
  const { cache } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const shadows = await createShadowPipelines(cache, forward);
  assert.equal(FEATURE_INDICES, 5120);
  assert.equal(CUSTOM_VARIANT_FIRST, FEATURE_INDICES * BASE_VARIANTS);
  assert.equal(CUSTOM_VARIANT_FIRST + CUSTOM_VARIANTS, 65536);
  assert.equal(VARIANT_SLOTS, 65536);
  // Some of these words draw a clear coat, over glass too, whose texts a scene that declares one loads first (renderer.ts).
  glassMapsText.wgsl = (await import('../../src/render/coat-glass.ts')).COAT_GLASS;
  await loadCoatText();
  // Fill one engine's life: 2 560 words with the morph bit, as many scenes with morphed meshes would.
  for (let k = 0; forward.features.next < FEATURE_INDICES; k++) featureIndex(forward.features, FEATURE_MORPH | (k << 12) | (k & 0xff), `material ${k}`);
  assert.equal(forward.features.next, FEATURE_INDICES);
  const last = (FEATURE_INDICES - 1) * BASE_VARIANTS + BASE_VARIANTS - 1;
  assert.equal(last, 61439);
  assert.equal(new Uint16Array([last])[0], last);
  // A word met before still has its index; a new one is refused by name.
  assert.equal(featureIndex(forward.features, FEATURE_MORPH, 'x'), FEATURE_INDEX_FIRST);
  const content: SceneContent = {
    meshes: [mesh('static', false, true)], textures: [], statics: [], lights: [],
    materials: [MATERIAL, { ...MATERIAL, name: 'last straw', specular: {} }],
  };
  assert.throws(() => forwardVariantsFor(content, forward), (e: unknown) => e instanceof EngineError && /material 1 \(last straw\): more than 2560 combinations/.test(e.message));
  assert.equal(forward.features.next, FEATURE_INDICES);
  // The last index compiles; the depth pipelines of every index are set and the custom range is left alone.
  await ensureForwardVariants(forward, [last]);
  await ensureShadowMorph(shadows);
  fillShadowDepth(shadows);
  assert.ok(forward.pipelines.get(last) !== undefined && shadows.depth.get(last) !== undefined);
  assert.equal(shadows.depth.get(last), shadows.morphDepth[baseVariant(last)]);
  for (let v = CUSTOM_VARIANT_FIRST; v < VARIANT_SLOTS; v++) assert.ok(forward.pipelines.get(v) === undefined && shadows.depth.get(v) === undefined, `variant ${v}`);
  // Paged tables (pipeline-table.ts): the forward table holds the pages of what compiled, not a 65 536-slot array.
  assert.ok(tablePages(forward.pipelines) <= 2, `${tablePages(forward.pipelines)} pages`);
  // A number the table never gave out is refused at compile time.
  await assert.rejects(ensureForwardVariants(forward, [CUSTOM_VARIANT_FIRST]), /no feature word/);
});

test('morph and specular combinations: each word picks its module, layout and constants; the base variant is untouched', async () => {
  const { cache, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  for (let specular = 0; specular < SPECULAR_STATES; specular++) for (let colors = 0; colors < 2; colors++) for (const morph of [false, true]) {
    for (const tex of [0, TEX_ALL, TEX_ALL | UVX_NORMAL, TEX_BASE | UNLIT]) {
      const word = featureWord(tex, colors, tex & UNLIT ? 0 : specular) | (morph ? FEATURE_MORPH : 0);
      const index = featureIndex(forward.features, word, 'm');
      assert.equal(index === word, !morph);
      const v = variantOf(index, LAYOUT_SKINNED, ALPHA_BLEND, 1);
      assert.equal(baseVariant(v), pipelineVariant(LAYOUT_SKINNED, ALPHA_BLEND, 1, 0));
      assert.equal(variantWord(forward.features, v), word);
      const s = featureSpecular(word);
      assert.equal(moduleFeatures(word),
        (tex & UVX_NORMAL ? MODULE_PLACED : 0) | (morph || colors || tex & UNLIT ? MODULE_EXTENDED : 0) | (morph ? MODULE_MORPH : 0) | (s ? MODULE_SPECULAR : 0));
      assert.equal(groupFeatures(word), s ? GROUP_SPECULAR : 0);
      await ensureForwardVariants(forward, [v]);
      const d = pipelines.get((forward.pipelines.get(v) as unknown as { label: string }).label)!;
      assert.equal(d.vertex.entryPoint, morph ? 'vs_skinned_morph' : 'vs_skinned');
      assert.equal((d.layout as unknown as { label: string }).label, `forward${morph ? '.morph' : ''}${s ? '.specular' : ''}`);
      assert.equal(d.label, `forward.skinned.blend.double.rgba16float.x4${tex === TEX_ALL ? '' : `.t${tex}`}${colors ? '.vc' : ''}${s ? `.s${s}` : ''}${morph ? '.morph' : ''}`);
    }
  }
});

test('a pending morph depth module leaves only its own slot open while other loads finish', async () => {
  const { cache } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const shadows = await createShadowPipelines(cache, forward);
  const pending = featureIndex(forward.features, FEATURE_MORPH, 'pending');
  const later = featureIndex(forward.features, UVX_NORMAL, 'later');
  fillShadowDepth(shadows);
  assert.equal(shadows.depth.get(pending * BASE_VARIANTS), undefined);
  assert.equal(shadows.depth.get(later * BASE_VARIANTS), shadows.byBase[0]);
  assert.equal(shadows.filled, pending);
  await ensureShadowMorph(shadows);
  fillShadowDepth(shadows);
  assert.equal(shadows.depth.get(pending * BASE_VARIANTS), shadows.morphDepth[0]);
  assert.equal(shadows.depth.get(later * BASE_VARIANTS), shadows.byBase[0]);
  assert.equal(shadows.filled, forward.features.next);
});

test('the second word: its own place in the table beside the first, never its own index, carried by custom indices and the mirror flip', () => {
  const table = createFeatureTable();
  // A pair whose first word is 0 is a real entry, not an empty hash place.
  assert.equal(featureIndexOf(table, 0, 1), 0, 'unknown yet');
  assert.ok(!holdsWords(table, 0, 0, 1));
  const zero = featureIndex(table, 0, 'm', 1);
  assert.equal(zero, FEATURE_INDEX_FIRST);
  assert.equal(featureIndexOf(table, 0, 1), zero);
  assert.equal(featureIndexOf(table, 0), 0, 'the plain word stays its own index');
  // A first word below bit 12 with a second word is numbered by the table, one index per pair.
  const one = featureIndex(table, TEX_ALL, 'm', 1), two = featureIndex(table, TEX_ALL, 'm', 2);
  assert.deepEqual([one, two], [zero + 1, zero + 2]);
  assert.equal(featureIndex(table, TEX_ALL, 'm', 1), one);
  assert.deepEqual([table.words[one], table.words2[one], table.words2[two]], [TEX_ALL, 1, 2]);
  assert.equal(variantWord2(table, variantOf(two, 1, 2, 1)), 2);
  assert.equal(variantWord2(table, variantOf(TEX_ALL, 1, 2, 1)), 0);
  // The mirror twin of a pair keeps its second word.
  const stretched = featureIndex(table, FEATURE_STRETCH, 'm', 4), mirrored = featureIndex(table, FEATURE_STRETCH | FEATURE_MIRROR, 'm', 4);
  assert.notEqual(stretched, mirrored);
  assert.equal(featureIndexOf(table, table.words[stretched] ^ FEATURE_MIRROR, table.words2[stretched]), mirrored);
  // Hooked: the same first word and hook, three second words, three indices.
  const custom = [0, 1, 2].map(word2 => customIndex(table, 3, TEX_ALL, 'm', word2));
  assert.equal(new Set(custom).size, 3);
  custom.forEach((index, word2) => {
    assert.equal(customIndex(table, 3, TEX_ALL, 'm', word2), index);
    assert.equal(wordIndexOf(table, TEX_ALL, 3, word2), index);
    assert.equal(table.words2[index], word2);
  });
  assert.equal(wordIndexOf(table, TEX_ALL, 3, 8), -1);
  // Group keys and programs: nothing appended without a second word, one program per second word with it.
  const plain = optionsOf(TEX_ALL, 0, 0);
  assert.equal(programKey(optionsOf(TEX_ALL, 0, 0, false, 0, 0), null), programKey(plain, null));
  assert.equal(typeof programKey(plain, null), 'number');
  assert.equal(new Set([0, 1, 2].map(w => programKey(optionsOf(TEX_ALL, 0, 0, false, 0, w), null))).size, 3);
  assert.match(unsupportedFeatures(0, 1 << 31)!, /second-word/);
});
