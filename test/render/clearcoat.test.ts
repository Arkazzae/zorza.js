// KHR_materials_clearcoat in the renderer: the coat text of a forward module is that module's text with the coat edits
// and nothing else (the material's own light loop lines stay as they are), a coated material's word carries the coat
// and its maps and an uncoated one's does not, the coat block sits in region 9, a coated material's group has the coat
// textures at 19–21 and its shadow group the plain layout, the coat reaches the pipeline as a module, a layout and
// override constants of its own, and content without a coat compiles, binds and lays out what it did before.
import { hasName } from './forward-names.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadCoatText,
  forwardModuleWgsl, MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG,
  MODULE_MORPH, MODULE_PLACED, MODULE_SECONDARY_UV, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { FORWARD_CLEARCOAT_EDITS } from '../../shaders/coat.wgsl.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { resolveMaterial, type ResolvedTexture } from '../../src/render/content-defaults.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createForwardPipelines, ensureForwardVariants, materialLayoutFor, pipelineVariant } from '../../src/render/forward-pipelines.ts';
import { BASE_VARIANTS, featureIndex, variantWord } from '../../src/render/forward-variants.ts';
import { MATERIAL_FLOATS, MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT } from '../../src/render/material-layout.ts';
import {
  ALPHA_OPAQUE, buildMaterialTables, FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_ALL, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_GLASS, GROUP_CLEARCOAT,
  coatCode, glassMapsText, GROUP_ABSENT_SHIFT, GROUP_GLASS, GROUP_SPECULAR, groupFeatures, TEX_BASE,
} from '../../src/render/materials.ts';
import { createMaterialSet, type MaterialDefaults } from '../../src/render/materials-webgpu.ts';
import { LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { FRAME_TYPICAL, frameSetName } from '../../src/render/forward-frame.ts';
import '../support/material-options.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();
/** The forward module the engine makes at start-up: the base text in the typical frame set (forward-frame.ts). */
const START = `forward${frameSetName(FRAME_TYPICAL)}`;

// A scene build loads the coat code before it checks a coat (renderer.ts); these tables and groups are built directly.
coatCode.m = (await import('../../src/render/coat.ts')).COAT;

const MATERIAL: MaterialDesc = { name: 'm', color: [0.8, 0.7, 0.6], roughness: 0.4 };
const COATED: MaterialDesc = { ...MATERIAL, name: 'coated', clearcoat: { strength: 1, roughness: 0.2 } };
/** The light loops' lines that add a light to the material, as the light hook's anchors find them. */
const DIRECT_LINES = /^ {4}direct \+= brdf\w*\(.*\) \* radiance;$/gm;
const COAT_LINE = '\n    coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;';

test('shader texts: each coat text is its module\'s text with the coat edits, whose own light lines stay as they are', () => {
  const kinds = [
    0, MODULE_SPECULAR, MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_STRETCH, MODULE_FOG, MODULE_DISPLAY_COLOR | MODULE_FOG,
    MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_SECONDARY_UV | MODULE_SPECULAR | MODULE_PLACED, MODULE_SPECULAR | MODULE_PLACED | MODULE_FOG,
  ];
  for (const features of kinds) {
    const base = forwardModuleWgsl(features), coated = forwardModuleWgsl(features | MODULE_CLEARCOAT);
    assert.ok(!base.includes('coat'), `module ${features} without the coat knows nothing of it`);
    assert.deepEqual(coated.match(DIRECT_LINES), base.match(DIRECT_LINES), `module ${features}: the material's light lines are untouched`);
    assert.equal(coated.split(COAT_LINE).length - 1, 3, `module ${features}: a coat line after each light loop's (flat, clustered, directional)`);
    // Undoing the edits gives the text back.
    let undone = coated.split(COAT_LINE).join('');
    for (const [anchor, replacement] of [...FORWARD_CLEARCOAT_EDITS].reverse()) undone = undone.split(replacement).join(anchor);
    assert.equal(undone, base, `module ${features}`);
  }
});

test('coat bits: the coat and which maps it samples, only on a lit material with a factor above 0', async () => {
  const words = (m: MaterialDesc, textures = 3): number => buildMaterialTables([m], textures).featuresOf[0];
  assert.equal(words(MATERIAL) & FEATURE_CLEARCOAT_ALL, 0);
  assert.equal(words(COATED) & FEATURE_CLEARCOAT_ALL, FEATURE_CLEARCOAT);
  assert.equal(words({ ...MATERIAL, clearcoat: { strength: 0, strengthTexture: 0 } }) & FEATURE_CLEARCOAT_ALL, 0);
  assert.equal(words({ ...COATED, unlit: true }) & FEATURE_CLEARCOAT_ALL, 0);
  assert.equal(words({ ...COATED, clearcoat: { strength: 0.5, strengthTexture: 0, roughnessTexture: 1, normalTexture: 2 } }) & FEATURE_CLEARCOAT_ALL,
    FEATURE_CLEARCOAT | FEATURE_CLEARCOAT_MAP | FEATURE_CLEARCOAT_ROUGHNESS_MAP | FEATURE_CLEARCOAT_NORMAL_MAP);
  assert.equal(groupFeatures(words(COATED)), GROUP_CLEARCOAT);
  assert.equal(words(MATERIAL), buildMaterialTables([{ ...MATERIAL, clearcoat: undefined }], 3).featuresOf[0]);
  assert.throws(() => words({ ...MATERIAL, clearcoat: { strength: 2 } }), /clearcoat.strength must be a number in \[0, 1\]/);
  assert.throws(() => words({ ...MATERIAL, clearcoat: { strength: 1, normalTexture: 3 } }), /clearcoat.normalTexture 3 out of range/);
  // Over glass the coat keeps its bits; its layout leaves out the optional maps it does not sample, one bit each in the
  // order specular weight, specular colour, transmission, thickness, coat strength, roughness, normal (shaders/coat-glass.wgsl.ts).
  glassMapsText.wgsl = (await import('../../src/render/coat-glass.ts')).COAT_GLASS;
  const glassy = words({ ...COATED, glass: { transmission: 1 } });
  assert.equal(glassy & (FEATURE_CLEARCOAT_ALL | FEATURE_GLASS), FEATURE_CLEARCOAT | FEATURE_GLASS);
  assert.equal(groupFeatures(glassy), GROUP_SPECULAR | GROUP_GLASS | GROUP_CLEARCOAT | (0b1111111 << GROUP_ABSENT_SHIFT));
  assert.equal(groupFeatures(words({ ...COATED, glass: { transmission: 1 }, clearcoat: { strength: 1, strengthTexture: 0, normalTexture: 2 } })),
    GROUP_SPECULAR | GROUP_GLASS | GROUP_CLEARCOAT | (0b0101111 << GROUP_ABSENT_SHIFT));
});

test('material blocks: none without a coat; a coated material\'s block in region 9 with its factors and placement', () => {
  const plain = buildMaterialTables([MATERIAL, { ...MATERIAL, name: 'b' }], 0);
  assert.equal(plain.data.length, MATERIAL_FLOATS * 2, 'region 0 alone, as before');
  assert.equal(plain.clearcoat, undefined);
  const t = buildMaterialTables([MATERIAL, { ...COATED, clearcoat: { strength: 0.75, roughness: 0.3, normalScale: 0.5, uv: [2, 0, 0, 3, 0.25, 0.5] } }], 0);
  const n = 2;
  assert.equal(t.data.length, MATERIAL_FLOATS * (REGION_CLEARCOAT + 1) * n);
  assert.equal(t.clearcoat, true);
  const block = (i: number): number[] => Array.from(t.data.subarray((REGION_CLEARCOAT * n + i) * MATERIAL_FLOATS, (REGION_CLEARCOAT * n + i + 1) * MATERIAL_FLOATS));
  assert.deepEqual(block(0), new Array(MATERIAL_FLOATS).fill(0), 'an uncoated material writes no block');
  const b = block(1);
  assert.deepEqual(b.slice(MC_FACTORS, MC_FACTORS + 3).map((x) => Math.fround(x)), [0.75, 0.3, 0.5].map(Math.fround));
  assert.deepEqual(b.slice(MC_UV_LINEAR, MC_UV_LINEAR + 4), [2, 0, 0, 3]);
  assert.deepEqual(b.slice(MC_UV_OFFSET, MC_UV_OFFSET + 2), [0.25, 0.5]);
});

function recordingDevice() {
  const groups: { label: string; layout: string; entries: number[] }[] = [];
  const texture = (format: string) => ({ format, createView: () => ({ format }) });
  const device = {
    createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, destroy() {}, getMappedRange: () => new ArrayBuffer(d.size), unmap() {} }),
    createBindGroup: (d: { label: string; layout: { label: string }; entries: { binding: number }[] }) => {
      const g = { label: d.label, layout: d.layout.label, entries: d.entries.map((e) => e.binding) };
      groups.push(g);
      return g;
    },
    createSampler: (d: { label: string }) => ({ label: d.label }),
    queue: { writeBuffer() {} },
  };
  const defaults = {
    white: texture('rgba8unorm-srgb'), flatNormal: texture('rg8unorm'), whiteLinear: texture('rgba8unorm'),
    repeatSampler: {}, clampSampler: {}, samplers: new Map([['repeat|repeat|linear|linear|linear', {}]]), anisotropy: 1,
  } as unknown as MaterialDefaults;
  return { device: device as unknown as GPUDevice, defaults, groups, texture };
}

