// Unlit materials and vertex colours in the renderer (ARCHITECTURE §5, §6): the extended forward
// module is the default (or placed) text plus three pieces, the colour bytes the packer writes are the
// ones the shader unpacks, the unlit bit and the colour bit reach the pipeline as override constants
// of their own variants, and content that has neither compiles exactly what it compiled before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, { FORWARD_EXTENDED_PIECES, forwardExtendedWgsl, forwardPlacedWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { VERTEX_OFFSET_COLOR } from '../../src/asset/pack-format.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { BASE_VARIANTS, createForwardPipelines, ensureForwardVariants, pipelineVariant, TEX_DEFAULT } from '../../src/render/forward-pipelines.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, ALPHA_OPAQUE, TEX_ALL, TEX_BASE, UNLIT, UVX_NORMAL, buildMaterialTables, checkMaterialOverride, materialTextures,
} from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from '../../src/render/meshes.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { installFakeWebGpu } from './fakes.ts';
import { FRAME_TYPICAL, frameSetName } from '../../src/render/forward-frame.ts';
/** The forward module the engine makes at start-up: the base text in the typical frame set (forward-frame.ts). */
const START = `forward${frameSetName(FRAME_TYPICAL)}`;

const MATERIAL: MaterialDesc = {
  name: 'm', baseColorFactor: [1, 0.5, 0.25, 1], emissiveFactor: [1, 1, 1], roughnessFactor: 0.5, metallicFactor: 0, normalScale: 1,
  occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
};
const ALL = { baseColorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3 };

function quadMesh(name: string, material: number, colors?: number[][], x = 0): MeshDesc {
  const vertices = new Uint8Array(4 * 24);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * 24, u * 65535, true);
    dv.setUint16(k * 24 + 2, v * 65535, true);
    dv.setUint16(k * 24 + 6, 65535, true);
    dv.setInt16(k * 24 + 12, 32767, true);
    if (colors) for (let c = 0; c < 4; c++) vertices[k * 24 + VERTEX_OFFSET_COLOR + c] = colors[k][c];
  });
  return {
    name, layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [x, 0, 0], aabbMax: [x + 1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
    ...(colors ? { vertexColors: true } : {}),
  };
}

test('shader texts: each extended module is its base text plus three pieces, and no other module knows them', () => {
  for (const [extended, base] of [[forwardExtendedWgsl(false), forwardWgsl], [forwardExtendedWgsl(true), forwardPlacedWgsl()]]) {
    let t = extended;
    for (const piece of FORWARD_EXTENDED_PIECES) {
      assert.equal(t.split(piece).length, 2, 'each piece is in the extended text once');
      t = t.replace(piece, '');
    }
    assert.equal(t, base);
  }
  assert.equal(forwardExtendedWgsl(false), forwardExtendedWgsl(false));
  for (const text of [forwardWgsl, forwardPlacedWgsl(), shadowDepthWgsl]) {
    for (const word of ['UNLIT', 'VERTEX_COLOR', 'unpack4x8unorm', 'pack2x16unorm']) assert.ok(!text.includes(word), word);
  }
  const ext = forwardExtendedWgsl(false);
  assert.ok(ext.includes('o.tint = inst.tint;\n  // The two unorm16'));
  assert.ok(ext.includes('if (VERTEX_COLOR) { o.tint *= unpack4x8unorm(pack2x16unorm(uv.zw)); }'));
  assert.ok(ext.includes('fn shadeSurface(in: VsOut, s: Surface) -> vec3f {\n  // Unlit'));
  assert.ok(ext.includes('if (UNLIT) { return s.base; }'));
});

test('colour bytes: what the packer writes at bytes 20–23 is what unpack4x8unorm(pack2x16unorm(uv.zw)) gives back', () => {
  // The vertex fetch turns the two little-endian unorm16 of uv.zw into floats (q / 65535, in f32); WGSL's
  // pack2x16unorm takes floor(0.5 + 65535 · clamp(e)) of each into bits 0–15 and 16–31; unpack4x8unorm reads
  // byte i of the result as component i / 255.
  const bytes = new Uint8Array(24);
  const dv = new DataView(bytes.buffer);
  const shader = (): number[] => {
    const z = Math.fround(dv.getUint16(VERTEX_OFFSET_COLOR, true) / 65535), w = Math.fround(dv.getUint16(VERTEX_OFFSET_COLOR + 2, true) / 65535);
    const word = (Math.floor(0.5 + 65535 * z) | (Math.floor(0.5 + 65535 * w) << 16)) >>> 0;
    return [0, 1, 2, 3].map((i) => ((word >>> (8 * i)) & 255) / 255);
  };
  assert.equal(VERTEX_OFFSET_COLOR, 20);
  for (let b = 0; b < 256; b++) {
    const rgba = [b, 255 - b, (b * 7) & 255, (b * 13 + 5) & 255];
    bytes.set(rgba, VERTEX_OFFSET_COLOR);
    assert.deepEqual(shader(), rgba.map((x) => x / 255), `bytes ${rgba}`);
  }
});

