// Additive blending (ARCHITECTURE §6, §7; MaterialDesc.alphaMode 'additive', materials.ts FEATURE_ADDITIVE, the additive
// piece of shaders/forward.wgsl.ts). An additive material is a blended one (ALPHA_BLEND: the one far-to-near list, depth
// test without depth write, no shadow) whose feature word has bit 27, which selects the fs_additive entry point of a
// module that is the text the word would otherwise use with that entry point appended. Checked here: the bit and the
// API; the module texts (each its text with the piece, no other text touched, hashes); the output algebra from the WGSL
// itself, translated, under the blend state the pipelines are created with (alpha 0 written, light added and nothing
// darkened, overlapping layers summed in any order, alpha scaling the light, fogged light fading to nothing); the
// variants and pipelines; and a scene on the fake device (bind groups, blend list order, no casting, no merge).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import forwardWgsl, {
  FORWARD_ADDITIVE_PIECE, forwardFogWgsl, forwardModuleName, forwardModuleWgsl, MODULE_ADDITIVE, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH,
  MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import outputWgsl from '../../shaders/output.wgsl.ts';
import {
  shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl, shadowTileWgsl,
} from '../../shaders/shadow.wgsl.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { LightDesc, MaterialDesc, MeshDesc } from '../../src/render/content-types.ts';
import { D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { fogFactor } from '../../src/render/fog.ts';
import {
  BASE_VARIANTS, baseVariant, createForwardPipelines, ensureForwardVariants, FEATURE_INDEX_FIRST, featureIndexOf, moduleFeatures, variantOf,
  variantWord,
} from '../../src/render/forward-pipelines.ts';
import {
  ALPHA_BLEND, ALPHA_OPAQUE, FEATURE_ADDITIVE, FEATURE_FOG, FEATURE_LOW, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_STRETCH, TEX_BASE, UNLIT,
  alphaClass, buildMaterialTables, groupFeatures, materialFeatures,
} from '../../src/render/materials.ts';
import { M_EMISSIVE } from '../../src/render/material-layout.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { createShadowPipelines, fillShadowDepth } from '../../src/render/shadow-pipelines.ts';
import { installFakeWebGpu } from './fakes.ts';
import { undoAmbient, undoCustomEnvironment } from './ambient-lines.ts';
import { translate } from './wgsl-scalar.ts';

const MATERIAL: MaterialDesc = {
  name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 1, metallicFactor: 0, normalScale: 1,
  occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
};
const ADDITIVE: MaterialDesc = { ...MATERIAL, name: 'additive', alphaMode: 'additive' };

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

let seed = 2727;
const rand = (lo: number, hi: number): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return lo + ((seed + 0.5) / 2 ** 32) * (hi - lo);
};

// ---------------------------------------------------------------------------------------------------------------

test('the bit: 27, in the material\'s half of an additive material only, beside every other feature; its alpha class is blend', () => {
  assert.equal(FEATURE_ADDITIVE, 1 << 27);
  // Not one of today's fields, not one reserved for the glass, the second UV set or the animated placement (12–24),
  // and not morph, fog, stretch or mirror.
  assert.equal(FEATURE_ADDITIVE & (FEATURE_LOW | 0x01fff000 | FEATURE_MORPH | FEATURE_FOG | FEATURE_STRETCH | FEATURE_MIRROR), 0);
  assert.equal(materialFeatures(ADDITIVE), FEATURE_ADDITIVE);
  assert.equal(materialFeatures(ADDITIVE, 'hdr'), FEATURE_ADDITIVE | FEATURE_FOG);
  assert.equal(materialFeatures({ ...ADDITIVE, fog: false }, 'hdr'), FEATURE_ADDITIVE);
  assert.equal(materialFeatures({ ...ADDITIVE, unlit: true, baseColorTexture: 0 }), TEX_BASE | UNLIT | FEATURE_ADDITIVE);
  for (const mode of ['opaque', 'mask', 'blend'] as const) assert.equal(materialFeatures({ ...MATERIAL, alphaMode: mode }) & FEATURE_ADDITIVE, 0, mode);
  assert.equal(alphaClass(ADDITIVE), ALPHA_BLEND);
  assert.equal(alphaClass({ ...MATERIAL, alphaMode: 'blend' }), ALPHA_BLEND);
  assert.equal(moduleFeatures(FEATURE_ADDITIVE), MODULE_ADDITIVE);
  assert.equal(moduleFeatures(UNLIT | FEATURE_ADDITIVE | FEATURE_FOG), MODULE_EXTENDED | MODULE_FOG | MODULE_ADDITIVE);
  assert.equal(moduleFeatures(FEATURE_ADDITIVE | FEATURE_MORPH | FEATURE_STRETCH), MODULE_EXTENDED | MODULE_MORPH | MODULE_STRETCH | MODULE_ADDITIVE);
  assert.equal(groupFeatures(FEATURE_ADDITIVE | (1 << 9)), groupFeatures(1 << 9));
  // The tables: blended, its cutoff unused, its sidedness kept; a bad mode is refused by name.
  const t = buildMaterialTables([MATERIAL, { ...ADDITIVE, alphaCutoff: 0.7, doubleSided: true }, { ...MATERIAL, name: 'b', alphaMode: 'blend' }], 0);
  assert.deepEqual([...t.featuresOf], [0, FEATURE_ADDITIVE, 0]);
  assert.deepEqual([...t.alphaOf], [ALPHA_OPAQUE, ALPHA_BLEND, ALPHA_BLEND]);
  assert.deepEqual([...t.doubleSidedOf], [0, 1, 0]);
  assert.equal(t.data[t.data.length / 3 + M_EMISSIVE + 3], 0);
  for (const bad of ['add', 'Additive', 'ADD', '']) {
    assert.throws(() => buildMaterialTables([{ ...MATERIAL, name: 'puff', alphaMode: bad as 'additive' }], 0),
      new RegExp(`material 0 \\(puff\\): bad alphaMode ${bad} \\(opaque, mask, blend or additive\\)`));
  }
});