test('bind groups: a coated material\'s group has the coat textures at 19–21, its shadow group the plain layout', () => {
  const { device, defaults, texture } = recordingDevice();
  const plainLayout = { label: 'forward.material' } as unknown as GPUBindGroupLayout;
  const asked: number[] = [];
  const featureLayout = (f: number): GPUBindGroupLayout => { asked.push(f); return { label: `features ${f}` } as unknown as GPUBindGroupLayout; };
  const descs: Pick<ResolvedTexture, 'name' | 'usage'>[] = [{ name: 'c', usage: 'color' }, { name: 'coat', usage: 'orm' }, { name: 'n', usage: 'normal' }];
  const textures = [texture('rgba8unorm-srgb'), texture('rgba8unorm'), texture('rg8unorm')] as unknown as GPUTexture[];
  // Without a coat: the groups of before.
  let set = createMaterialSet(device, createMemory(), plainLayout, defaults, [MATERIAL].map(resolveMaterial), descs, textures, featureLayout);
  assert.deepEqual(asked, []);
  assert.equal(set.shadowBindGroups.length, 1);
  assert.equal(set.shadowBindGroups[0], set.bindGroups[0]);
  const materials: MaterialDesc[] = [
    { ...MATERIAL, colorTexture: 0 },
    { ...MATERIAL, name: 'coated', colorTexture: 0, clearcoat: { strength: 1, strengthTexture: 1, roughnessTexture: 1, normalTexture: 2 } },
    { ...MATERIAL, name: 'factors', colorTexture: 0, clearcoat: { strength: 0.5 } },
  ];
  set = createMaterialSet(device, createMemory(), plainLayout, defaults, materials.map(resolveMaterial), descs, textures, featureLayout);
  assert.deepEqual([...new Set(asked)], [GROUP_CLEARCOAT]);
  assert.deepEqual(Array.from(set.bindGroupOf), [0, 1, 2]);
  const label = (g: GPUBindGroup): string => (g as unknown as { layout: string }).layout;
  assert.deepEqual(set.bindGroups.map(label), ['forward.material', `features ${GROUP_CLEARCOAT}`, `features ${GROUP_CLEARCOAT}`]);
  assert.deepEqual(set.shadowBindGroups.map(label), ['forward.material', 'forward.material', 'forward.material']);
  assert.equal(set.shadowBindGroups[1], set.bindGroups[0], 'the shadow pass binds the plain group of the same textures');
  assert.deepEqual((set.bindGroups[1] as unknown as { entries: number[] }).entries, [0, 1, 2, 3, 4, 5, 19, 20, 21]);
  // The coat's strength is linear data, its normal map a normal map.
  assert.throws(
    () => createMaterialSet(device, createMemory(), plainLayout, defaults, [{ ...MATERIAL, clearcoat: { strength: 1, strengthTexture: 0 } }].map(resolveMaterial), descs, textures, featureLayout),
    /cannot be used as orm \(rgba8unorm\)/,
  );
});

