// The 0.5.1 fixtures use the separable PCF sampler in all forward variants.
// Additive blending (ARCHITECTURE §6, §7; MaterialDesc.alphaMode 'additive', materials.ts FEATURE_ADDITIVE, the additive
// piece of shaders/forward.wgsl.ts). An additive material is a blended one (ALPHA_BLEND: the one far-to-near list, depth
// test without depth write, no shadow) whose feature word has bit 27, which selects the fs_additive entry point of a
// module that is the text the word would otherwise use with that entry point appended. Checked here: the bit and the
// API; the module texts (each its text with the piece, no other text touched, hashes); the output algebra from the WGSL
// itself, translated, under the blend state the pipelines are created with (alpha 0 written, light added and nothing
// darkened, overlapping layers summed in any order, alpha scaling the light, fogged light fading to nothing); the
// variants and pipelines; and a scene on the fake device (bind groups, blend list order, no casting, no merge).
import { hasName } from './forward-names.ts';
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
import type { Instance } from '../../src/scene/instance.ts';
import type { LightDesc, MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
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
import { undoShadowKernel } from './shadow-kernel-lines.ts';
import { undoLocalLightWalk } from './light-walk-lines.ts';
import { undoOrthographic } from './view-lines.ts';
import { undoJitterSlot } from './jitter-slot-lines.ts';
import { undoHalfVector } from './half-vector-lines.ts';
import { undoShadowStrength } from './shadow-strength-lines.ts';
import { undoMorphWindow } from './morph-window-lines.ts';
import { undoRatioStride } from './ratio-stride-lines.ts';
import { translate } from './wgsl-scalar.ts';
import '../support/material-options.ts';


const MATERIAL: MaterialDesc = {
  name: 'm',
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
  assert.equal(materialFeatures({ ...ADDITIVE, unlit: true, colorTexture: 0 }), TEX_BASE | UNLIT | FEATURE_ADDITIVE);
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
      new RegExp(`material 0 \\(puff\\): bad alphaMode ${bad} \\(opaque, mask, blend, additive, multiply or premultiplied\\)`));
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
  'forward.additive': ['f65df1ad4e604b4836811e64be630e79c0fce081da880ee6cb0fd767506fcce6', '69878ea0b94f00939292241dcdf65985c39d55b75296514baa07f32fbc78627a'],
  'forward.extended.additive': ['d14ccd543939a07614a110c4b65632df24f8dedd88ae10b94ebce1ece11e6635', 'db5805cb83b042f64e2375a453d44efa9008997e8966e65b7e743815c8d732a4'],
  'forward.extended.fog.additive': ['a5dd2032658fdaad661aba3f48294399cec0e2e4a66beec1b2d929384ceeceb2', 'f76a6372a02e3d1202469857fec0f0fbfd3482bcadf513e9c000af3f630a3d71'],
  'forward.extended.specular.additive': ['c4324b45bf24d166eeaffc173d87533e69099278c2b3e1ad7e4db89eb22b7525', '1b0c17e9dce7275ffc44ae4ef522133d2d9a4f00d355ce6bf0dca18d6fe68940'],
  'forward.extended.specular.fog.additive': ['6ff110e5513f0235ac9d309d639c00a1b1f3364cbe9b006e67e04285ed69d7ab', '1e5057abdb053f030e4a4915aa262701a7d4320c1c910306645d0c8eed9d5b16'],
  'forward.fog.additive': ['77f0dc8cf6fd5b370dc0b9ad7c6e35c25574ea94bd2a0260758599ecf1075adc', 'c830083eae6d887c145ad060ad2eeeeb0ead1a9528bc0e9c05371685e458737d'],
  'forward.morph.additive': ['4a5f75540b0da391835e936ce2db787fe3514a3c388b4f96f6cfd3fa2c9036e8', 'deb883d055a513a7c01df4fe93fc69426d9febd1d9f4c100fd985f7442506abc'],
  'forward.morph.fog.additive': ['e541a407df81d3393f8295f7c759ae2921cfc3920cc2a5e0e12837dc334add73', 'dc00db68384861742385d89a5ca639b170f1ccfbc0ce5b6f50f7d85ee1cf4b96'],
  'forward.morph.specular.additive': ['adef7deccad2dbc575c4bed2c56e07cc17f7b06853433cf7a175e3334635f42d', 'bd64c59b56091b42b3481144743a7eb0951aa895128e70a98ab049720a005c94'],
  'forward.morph.specular.fog.additive': ['7a35727f5407943ce7b2d3a958245f1552f80521628d9ef0f433893d613ae9f5', '0fe258dd35dea04801dc3c4bbfb5534c52214e2bdbaf94265e50e329ea812e84'],
  'forward.morph.stretch.additive': ['a30781f39f66adbc9ec8c1120b2db3c988bd73622515e29e4e50736dfad825b4', 'aabcfae8a34543d48947ba66663b9ce7ad39357a2999fddfad86c90356d87e03'],
  'forward.morph.stretch.fog.additive': ['12bd6d77533cc357c254a4fdff88cd176fb7afa07c9ac168e785f5bec638d2b5', '4cbcf8889757ab788cf0d171ea5a095adabef32be22511bd82b7719a5e285732'],
  'forward.morph.stretch.specular.additive': ['00642389d1e2bc3df83c87986b63ec81f643ada7f1bbb22c894dfb6c2d45bfcd', '3c7db5e06376162c4ba8e3bd47364ef0482c1a23f891bc95a7611a581eeffa26'],
  'forward.morph.stretch.specular.fog.additive': ['09c146dec1adf781830ad052235c5af24beb92190796b10152d99f9d8c93a18e', '387bd115011ad4036472c9611ef4ac578cf31674c03e41b8cdf1a45b0ba03dd6'],
  'forward.placed.additive': ['315d9879edc6981cddf20753ae8133af9b24cee8e5a411945b1f8b463e84d584', 'a281f835eb2e663ab9f22faa5f8269fbf38a4abffe24d0ae18f69c6237458816'],
  'forward.placed.extended.additive': ['1f32a6d779f92cf1a0ca49ea906cd0914bf5dc3a6957739ea4d0693b0189b293', 'e5a2b4e956eabbe42dfabcd0c18335ce065fb75c71f5b6d27264076f86a547ae'],
  'forward.placed.extended.fog.additive': ['37897af1e957656bb3aad9c8e8a2174a11c501dcb7edfe646526ea4c9eda3406', '1c3bc996335db08d57594924c0f0556ad486e4e522c77a8062de98d4189fc6a9'],
  'forward.placed.extended.specular.additive': ['8c2dc0b8dfde19397886a439e1bba10cf8c8c640385b669220e3a257ff80d9d0', '34fd0ca047c5009dfedf043b00a38d4eb7d8485a7dee7a92266fc7e41119200c'],
  'forward.placed.extended.specular.fog.additive': ['cb2c2db3ce0325b059bcdaf2be368c018a202a1d9d28b676c58be62bcd6b8ba1', '2301ff756ed31359d65b03fd6d19ca4b0c5b66a8e4ae30e2853df5b938625783'],
  'forward.placed.fog.additive': ['7772dba15f02bb702d6d93b8d7f4f2e7fa0cc65db520567172d81ea85b37a5aa', 'd73771baffabe4d0d7cef02c1d0031486e3baef4c587f31d2b2267e990d901ff'],
  'forward.placed.morph.additive': ['98e048eb10196e262143e93ceda097f30cebff6e2bdd19ba3daf42ae714ca864', '259c167d03520e7f3f1a1f3e17510e17352021aa274572148b8631fb924d71ce'],
  'forward.placed.morph.fog.additive': ['50725460a253b8f61c919f8f9eae75e04536b05ac2632e180ebab501041437d6', '4d34b340381a4170807aeea37ba1888f38db989cf3afbb381022b3e54e8f9c4a'],
  'forward.placed.morph.specular.additive': ['2758666edc19994e3bb68fb2b65e41987852a7db1c03dcfb51699fb11ca317a3', '8ec40a48c2aba7c31118e17e6443ef370e543ee7b2f4dc5a434bbcd7efa6473e'],
  'forward.placed.morph.specular.fog.additive': ['73f91473ad3bb8e2c340803f7289bfcee0c81572b5b26e18ca226aa95e4861a9', '6046e1be2196de1e99329dd1ee27a72d33ea4e65338725e353b2201cdcf992a6'],
  'forward.placed.morph.stretch.additive': ['5cd452681788fa17a4ecf746bf9fbd1690252fe4f9c9ddda13710ff4dc3d4c63', '4e77f7c96d528657a719108440acff9a3e63fdd15c87f659b2ca3ac2377e8494'],
  'forward.placed.morph.stretch.fog.additive': ['d566d8479fa246184aa535e74b2c490b08af15a0aa950d81515d1a4ecf5ec22b', 'c980823413cf264bfc0f30f234070ef749bf54c33e4f2b5af3212ed121310de9'],
  'forward.placed.morph.stretch.specular.additive': ['017d989fdae17302788ac2f92a410a15466e1eabb2122a961bcf039b77e98e03', '616697413b2e60ac2a805d422b1117cc6d4a18fed3793c87cfea685642810d17'],
  'forward.placed.morph.stretch.specular.fog.additive': ['39349b25244e833778e95e8f94857f17f6474933e0674de811a3e793acba26db', '40ac02dfe6500c7bfbd45e0aec948e268667e7e2f9b5ad7f59b616ec25a0b72f'],
  'forward.placed.specular.additive': ['228b4f144169986c5e30affe9df92c50e01fa253e71ba0909213ba88e66243a3', '2d5c8aedab760b7eeb7ab334857c2eb38eb685483fbd6b3e705f98cf9316c3f6'],
  'forward.placed.specular.fog.additive': ['897b505eca46eca6decf7f76ac94d810bf7b5a951772e6e28591e3f92154e587', '0db6d92242613f898eb1501d710b58c731c6b5c8c43d3e4064390a9e20f0c8e7'],
  'forward.placed.stretch.additive': ['43149e8ac41725cc0e8b2c4c7ffd2d484ae5c3306dcdafa3e32d58529344f7e9', '2742043f9532ed6c56b2f69b55ac44ca87c5c23263f89329d7b17044b0032be9'],
  'forward.placed.stretch.fog.additive': ['c6f38bf2fec27e43316e2d4cec6f16c259d9d6002cc793f15321019be024ca68', 'd2bcaea06d0e31f7a159b4b641c0c638680c16fd4d2ff82199b72069f6d38596'],
  'forward.placed.stretch.specular.additive': ['6aa59712fb35cbcac86faa60071a4eedcdf26423b045074ae8ee22ffbaa79c09', '3ac6fc367e5b0006cf130161ad50818ce7cbaf072f95413d0c0c477d13d5e0c2'],
  'forward.placed.stretch.specular.fog.additive': ['72faff455d20ef4f3d8ae2a55369dc899cdfc504e4bd1b752435a084576864af', '8ed3bebabb78d7dc7dc028de8dc172d027dbc65cf2023391539a242d5a6572a4'],
  'forward.specular.additive': ['2ef35e5bdccb3d8f65455826824063ca3c3277cbfbe301903b663e7583984549', '203526c69fa96dca21fb8c8f389c007d879896f452fb08fcf7986433ecbc3620'],
  'forward.specular.fog.additive': ['404a59f5e6b5af81f995d7ad6d5dd788bf6e006ebd5417bb2b29b95a27e3f5cb', 'f91c861e8bc132285f5d9c45b54960f40dab7bbc79e98eda37c5f4fdea863ed9'],
  'forward.stretch.additive': ['a0d9c608796ab39bb949b752bf2b68d62d134a83ad198bb27dbb439b5098e20b', 'd4173092ff2093ea506927920fa9272d07425f68a642537e2cdd08e8511f8817'],
  'forward.stretch.fog.additive': ['8a004279c3ffefa56669df6163632426723fce4e3b844606085a1f881f77dac5', '899f43c978ad90eb13ae880eb1e483d769f4f406d84c46b425e93389dd37f6fe'],
  'forward.stretch.specular.additive': ['fe573f7e2be7138701cd20c816358f7ee3d6da8e7921dad091655d634ed43076', '78c47583fce1a6f0010173c5a5c7fbffd4e99a9419373bb420a5c48425e876b3'],
  'forward.stretch.specular.fog.additive': ['9e1d746f33bc8b96e2dcf148a33f625a0085a8c41d5dfad2287fe4ff628e66ef', '6f2ab74a86c8f20e9456f0a03086809b8de3e9d33b646a1abb748a7aeefda5a5'],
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
    const before = undoJitterSlot(undoLocalLightWalk(undoShadowKernel(undoOrthographic(undoCustomEnvironment(undoHalfVector(undoShadowStrength(undoRatioStride(undoMorphWindow(text, name), name), name), name), name), name), name), name), name);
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
  { ...ADDITIVE, name: 'lit additive', roughness: 0.3 },
  { ...ADDITIVE, name: 'unlit additive', unlit: true, colorTexture: 0, doubleSided: true },
  { ...ADDITIVE, name: 'additive without fog', fog: false, doubleSided: true },
];
const TEXTURES = [{ name: 't', usage: 'color', colorSpace: 'srgb' }] as unknown as SceneContent['textures'];