// ---------------------------------------------------------------------------------------------------------------

/** Every module text without additive: placed, extended, morph and specular, each with and without stretch and fog. */
function baseModules(): Map<number, string> {
  const out = new Map<number, string>();
  for (let f = 0; f < 16; f++) for (const s of [0, MODULE_STRETCH]) for (const fog of [0, MODULE_FOG]) {
    const features = (f & MODULE_MORPH || s ? f | s | MODULE_EXTENDED : f) | fog;
    out.set(features, forwardModuleWgsl(features));
  }
  return out;
}

/**
 * The additive modules (2026-12-01): each module text with fs_additive appended, its fog form in the fog texts, created
 * only by a scene with an additive material. No text without additive changed (test/render/shader-hashes.test.ts).
 * [now, before the ambient cube (§23 piece A1), which changed the three lines of test/render/ambient-lines.ts].
 */
const ADDITIVE_FIXTURE: Record<string, readonly [string, string]> = {
  'forward.additive': ['a2b15bdf3a8095f0bbe755e90a6e321a5f9ca901b7c0f2ca27f7320fce14fa51', '35c12ffae4cbf20ad573fffd82340ada993298b72d3218dd0c7bbb9ad35821d6'],
  'forward.extended.additive': ['865e228dd54f71e86bcee7f6ff2cb3fbeb31783e519ed30677dd3fd962fadcdd', '8d3b40faece6c14e1ce6401a4e5339d31d6ba29f33e2b0d53f416d73a266e60f'],
  'forward.extended.fog.additive': ['9d2161a609615a38ce5660433ae554b189332a0771247eb7a0e6990cdbd8c249', '05284749fb69a341f0b645ba73d1b2c1aa8f094ab7ffd7939af3acbba9665179'],
  'forward.extended.specular.additive': ['bdac62a60a79a88b5063c78d42af7fb71ebcf00701fb2f82415cefdedbd47e59', '17026ee2d4ede18471d7937b434b5202536c5a73049e3b03c0ada69d535c4a26'],
  'forward.extended.specular.fog.additive': ['410e5b66f9d8c510a30d15c12cc22d3712659be5e717db4be3f3834a842d2760', 'ecc4a8fae729795bb97fa483f3d8cac37b894af2a9bc1c22a82237b682c88ca3'],
  'forward.fog.additive': ['d404b283a747bd15692c11d4a1c0699fa95dd158e51754bf6266b8876191d94f', '0167bcec743d0507f2897e1126b0ec2ef0740c2720f7cfe3a326dde504ccc61a'],
  'forward.morph.additive': ['d13bee344bf518502c632f52742b94006e78f11f30f3b7923aae9349873085b6', '10360f16f09a39c9851f667c4d5946622b7b657ad4d1d1fc275263b8d86bbb4f'],
  'forward.morph.fog.additive': ['b9bbfd7632d1cbebacc58b434f5e5b92ec90ff028dfcde6dac1f6b14dc55a04b', '98c8ae1ba3272894f17ab8b77b813f648aaa469cfd17d593d95d385cd8fddb03'],
  'forward.morph.specular.additive': ['40825353c5e4a75242cf295639ca17258bbe02f04f2d7082a045da50ef33939b', '71b2b34965acdcd3cd18b053423e7b292ef6853d26862c0f034b51b4d80209a9'],
  'forward.morph.specular.fog.additive': ['07d70c387a606ba7290499d32bd6cd8196c9c3cc0dc41a0aff4df1e0d3676e33', '36bfbc20c69c15240891a04e54e507204b1707af963c37dd0e0be0ffa56f2f1e'],
  'forward.morph.stretch.additive': ['645d5bf3dc58e59ad37d3bd6b33448e0489f00b6c88223fe12cb9271b0dad902', '9439c136da7d50853d32592788b43ad2e98634a6d94377073d0687d5c3a87a9c'],
  'forward.morph.stretch.fog.additive': ['5f03f2c93709b0abaff88fb601d39ea30388b74109f1749e4c7ffcafdfeb0e24', '0db793c0d17a1cb7d831b1a7ba020496a39eb3c5523192416990051853dc6fc3'],
  'forward.morph.stretch.specular.additive': ['eb993f90f43a7221a828443dceec9c09767c141eec28d9cd075eea3d2f6244cb', '020b929443e54a7fdcd4e1d65a714a55f31b4d6adf676658cdb6c47449f6aac7'],
  'forward.morph.stretch.specular.fog.additive': ['cdb02b78dafa7601e39ce4f50381effca75bd9511659a0be4fb27f46fde5fb88', 'f3df6fe1d03d6e1fc38733f52e63f7657d1b9a99f776483d4926858489ea6c41'],
  'forward.placed.additive': ['9a2788c03fcc28ac5a947a89288252f1128e9c9eb65c7597332e520ecfb51c87', '56a3d29195c3bd507630a2dbd3ba585c698633b09c9f7830d9ea015162ab5ee9'],
  'forward.placed.extended.additive': ['e556b8df2403b171a50e9eb743f2f8c6c924af2f35a89cc0f9f8d28169e5d717', 'fa756d55a12be1d7f25d93917967e3ee7cec07331179539de8d7db8c887ae26b'],
  'forward.placed.extended.fog.additive': ['3993be4501c9d3073db94545672f43221628b261fac85f7559fb22990ad8656c', '3b45d3962544d328123c6059a5c90ad8320d2df8be190bf33c61a8c8c847d6f8'],
  'forward.placed.extended.specular.additive': ['eca39fdf225cf4c6e87d965ed47e732eca50029702669a968e43d5c7f09fd6c4', '97d5ff43db7f5b8522ace02d321a192f9929fc7bcb9da54971a4d20c7c9448a6'],
  'forward.placed.extended.specular.fog.additive': ['eb14e9dfa804de83f309cf8f47fac88befb7f58205a12832e1fdea018f9df3bb', 'a26a743b33ddbf31041146adbfbea4aadcabb05d23eb6a1fbc51be296f3fbf0a'],
  'forward.placed.fog.additive': ['7d01e2839233702ed853f55e718c2d8309b92ed64985c119c7e37c08c1b5d1c1', '01089fe31e4f2825a586b6e8c705265d74d3fe13f5fe67051d2b75cd60196ead'],
  'forward.placed.morph.additive': ['6f1eea828102f05dcf26604393f5be8f22a87c7dcfb26cb2d8d4e34f40c06973', 'c91e6afc09d713f252f9587e22ca3960d1408c9a14185b891a0a375b62f16b98'],
  'forward.placed.morph.fog.additive': ['7a0292ad495fafb27dd02f37587cf34f0e2a93563740cca2a2ca96ac7dc48f7c', 'ca227016e7705acc4995eb71ba16110988c63306ac1534529994b34509834f80'],
  'forward.placed.morph.specular.additive': ['c03db8cdcb7f0eef529d7970630551bd58a25726a4fccf146b855cec95fec62e', 'c48468075c8ca668d1b0568b9c50486fea35c334824733a6f7d3abfa65c9edc3'],
  'forward.placed.morph.specular.fog.additive': ['bd3dd6f5c03e276479b4f18052ff46b7c5c20efe29adb048ce030880b2f33945', 'fec2516b1c4b899a6b2ea6cfa80f3705ad024a8955e036c6d14599a82320da97'],
  'forward.placed.morph.stretch.additive': ['e5c195b359fd7361dd7cc9cd5d5c0bdad4baf109edc023ddb181c9b5f7846ce3', '9eab10b5cf5115f417dba180dd976c5dc76befbc4b4057efd0422a60112f8817'],
  'forward.placed.morph.stretch.fog.additive': ['0c7a6fa5588247fac1e2c3717da5aff2f48e9650a2926f12a9590b638564cb3e', '1a6397865425b3eae89beabca2f06f417fd2e32494248ccd6998d9c8a30791fb'],
  'forward.placed.morph.stretch.specular.additive': ['c552ec6364e69a9a152eac69378707732f8393d33c2602f9a74733c9079dedeb', '7b15185dbfe061055d58a02b2b25a577c14be68e48545a55f05991d0dc22ee42'],
  'forward.placed.morph.stretch.specular.fog.additive': ['0950a4d1e6f39d2ae2109754a9f5fa18e08754645d794502f24426147640986b', '99f43f955bcbf9d4350c44f283b9a4c30e8667953d6eb399eb9e73f6fe7f15ce'],
  'forward.placed.specular.additive': ['30195a8b42180614a603a346e9f05aa2be231ca0ccbf6d8fb4db190040416db6', '52191c8d5f9215b3678be8c7225141a6f8462951edf234575644dc55f0a0959e'],
  'forward.placed.specular.fog.additive': ['3872f43abeeb9da4efbf00c05a6e7f00057a7e60a0310bbb4d644371c4b78f53', '647e9e3d936b28e01d32dc02f8d2da5eafc5692dd3500d6ad6cfd05588888787'],
  'forward.placed.stretch.additive': ['9b09e9bf51caea44357b8d2e266e89673b2080456ad53f7ddfd7b92ba6560264', 'e691b4aaeeb91c1a97cb54f9c36b81c995cebe366050069a40d83ad074775ed3'],
  'forward.placed.stretch.fog.additive': ['7a8df193e6c7fcaad221fa8ea42aec04c10fee66391049a2d2ebf5539f5c988b', '6030d5af34a2d873257a57981942db33634e3f658b99bddbd597faba9cdc64d7'],
  'forward.placed.stretch.specular.additive': ['e4ba71281777cabd494226961d622e392213c024981608ea0275eda79d36092b', '85e791671e4245e9b1fdbd2a5fefe5a695e6479d3922920db67883e0858740f5'],
  'forward.placed.stretch.specular.fog.additive': ['8ec015c09250345f2203068b54f9cc220f8553f3cc0d903fd44b6a609e1eb0f3', '2ba3f2b4a48098bc138bf6583a9ca88d884c3de2a95d43db4f48fe002b700984'],
  'forward.specular.additive': ['633ccdf6a0d54c895522ba9865a20909b108cca45505c003aa8104f13ddd4230', 'ea328f9aa1d8c9b2a2f894d3e7d2f95a832d3a99d6b6b5f4e36b5356120a7430'],
  'forward.specular.fog.additive': ['bda1361be1ac046e375bb7b1d51ecb6c8569e7683254db6b40006b96fcecd732', '2d45fdcebb74dcdffd28fbe9ea1944fde2fca3676c64bdf353bb698bd11850f5'],
  'forward.stretch.additive': ['6a78469873ba4c65e90e6bbb661dcff98f96d019ca02964fc778aafbf195598d', '669b1fecbdf237f5b39fb1777b2d386adbef59cbf91463d6f6296cfb20ab4ea1'],
  'forward.stretch.fog.additive': ['d7b8b7514aa4d6f58545c64587962d5da4f83a4d5bff3388dabbab6e760b2798', 'c9fd567a1f98148ba3b77562d014a7fbdf96fa681426efc7dc95514b0a1cbebc'],
  'forward.stretch.specular.additive': ['9578ebf0f036475ecb30572d4755fb4f49a75effdbaba3ae617de886148f5c69', '7c1feb1916ae0ae4c873298c9fe36a8b222bf4a3cf7a5d5aa76a10ab891faa33'],
  'forward.stretch.specular.fog.additive': ['4bd1bc9a3d14f3be1dad09681466ab571b9a6299ee9f206dc8315900eb4b5e10', '3b37843c8e877b77ba224d36576a62bc08264b7acede85873c7ecfd595294d2f'],
};