/** A device that records what the forward pipelines are created with. */
function recordingCache() {
  const modules: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string; entries: unknown[] }) => ({ label: d.label, entries: d.entries }),
    createPipelineLayout: (d: { label: string; bindGroupLayouts: unknown[] }) => ({ label: d.label, groups: d.bindGroupLayouts }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

test('the coat reaches the pipeline: its module, its layout and its constants, and nothing at start-up', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  assert.deepEqual(modules, [START]);
  const word = TEX_BASE | FEATURE_CLEARCOAT | FEATURE_CLEARCOAT_NORMAL_MAP;
  const variant = featureIndex(forward.features, word, 'test') * BASE_VARIANTS + pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0) % BASE_VARIANTS;
  assert.equal(variantWord(forward.features, variant), word);
  await ensureForwardVariants(forward, [variant]);
  assert.deepEqual(modules, [START, 'forward.clearcoat']);
  const d = pipelines.get((forward.pipelines.get(variant) as unknown as { label: string }).label)!;
  assert.equal(d.label, 'forward.static.opaque.back.rgba16float.x4.t1.cc9');
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, MAP_CLEARCOAT: 0, MAP_CLEARCOAT_ROUGHNESS: 0, MAP_CLEARCOAT_NORMAL: 1 });
  assert.equal((d.layout as unknown as { label: string }).label, 'forward.clearcoat');
  const group1 = materialLayoutFor(forward, GROUP_CLEARCOAT) as unknown as { label: string; entries: { binding: number }[] };
  assert.equal(group1.label, 'forward.material.clearcoat');
  assert.deepEqual(group1.entries.map((e) => e.binding), [0, 1, 2, 3, 4, 5, 19, 20, 21]);
});