/** The pipeline descriptor a variant was compiled with. */
function descriptorOf(pipelines: Map<string, GPURenderPipelineDescriptor>, pipeline: unknown): GPURenderPipelineDescriptor {
  return pipelines.get((pipeline as { label: string }).label)!;
}

test('variants: an additive material draws with fs_additive under the blend state, depth-tested, no depth write; others are untouched', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const shadows = await createShadowPipelines(cache, forward);
  const meshes = [quadMesh('q', 0), quadMesh('s', 0, 'skinned')];
  // Without additive materials: the numbers the content always had, and no additive module.
  const before = forwardVariantsFor({ meshes, textures: TEXTURES, materials: MATERIALS.slice(0, 2), statics: [], lights: [] }, forward);
  await ensureForwardVariants(forward, before);
  assert.ok(modules.every((m) => !m.includes('additive')), modules.join());
  const blendVariant = variantOf(0, LAYOUT_STATIC, ALPHA_BLEND, 0);
  assert.ok(before.has(blendVariant));
  const blend = descriptorOf(pipelines, forward.pipelines.get(blendVariant));
  assert.equal(blend.fragment!.entryPoint, 'fs_blend');
  assert.equal((blend.fragment!.module as unknown as { label: string }).label, 'forward');
  const seen = new Set(modules);

  for (const fog of [null, 'hdr'] as const) {
    const content: SceneContent = { meshes, textures: TEXTURES, materials: MATERIALS, statics: [], lights: [] };
    const variants = forwardVariantsFor(content, forward, fog);
    await ensureForwardVariants(forward, variants);
    let additive = 0;
    for (const v of variants) {
      const word = variantWord(forward.features, v), d = descriptorOf(pipelines, forward.pipelines.get(v));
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
      assert.equal(shadows.depth.get(v), shadows.byBase[base]);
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

/** proj (columns) of the camera's reverse-Z perspective with this near plane, as the translated view block reads it. */
const perspective = (near: number): number[][] => [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, -1], [0, 0, near, 0]];

/** The fragment entry points of a module text, translated: what fs_additive and fs_blend return for a colour and alpha. */
function fragments(text: string, fog: boolean) {
  const t = translate(text, fog ? ['fs_additive', 'fs_blend', 'applyFog', 'fogFactor', 'eyeDepth', 'fragDepth'] : ['fs_additive', 'fs_blend'], true);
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
    f.globals.frame = { camera: [0, 0, 0, near], proj: perspective(near), fog: [...fog, density] };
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
  f.globals.frame = { camera: [0, 0, 0, 0.1], proj: perspective(0.1), fog: [0.5, 0.6, 0.7, 1] };
  const gone = f.additive([7, 8, 9], 1, [0, 0, 1e-9, 1]);
  assert.deepEqual(gone, [0, 0, 0, 0]);
  assert.deepEqual(blendWith(PREMULTIPLIED, gone, [0.5, 0.6, 0.7, 1]), [0.5, 0.6, 0.7, 1]);
  // Density 0: what it adds without fog.
  f.globals.frame = { camera: [0, 0, 0, 0.1], proj: perspective(0.1), fog: [0.5, 0.6, 0.7, 0] };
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
    const sun: LightDesc = { kind: 'directional', direction: [0, -1, -0.3], intensity: 3, castShadows: true };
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
    assert.ok(hasName(modules, 'forward.additive'), modules.join());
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
    const far = scene.add('q', { materials: [1] }), mid = scene.add('p'), near = scene.add('q', { materials: [1] }), nearest = scene.add('p');
    far.position.set(0, 0, -10); mid.position.set(0, 0, -5); near.position.set(0, 0, 0); nearest.position.set(0, 0, 2);
    const solid = scene.add('q');
    solid.position.set(-1, 0, 0);
    engine.frame(scene, camera, 16);
    const dyn = scene.internal.dynamic;
    assert.equal(dyn.blendCount, 4);
    assert.equal(dyn.solidCount, 1);
    const variantOfHandle = (h: Instance): number => dyn.itemVariant[dyn.firstItem[h.slot]];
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
    near.remove();
    const again = scene.add('q', { materials: [2] });
    again.position.set(0, 0, 0);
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
  const forward = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const meshes = [quadMesh('q', 0), quadMesh('s', 0, 'skinned')];
  const variants = forwardVariantsFor({ meshes, textures: [], materials: [ADDITIVE], statics: [], lights: [] }, forward, null, [1, 1]);
  const words = new Set([...variants].map((v) => variantWord(forward.features, v)));
  assert.deepEqual([...words].sort((a, b) => a - b), [FEATURE_ADDITIVE, FEATURE_ADDITIVE | FEATURE_STRETCH, FEATURE_ADDITIVE | FEATURE_STRETCH | FEATURE_MIRROR].sort((a, b) => a - b));
  for (const v of variants) assert.equal(((baseVariant(v) % 6) / 2) | 0, ALPHA_BLEND);
  assert.ok([...variants].some((v) => ((baseVariant(v) / 6) | 0) === LAYOUT_SKINNED));
  assert.throws(() => forwardVariantsFor({ meshes, textures: [], materials: [ADDITIVE], statics: [], lights: [] }), /additive materials/);
});