test('module texts: each additive text is its text with fs_additive appended, the fog form with fog; no other text has it', () => {
  const bases = baseModules();
  assert.equal(bases.size, 40);
  const [plain, fogged] = FORWARD_ADDITIVE_PIECE;
  // The fog form differs in its return line alone: the colour goes through applyFog, as in the other entry points.
  assert.equal(fogged, plain.replace('return vec4f(shadeSurface(in, s) * s.alpha, 0.0);', 'return applyFog(vec4f(shadeSurface(in, s) * s.alpha, 0.0), in.clip);'));
  assert.notEqual(fogged, plain);
  const texts = new Map<string, string>();
  for (const [f, base] of bases) {
    const text = forwardModuleWgsl(f | MODULE_ADDITIVE), name = forwardModuleName(f | MODULE_ADDITIVE);
    assert.equal(name, `${forwardModuleName(f)}.additive`);
    assert.equal(text, base + (f & MODULE_FOG ? fogged : plain), name);
    assert.equal(text.split('fn fs_additive(').length, 2, name);
    texts.set(name, text);
    // Nothing without the feature has the entry point.
    assert.ok(!base.includes('fs_additive'), forwardModuleName(f));
  }
  assert.equal(texts.size, 40);
  for (const t of [shadowDepthWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthMorphStretchWgsl, shadowTileWgsl, outputWgsl]) {
    assert.ok(!t.includes('fs_additive'));
  }
  // The fog text asked for directly with the feature is the same text; the default text is the default.
  assert.equal(forwardFogWgsl(MODULE_ADDITIVE), forwardModuleWgsl(MODULE_ADDITIVE | MODULE_FOG));
  assert.equal(forwardModuleWgsl(0), forwardWgsl);
  assert.deepEqual([...texts.keys()].sort(), Object.keys(ADDITIVE_FIXTURE).sort());
  for (const [name, text] of texts) {
    const before = undoCustomEnvironment(text, name);
    assert.equal(sha(before), ADDITIVE_FIXTURE[name][0], name);
    assert.equal(sha(undoAmbient(before, name)), ADDITIVE_FIXTURE[name][1], name);
  }
});