test('unlit materials: base colour texture only, the unlit bit, and variants of their own', () => {
  assert.equal(materialTextures({ ...MATERIAL, ...ALL, unlit: true, normalUv: [2, 0, 0, 2, 0, 0] }), TEX_BASE | UNLIT);
  assert.equal(materialTextures({ ...MATERIAL, unlit: true }), UNLIT);
  assert.equal(materialTextures({ ...MATERIAL, ...ALL, unlit: false }), TEX_ALL);
  const v = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_BASE | UNLIT);
  assert.equal(v, (TEX_BASE | UNLIT) * BASE_VARIANTS);
  // An untextured unlit material fits any geometry, like any untextured material.
  const t = buildMaterialTables([{ ...MATERIAL, uvBaked: [0, 1, -1, 0, 0], baseColorTexture: 0 }, { ...MATERIAL, name: 'flat', unlit: true }], 1);
  assert.doesNotThrow(() => checkMaterialOverride(t, 0, 1, 'x'));
  assert.equal(t.placed, false);
  assert.throws(() => buildMaterialTables([{ ...MATERIAL, unlit: 1 as unknown as boolean }], 0), /material 0 \(m\): unlit must be a boolean/);
});

/** A device that records what the forward pipelines are created with. */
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

test('the unlit and colour bits reach the pipeline: the extended module, UNLIT in the fragment stage, VERTEX_COLOR in the vertex stage', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  // The plain variants of the common texture set (the engine's start compiled them before 0.8.0) come from the
  // default module, with no constants beyond MAP_*.
  await ensureForwardVariants(forward, Array.from({ length: BASE_VARIANTS }, (_, b) => TEX_DEFAULT * BASE_VARIANTS + b), FRAME_TYPICAL);
  assert.deepEqual(modules, [START]);
  assert.equal(pipelines.size, 12);
  for (const d of pipelines.values()) {
    assert.equal(d.vertex.constants, undefined);
    assert.deepEqual(Object.keys(d.fragment!.constants!), ['MAP_BASE', 'MAP_NORMAL', 'MAP_ORM', 'MAP_EMISSIVE']);
  }
  const unlitMask = pipelineVariant(LAYOUT_SKINNED, ALPHA_MASK, 1, TEX_BASE | UNLIT);
  const unlitBlendColor = pipelineVariant(LAYOUT_STATIC, ALPHA_BLEND, 0, UNLIT, 1);
  const litColor = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_DEFAULT, 1);
  const placedColor = pipelineVariant(LAYOUT_SKINNED, ALPHA_OPAQUE, 0, TEX_ALL | UVX_NORMAL, 1);
  await ensureForwardVariants(forward, [unlitMask, unlitBlendColor, litColor, placedColor]);
  assert.deepEqual(modules, [START, 'forward.extended', 'forward.placed.extended']);
  const get = (v: number): GPURenderPipelineDescriptor => {
    const d = [...pipelines.values()].find((p) => forward.pipelines.get(v) && (forward.pipelines.get(v) as unknown as { label: string }).label === p.label);
    assert.ok(d, `variant ${v}`);
    return d;
  };
  const m = (d: GPURenderPipelineDescriptor): string => (d.vertex.module as unknown as { label: string }).label;
  let d = get(unlitMask);
  assert.equal(d.label, 'forward.skinned.mask.double.rgba16float.x4.t129');
  assert.equal(m(d), 'forward.extended');
  assert.equal(d.fragment!.entryPoint, 'fs_mask');
  assert.deepEqual(d.vertex.constants, { VERTEX_COLOR: 0 });
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, UNLIT: 1 });
  d = get(unlitBlendColor);
  assert.equal(d.label, 'forward.static.blend.back.rgba16float.x4.t128.vc');
  assert.deepEqual(d.vertex.constants, { VERTEX_COLOR: 1 });
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 0, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, UNLIT: 1 });
  d = get(litColor);
  assert.equal(m(d), 'forward.extended');
  assert.deepEqual(d.vertex.constants, { VERTEX_COLOR: 1 });
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 0, UNLIT: 0 });
  d = get(placedColor);
  assert.equal(m(d), 'forward.placed.extended');
  assert.deepEqual(d.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 1, UVX_NORMAL: 1, UVX_ORM: 0, UVX_EMISSIVE: 0, UNLIT: 0 });
});