function quad(name: string, material: number): MeshDesc {
  const stride = 24, vertices = new Uint8Array(4 * stride), dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
  });
  return {
    name, layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

test('a scene with coated materials draws, shadows included, with no late compile; one without makes no coat module; WebGL 2 draws a coat too', async () => {
  const fake = installFakeWebGpu();
  const modules: string[] = [];
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Record<string, unknown>> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const create = device.createShaderModule as (d: { label: string }) => unknown;
      device.createShaderModule = (m: { label: string }) => { modules.push(m.label); return create(m); };
      return device;
    };
    return adapter;
  };
  const image = { width: 4, height: 4, close() {} } as unknown as ImageBitmap;
  const content = (materials: MaterialDesc[]): SceneContent => ({
    meshes: [quad('floor', 0), quad('a', 1)],
    textures: [{ name: 'coat', usage: 'orm', image }, { name: 'n', usage: 'normal', image }],
    materials,
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 1, 0] }],
    lights: [{ kind: 'directional', direction: [0, -1, -0.5], color: [1, 1, 1], intensity: 3, castShadows: true }],
  } as unknown as SceneContent);
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const plain = await engine.createScene(content([MATERIAL, { ...MATERIAL, name: 'b' }]));
    engine.frame(plain, camera, 16);
    assert.ok(!modules.some((m) => m.includes('clearcoat')), modules.join());
    plain.destroy();
    const scene = await engine.createScene(content([MATERIAL, { ...COATED, clearcoat: { strength: 1, strengthTexture: 0, roughnessTexture: 0, normalTexture: 1 } }]), { keepMergedSources: true });
    const h = scene.add(1, { position: [1, 1, 0] });
    engine.frame(scene, camera, 32);
    engine.frame(scene, camera, 48);
    assert.ok(hasName(modules, 'forward.clearcoat'), modules.join());
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
    const internal = scene.internal as unknown as { materials: { shadowBindGroups: GPUBindGroup[]; bindGroups: GPUBindGroup[] } };
    assert.notEqual(internal.materials.shadowBindGroups, internal.materials.bindGroups);
    h.remove();
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
  // WebGL 2 draws the coat with programs of its own (test/render/gl-clearcoat.test.ts follows them).
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = glEngine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await glEngine.createScene(content([MATERIAL, { ...COATED, clearcoat: { strength: 1, strengthTexture: 0, roughnessTexture: 0, normalTexture: 1 } }]));
    assert.ok(gl.named('shaderSource').some((c) => (c[2] as string).includes('#define CLEARCOAT')));
    glEngine.frame(scene, camera, 16);
    assert.equal(glEngine.stats.lateCompiles, 0);
    scene.destroy();
  } finally {
    glEngine.destroy();
  }
  assert.deepEqual(gl.misuse, []);
});