// ---------------------------------------------------------------------------------------------------------------

/** A device that records the modules and pipelines the forward pipelines are created with. */
function recordingCache() {
  const modules: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string }) => ({ label: d.label }),
    createPipelineLayout: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

function quadMesh(name: string, material: number, layout: 'static' | 'skinned' = 'static'): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  const vertices = new Uint8Array(4 * stride);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
  });
  return {
    name, layout, vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

/** Opaque, blend, lit additive, unlit textured additive and an additive one that opts out of fog (both double-sided). */
const MATERIALS: MaterialDesc[] = [
  MATERIAL,
  { ...MATERIAL, name: 'blend', alphaMode: 'blend' },
  { ...ADDITIVE, name: 'lit additive', roughnessFactor: 0.3 },
  { ...ADDITIVE, name: 'unlit additive', unlit: true, baseColorTexture: 0, doubleSided: true },
  { ...ADDITIVE, name: 'additive without fog', fog: false, doubleSided: true },
];
const TEXTURES = [{ name: 't', usage: 'baseColor', colorSpace: 'srgb' }] as unknown as SceneContent['textures'];

/** The pipeline descriptor a variant was compiled with. */
function descriptorOf(pipelines: Map<string, GPURenderPipelineDescriptor>, pipeline: unknown): GPURenderPipelineDescriptor {
  return pipelines.get((pipeline as { label: string }).label)!;
}

test('variants: an additive material draws with fs_additive under the blend state, depth-tested, no depth write; others are untouched', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const { forward, ready } = createForwardPipelines(cache, 'rgba16float', 4);
  await ready;
  const shadows = await createShadowPipelines(cache, forward);
  const meshes = [quadMesh('q', 0), quadMesh('s', 0, 'skinned')];
  // Without additive materials: the numbers the content always had, and no additive module.
  const before = forwardVariantsFor({ meshes, textures: TEXTURES, materials: MATERIALS.slice(0, 2), statics: [], lights: [] }, forward);
  await ensureForwardVariants(forward, before);
  assert.ok(modules.every((m) => !m.includes('additive')), modules.join());
  const blendVariant = variantOf(0, LAYOUT_STATIC, ALPHA_BLEND, 0);
  assert.ok(before.has(blendVariant));
  const blend = descriptorOf(pipelines, forward.pipelines[blendVariant]);
  assert.equal(blend.fragment!.entryPoint, 'fs_blend');
  assert.equal((blend.fragment!.module as unknown as { label: string }).label, 'forward');
  const seen = new Set(modules);

  for (const fog of [null, 'hdr'] as const) {
    const content: SceneContent = { meshes, textures: TEXTURES, materials: MATERIALS, statics: [], lights: [] };
    const variants = forwardVariantsFor(content, forward, fog);
    await ensureForwardVariants(forward, variants);
    let additive = 0;
    for (const v of variants) {
      const word = variantWord(forward.features, v), d = descriptorOf(pipelines, forward.pipelines[v]);
      const module = (d.fragment!.module as unknown as { label: string }).label;
      const isAdditive = (word & FEATURE_ADDITIVE) !== 0;
      assert.equal(module.endsWith('.additive'), isAdditive, d.label);
      assert.equal(d.label!.endsWith('.additive'), isAdditive, d.label);
      if (!isAdditive) {
        // The opaque and blend materials draw with what they always did (their word, without fog, is its own index).
        if (!fog) assert.ok(before.has(v), d.label);
        continue;
      }
      additive++;
      // A word above bit 11: an index from the engine's table; the base variant is the blend one of its layout and sidedness.
      assert.ok(((v / BASE_VARIANTS) | 0) >= FEATURE_INDEX_FIRST);
      assert.equal(((baseVariant(v) % 6) / 2) | 0, ALPHA_BLEND);
      assert.equal(d.fragment!.entryPoint, 'fs_additive');
      assert.equal((d.vertex.module as unknown as { label: string }).label, module);
      // The engine's one blend state, the same object as the blended material's; depth tested, never written.
      assert.equal(d.fragment!.targets[0]!.blend, blend.fragment!.targets[0]!.blend);
      assert.deepEqual(d.fragment!.targets[0]!.blend, {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      });
      assert.deepEqual(d.depthStencil, { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' });
      assert.equal(d.primitive!.cullMode, baseVariant(v) & 1 ? 'none' : 'back');
      // No layout, binding or constant of its own: the module and the entry point are all of it.
      assert.equal((d.layout as unknown as { label: string }).label, 'forward');
      const unlit = (word & UNLIT) !== 0;
      assert.equal(module, `forward${unlit ? '.extended' : ''}${word & FEATURE_FOG ? '.fog' : ''}.additive`);
      assert.deepEqual(Object.keys(d.fragment!.constants!).sort(), ['MAP_BASE', 'MAP_EMISSIVE', 'MAP_NORMAL', 'MAP_ORM', ...(unlit ? ['UNLIT'] : [])].sort());
      if (unlit) assert.equal(d.fragment!.constants!.UNLIT, 1);
      // Fog follows the scene and the material's opt-out, as for any material: the one that opts out is the untextured
      // double-sided one.
      const optedOut = (word & ~FEATURE_FOG) === FEATURE_ADDITIVE && (baseVariant(v) & 1) === 1;
      assert.equal((word & FEATURE_FOG) !== 0, fog !== null && !optedOut, d.label);
    }
    // Three additive materials on two layouts.
    assert.equal(additive, 6, `fog ${fog}`);
  }
  // The opaque and blended materials' fog text, and the additive texts: lit and unlit, with fog and without.
  assert.deepEqual(modules.filter((m) => !seen.has(m)).sort(), [
    'forward.additive', 'forward.extended.additive', 'forward.extended.fog.additive', 'forward.fog', 'forward.fog.additive',
  ].sort());
  // Blended items never cast, but every number has a depth pipeline: that of its base variant, as for fog words.
  fillShadowDepth(shadows);
  for (const w of [FEATURE_ADDITIVE, FEATURE_ADDITIVE | FEATURE_FOG, TEX_BASE | UNLIT | FEATURE_ADDITIVE]) {
    for (let base = 0; base < BASE_VARIANTS; base++) {
      const v = featureIndexOf(forward.features, w) * BASE_VARIANTS + base;
      assert.equal(shadows.depth[v], shadows.byBase[base]);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------

type Rgba = number[];
type BlendComponent = { srcFactor: string; dstFactor: string; operation: string };

/** `src` blended onto `dst` by a GPUBlendState, as the pipelines are created with it. */
function blendWith(state: { color: BlendComponent; alpha: BlendComponent }, src: Rgba, dst: Rgba): Rgba {
  const factor = (name: string): number => {
    switch (name) {
      case 'one': return 1;
      case 'zero': return 0;
      case 'src-alpha': return src[3];
      case 'one-minus-src-alpha': return 1 - src[3];
      default: throw new Error(`factor ${name} not modelled`);
    }
  };
  return src.map((s, k) => {
    const c = k < 3 ? state.color : state.alpha;
    assert.equal(c.operation, 'add');
    return s * factor(c.srcFactor) + dst[k] * factor(c.dstFactor);
  });
}

const PREMULTIPLIED = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

/** The fragment entry points of a module text, translated: what fs_additive and fs_blend return for a colour and alpha. */
function fragments(text: string, fog: boolean) {
  const t = translate(text, fog ? ['fs_additive', 'fs_blend', 'applyFog', 'fogFactor'] : ['fs_additive', 'fs_blend'], true);
  const at = { colour: [0, 0, 0], alpha: 1 };
  // sampleSurface and shadeSurface are the shading, which additive does not change: stand-ins that give the surface's
  // alpha and the colour it shades to (lit or unlit alike).
  t.globals.sampleSurface = () => ({ alpha: Math.fround(at.alpha) });
  t.globals.shadeSurface = () => at.colour.map(Math.fround);
  const run = (entry: string, colour: number[], alpha: number, clip: number[]): Rgba => {
    at.colour = colour; at.alpha = alpha;
    return t.fns[entry]({ clip }, true) as Rgba;
  };
  return {
    additive: (colour: number[], alpha: number, clip = [0, 0, 0.5, 1]): Rgba => run('fs_additive', colour, alpha, clip),
    blend: (colour: number[], alpha: number, clip = [0, 0, 0.5, 1]): Rgba => run('fs_blend', colour, alpha, clip),
    globals: t.globals,
  };
}

const close = (a: number[], b: number[], tolerance: number, what: string): void => {
  for (let c = 0; c < a.length; c++) assert.ok(Math.abs(a[c] - b[c]) <= tolerance * Math.max(1, Math.abs(b[c])), `${what}, channel ${c}: ${a[c]} vs ${b[c]}`);
};

test('the output: alpha 0, so the blend state adds colour × alpha and darkens nothing; layers sum in any order; alpha scales the light', () => {
  // The lit default text and the unlit extended one: fs_additive is the same piece in both.
  for (const features of [MODULE_ADDITIVE, MODULE_ADDITIVE | MODULE_EXTENDED, MODULE_ADDITIVE | MODULE_STRETCH | MODULE_MORPH | MODULE_EXTENDED]) {
    const f = fragments(forwardModuleWgsl(features), false);
    for (let k = 0; k < 2000; k++) {
      const colour = [rand(0, 8), rand(0, 8), rand(0, 8)], alpha = k % 9 === 0 ? 0 : k % 11 === 0 ? 1 : rand(0, 1);
      const background = [rand(0, 4), rand(0, 4), rand(0, 4), k % 2 ? 1 : rand(0, 1)];
      const out = f.additive(colour, alpha);
      // Alpha 0 is written: the surface hides none of what is behind it.
      assert.equal(out[3], 0);
      close(out.slice(0, 3), colour.map((c) => c * alpha), 1e-6, 'colour × alpha');
      const pixel = blendWith(PREMULTIPLIED, out, background);
      // The light is added to the background, which keeps its alpha; no channel goes down.
      close(pixel, [...background.slice(0, 3).map((b, c) => b + colour[c] * alpha), background[3]], 1e-6, 'added');
      for (let c = 0; c < 4; c++) assert.ok(pixel[c] >= background[c], `channel ${c} darkened`);
      if (alpha === 0) assert.deepEqual(pixel, background);
      // Two overlapping layers are the sum, whichever is drawn first.
      const colour2 = [rand(0, 8), rand(0, 8), rand(0, 8)], alpha2 = rand(0, 1);
      const out2 = f.additive(colour2, alpha2);
      const ab = blendWith(PREMULTIPLIED, out2, blendWith(PREMULTIPLIED, out, background));
      const ba = blendWith(PREMULTIPLIED, out, blendWith(PREMULTIPLIED, out2, background));
      const sum = [...background.slice(0, 3).map((b, c) => b + colour[c] * alpha + colour2[c] * alpha2), background[3]];
      close(ab, sum, 1e-6, 'sum');
      close(ba, sum, 1e-6, 'sum, other order');
      // A blended surface of the same colour and alpha covers alpha of the background instead: over a background
      // brighter than its colour it darkens it, which additive never does.
      if (alpha > 0.05) {
        const bright = [9, 9, 9, 1];
        const covered = blendWith(PREMULTIPLIED, f.blend(colour, alpha), bright);
        assert.ok(covered.slice(0, 3).some((c) => c < 9), 'blend covers');
        assert.equal(f.blend(colour, alpha)[3], Math.fround(alpha));
      }
    }
    // Tint and texture alpha are in s.alpha: a faded puff adds a fraction of its light, a transparent one nothing.
    assert.deepEqual(f.additive([4, 2, 1], 0.25), [1, 0.5, 0.25, 0]);
    assert.deepEqual(f.additive([4, 2, 1], 0), [0, 0, 0, 0]);
  }
});

test('the output in fog: the added light is colour × alpha × (1 − f), fading to nothing, never towards the fog colour', () => {
  const f = fragments(forwardModuleWgsl(MODULE_ADDITIVE | MODULE_FOG), true);
  const fogged = (x: number[], factor: number, fog: number[]): number[] => x.map((v, c) => (c < 3 ? v * (1 - factor) + fog[c] * factor : v));
  for (let k = 0; k < 2000; k++) {
    const fog = [rand(0, 3), rand(0, 3), rand(0, 3)];
    const near = rand(0.05, 1), depth = rand(near, 500), density = k % 7 === 0 ? 0 : Math.exp(rand(-8, 0));
    f.globals.frame = { camera: [0, 0, 0, near], fog: [...fog, density] };
    const clip = [0, 0, Math.fround(near / depth), 1];
    const factor = fogFactor(density, depth);
    const colour = [rand(0, 8), rand(0, 8), rand(0, 8)], alpha = k % 5 === 0 ? 1 : rand(0, 1);
    const out = f.additive(colour, alpha, clip);
    assert.equal(out[3], 0);
    close(out.slice(0, 3), colour.map((c) => c * alpha * (1 - factor)), 1e-4, 'fogged light');
    // Never more than without fog, and a black additive surface adds nothing whatever the fog colour: the fog colour
    // never enters. (Had the fragment kept alpha, the fog would add fog × alpha × f.)
    for (let c = 0; c < 3; c++) assert.ok(out[c] <= Math.fround(colour[c] * alpha) * (1 + 1e-6), `channel ${c}`);
    assert.deepEqual(f.additive([0, 0, 0], alpha, clip), [0, 0, 0, 0]);
    // At one depth, the additive surface fogged over its background fogged is the lit background fogged: the light
    // is seen through the same fog as the surface it lies on.
    const background = [rand(0, 4), rand(0, 4), rand(0, 4), 1];
    const left = blendWith(PREMULTIPLIED, out, fogged(background, factor, fog));
    const right = fogged([...background.slice(0, 3).map((b, c) => b + colour[c] * alpha), 1], factor, fog);
    close(left, right, 1e-4, 'fog commutes');
  }
  // Fully fogged (a fragment at the horizon): the light is gone exactly, in single precision, and the pixel is the
  // background it was.
  f.globals.frame = { camera: [0, 0, 0, 0.1], fog: [0.5, 0.6, 0.7, 1] };
  const gone = f.additive([7, 8, 9], 1, [0, 0, 1e-9, 1]);
  assert.deepEqual(gone, [0, 0, 0, 0]);
  assert.deepEqual(blendWith(PREMULTIPLIED, gone, [0.5, 0.6, 0.7, 1]), [0.5, 0.6, 0.7, 1]);
  // Density 0: what it adds without fog.
  f.globals.frame = { camera: [0, 0, 0, 0.1], fog: [0.5, 0.6, 0.7, 0] };
  assert.deepEqual(f.additive([4, 2, 1], 0.5, [0, 0, 0.01, 1]), [2, 1, 0.5, 0]);
});

// ---------------------------------------------------------------------------------------------------------------

test('a scene: additive items sort with the blended ones far to near, cast nothing, are not merged, and have bind groups of their own', async () => {
  const fake = installFakeWebGpu();
  const modules: string[] = [];
  type Device = Record<string, unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const create = device.createShaderModule as (m: { label: string }) => unknown;
      device.createShaderModule = (m: { label: string }) => { modules.push(m.label); return create(m); };
      return device;
    };
    return adapter;
  };
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const materials = [MATERIAL, { ...MATERIAL, name: 'blend', alphaMode: 'blend' as const }, ADDITIVE];
    const meshes = [quadMesh('q', 0), quadMesh('p', 2)];
    const sun: LightDesc = { kind: 'directional', position: [0, 0, 0], range: 0, direction: [0, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, layer: 0 };
    // Content without an additive material creates no additive module and keys its bind groups as before.
    const without = await engine.createScene({ meshes: [meshes[0]], textures: [], materials: materials.slice(0, 2), statics: [], lights: [] });
    assert.equal(without.internal.materials.bindGroups.length, 1);
    without.destroy();
    assert.ok(modules.every((m) => !m.includes('additive')), modules.join());

    // Two additive statics placed once (blended statics are never merged), and spawned items of all three kinds.
    const scene = await engine.createScene({
      meshes, textures: [], materials, lights: [sun],
      statics: [{ mesh: 1, position: [0, 0, -2], rotation: [0, 0, 0, 1], scale: 1 }, { mesh: 1, position: [1, 0, -3], rotation: [0, 0, 0, 1], scale: 1 }],
    });
    assert.ok(modules.includes('forward.additive'), modules.join());
    // The additive material's group is its own; the opaque and blended ones share theirs (equal textures and sampler).
    const ms = scene.internal.materials;
    assert.equal(ms.bindGroups.length, 2);
    assert.equal(ms.bindGroupOf[0], ms.bindGroupOf[1]);
    assert.notEqual(ms.bindGroupOf[2], ms.bindGroupOf[1]);
    const world = scene.internal.world;
    assert.equal(world.mergedStatics, 0);
    for (const l of world.casterLists) assert.equal(l.count, 0, 'an additive static in a caster list');
    assert.ok(world.blendBundles.some((b) => b !== null));
    // Far to near: blend at 15 m, additive at 10 m, blend at 5 m, additive at 3 m; and an opaque one.
    const far = scene.spawn('q', { materials: [1] }), mid = scene.spawn('p'), near = scene.spawn('q', { materials: [1] }), nearest = scene.spawn('p');
    scene.setPosition(far, 0, 0, -10); scene.setPosition(mid, 0, 0, -5); scene.setPosition(near, 0, 0, 0); scene.setPosition(nearest, 0, 0, 2);
    const solid = scene.spawn('q');
    scene.setPosition(solid, -1, 0, 0);
    engine.frame(scene, camera, 16);
    const dyn = scene.internal.dynamic;
    assert.equal(dyn.blendCount, 4);
    assert.equal(dyn.solidCount, 1);
    const variantOfHandle = (h: number): number => dyn.itemVariant[dyn.firstItem[scene.slotOf(h)]];
    const blendV = variantOfHandle(far), addV = variantOfHandle(mid);
    assert.equal(blendV, variantOf(0, LAYOUT_STATIC, ALPHA_BLEND, 0));
    assert.equal(dyn.features!.words[(addV / BASE_VARIANTS) | 0], FEATURE_ADDITIVE);
    assert.equal(baseVariant(addV), baseVariant(blendV));
    const drawn = (): number[] => {
      const out: number[] = [];
      for (let i = 0; i < dyn.list.count; i++) out.push(dyn.list.data[i * DRAW_FIELDS + D_PIPELINE]);
      return out;
    };
    assert.deepEqual(drawn().slice(-4), [blendV, addV, blendV, addV]);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    // A slot reused by an additive instance where a blended one was: re-keyed like any material change.
    scene.despawn(near);
    const again = scene.spawn('q', { materials: [2] });
    scene.setPosition(again, 0, 0, 0);
    engine.frame(scene, camera, 32);
    assert.deepEqual(drawn().slice(-4), [blendV, addV, addV, addV]);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('skinned and stretched additive content is numbered at build like any word above bit 11', () => {
  const { forward } = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const meshes = [quadMesh('q', 0), quadMesh('s', 0, 'skinned')];
  const variants = forwardVariantsFor({ meshes, textures: [], materials: [ADDITIVE], statics: [], lights: [] }, forward, null, [1, 1]);
  const words = new Set([...variants].map((v) => variantWord(forward.features, v)));
  assert.deepEqual([...words].sort((a, b) => a - b), [FEATURE_ADDITIVE, FEATURE_ADDITIVE | FEATURE_STRETCH, FEATURE_ADDITIVE | FEATURE_STRETCH | FEATURE_MIRROR].sort((a, b) => a - b));
  for (const v of variants) assert.equal(((baseVariant(v) % 6) / 2) | 0, ALPHA_BLEND);
  assert.ok([...variants].some((v) => ((baseVariant(v) / 6) | 0) === LAYOUT_SKINNED));
  assert.throws(() => forwardVariantsFor({ meshes, textures: [], materials: [ADDITIVE], statics: [], lights: [] }), /additive materials/);
});