test('variants of a scene: colour-free content asks for what it did before; colours only where a layout has them', () => {
  const plain = {
    meshes: [quadMesh('a', 0), { ...quadMesh('s', 1), layout: 'skinned', vertices: new Uint8Array(4 * 32) }],
    textures: [], materials: [MATERIAL, { ...MATERIAL, name: 'n', alphaMode: 'mask' }], statics: [], lights: [],
  } satisfies SceneContent;
  const before = [...forwardVariantsFor(plain)].sort((a, b) => a - b);
  assert.deepEqual(before, [
    pipelineVariant(0, 0, 0, 0), pipelineVariant(0, 1, 0, 0), pipelineVariant(1, 0, 0, 0), pipelineVariant(1, 1, 0, 0),
  ].sort((a, b) => a - b));
  const colored: SceneContent = { ...plain, meshes: [...plain.meshes, quadMesh('c', 0, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]])], materials: [...plain.materials, { ...MATERIAL, name: 'u', unlit: true }] };
  const after = forwardVariantsFor(colored);
  // Every material on static meshes with colours, nothing more on skinned ones (none has colours).
  for (const v of before) assert.ok(after.has(v));
  assert.ok(after.has(pipelineVariant(0, 0, 0, 0, 1)) && after.has(pipelineVariant(0, 1, 0, 0, 1)) && after.has(pipelineVariant(0, 0, 0, UNLIT, 1)));
  assert.ok(!after.has(pipelineVariant(1, 0, 0, 0, 1)));
  assert.equal(after.size, 3 * 2 + 3);
});

test('merging statics keeps meshes with and without vertex colours apart, and the colour bytes exact', () => {
  const colors = [[255, 0, 0, 255], [0, 255, 0, 128], [0, 0, 255, 0], [17, 34, 51, 68]];
  const meshes = [quadMesh('c', 0, colors), quadMesh('p', 0, undefined, 3), quadMesh('c2', 0, colors, 6)];
  const statics = meshes.map((_, mesh) => ({ mesh, position: [mesh, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }));
  const r = mergeStatics({ meshes, statics, mergeableMaterial: () => true });
  assert.equal(r.merged.length, 2);
  const colored = r.merged.find((g) => g.sources.length === 2)!;
  const plain = r.merged.find((g) => g.sources.length === 1)!;
  assert.deepEqual(colored.sources, [0, 2]);
  assert.equal(r.meshes[colored.mesh].vertexColors, true);
  assert.equal(r.meshes[plain.mesh].vertexColors, undefined);
  const m = r.meshes[colored.mesh];
  const got: number[][] = [];
  for (let v = 0; v < m.vertexCount; v++) got.push(Array.from(m.vertices.subarray(v * 24 + VERTEX_OFFSET_COLOR, v * 24 + VERTEX_OFFSET_COLOR + 4)));
  assert.deepEqual(got, [...colors, ...colors]);
});

test('a static that gives a lightmap to a mesh with vertex colours fails at createScene, naming both', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  const content = (lightmap: boolean): SceneContent => ({
    meshes: [quadMesh('painted', 0, [[1, 1, 1, 1], [2, 2, 2, 2], [3, 3, 3, 3], [4, 4, 4, 4]]), quadMesh('plain', 0)],
    textures: [], materials: [MATERIAL, { ...MATERIAL, name: 'flat', unlit: true }],
    statics: [
      { mesh: 1, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1, lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } },
      { mesh: 0, position: [2, 0, 0], rotation: [0, 0, 0, 1], scale: 1, materials: [1], ...(lightmap ? { lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } } : {}) },
    ],
    lights: [],
    lightmaps: { width: 4, height: 4, layersPerAtlas: 1, atlasCount: 1, data: new Uint16Array(4 * 4 * 4) },
  });
  await assert.rejects(engine.createScene(content(true)),
    /static 1: mesh 0 \(painted\) has vertex colours in uv\.zw, where a lightmap UV would be, so it cannot take a lightmap/);
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  // The same content without colours or unlit materials, then with them: the second scene compiles the
  // colour and unlit variants it can draw with while it builds, so none is compiled late.
  const plain = content(false);
  const before = await engine.createScene({ ...plain, meshes: [{ ...plain.meshes[0], vertexColors: undefined }, plain.meshes[1]], materials: [MATERIAL, { ...MATERIAL, name: 'flat' }] });
  engine.frame(before, camera, 16);
  const pipelinesBefore = engine.stats.pipelines;
  before.destroy();
  const scene = await engine.createScene(content(false), { keepMergedSources: true });
  // A lit and an unlit material without textures: equal texture sets but for the unlit bit, which is part of the
  // bind group's key, so the two instances of one mesh are two segments and two draws with their own pipelines.
  const a = scene.spawn('plain');
  const b = scene.spawn('plain', { materials: [1] });
  scene.setPosition(a, -1, 0, 0);
  scene.setPosition(b, 1, 0, 0);
  engine.frame(scene, camera, 32);
  assert.equal(engine.stats.dynamicDraws, 2);
  assert.ok(engine.stats.pipelines > pipelinesBefore);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  engine.destroy();
});
