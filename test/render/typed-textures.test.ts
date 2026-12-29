// Typed 3D and 2D-array textures (TextureDesc.texels, src/render/typed-textures.ts): the descriptions refused at load,
// the mip chains (expected values worked out here by hand), the hooks that declare them, their uploads and layer writes
// on both backends over fakes, and their release with the scene. examples/typed-texture-check holds the GPU side.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { ScreenPassDesc } from '../../src/render/hook-core.ts';
import { planScreenChain, type ScreenChainContext } from '../../src/render/screen-chain-plan.ts';
import { checkScreenHookDesc, SCREEN_ENGINE_NAMES } from '../../src/render/screen-hooks.ts';
import { checkHookDesc, engineModuleNames, hookEnvironment, type HookDesc } from '../../src/render/hooks.ts';
import { GROUP_ABSENT_SHIFT, GROUP_CLEARCOAT, GROUP_GLASS, GROUP_HOOK, GROUP_HOOK_DIMS_SHIFT, GROUP_HOOK_TEXTURES_SHIFT, GROUP_SPECULAR, hookGroupOf } from '../../src/render/materials.ts';
import { GROUP_LOBES, lobeMaps } from '../../src/render/lobe-layout.ts';
import { GROUP_AO } from '../../src/render/state-layout.ts';
import { texelTexture, writeTextureLayer } from '../../src/texels/index.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { checkTexels, dimensionOf, layerLevels, texelLevels, type TexelLimits } from '../../src/render/typed-textures.ts';
import type { TextureDesc, TextureTexels } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const LIMITS: TexelLimits = { max3d: 64, max2d: 128, maxLayers: 16 };
const desc = (texels: Partial<TextureTexels> = {}, extra: object = {}): TextureDesc => ({
  usage: 'data', texels: { dimension: '3d', width: 2, height: 2, depth: 2, data: new Uint8Array(32), ...texels }, ...extra,
}) as TextureDesc;

test('a typed description is checked at load: shape, format, data, limits and the other sources', () => {
  const bad = (d: TextureDesc, re: RegExp): void => assert.throws(() => checkTexels('lut', d, LIMITS), re);
  assert.equal(checkTexels('lut', desc(), LIMITS).format, 'rgba8unorm');
  bad(desc({ dimension: 'cube' as never }), /texture lut: dimension 'cube' is not '3d' or '2d-array'/);
  bad(desc({ format: 'rgba32float' as never }), /format 'rgba32float' is not one of/);
  bad(desc({ width: 0 }), /width 0 is not a whole number/);
  bad(desc({ depth: 1.5 }), /depth 1.5 is not a whole number/);
  bad(desc({ width: 65 }), /width 65 is above the 64/);
  bad(desc({ dimension: '2d-array', depth: 17 }), /depth 17 is above the 16/);
  bad(desc({ data: new Uint8Array(31) }), /data holds 31 values; it needs 32/);
  bad(desc({ format: 'rgba16float' }), /data must be a Float32Array/);
  bad(desc({ data: new Float32Array(32) }), /data must be a Uint8Array/);
  bad(desc({}, { bytes: new Uint8Array(1) }), /texels is the only source/);
  bad(desc({}, { usage: 'color' }), /usage is 'data'/);
  bad(desc({}, { colorSpace: 'srgb' }), /format rgba8unorm is linear/);
  // The same shape as an array of 2 layers takes the array's limits.
  assert.equal(checkTexels('a', desc({ dimension: '2d-array', width: 100 , data: new Uint8Array(100 * 2 * 2 * 4) }), LIMITS).width, 100);
});

/** The bits of a binary16 that holds the whole number `v` (1 to 2047): sign 0, exponent, ten bits of mantissa. */
const half = (v: number): number => { const e = Math.floor(Math.log2(v)); return ((e + 15) << 10) | Math.round((v / 2 ** e - 1) * 1024); };

test('mip chains: a box over 2 × 2 texels, over two slices too in 3D, sRGB averaged in linear light, halves for floats', () => {
  // (0 + 100 + 200 + 255) / 4 = 138.75
  const r = texelLevels(new Uint8Array([0, 100, 200, 255]), 'r8unorm', 2, 2, 1, '2d-array', true);
  assert.deepEqual(r.map((l) => [l.width, l.height, l.depth]), [[2, 2, 1], [1, 1, 1]]);
  assert.deepEqual([...r[1].data], [139]);
  // A volume halves its depth: the mean of all eight. An array keeps its layers apart.
  const eight = new Uint8Array([0, 0, 0, 0, 80, 80, 80, 80]);
  const volume = texelLevels(eight, 'r8unorm', 2, 2, 2, '3d', true);
  assert.deepEqual([volume[1].depth, [...volume[1].data]], [1, [40]]);
  const layers = texelLevels(eight, 'r8unorm', 2, 2, 2, '2d-array', true);
  assert.deepEqual([layers[1].depth, [...layers[1].data]], [2, [0, 80]]);
  // Black and white average to half the light, which sRGB stores as 188; alpha averages as it is.
  const srgb = texelLevels(new Uint8Array([0, 0, 0, 0, 255, 255, 255, 255]), 'rgba8unorm-srgb', 2, 1, 1, '2d-array', true);
  assert.deepEqual([...srgb[1].data], [188, 188, 188, 128]);
  // Odd sides lose no texel. 3 → 1: (10 + 30 + 90) / 3 = 43.3. 5 → 2, two and a half texels each:
  // (0 + 50 + 100 / 2) / 2.5 = 40 and (100 / 2 + 150 + 200) / 2.5 = 160. 7 → 3, seven thirds each:
  // (0 + 70 + 140 / 3) / (7 / 3) = 50, (140 * 2 / 3 + 210 + 280 * 2 / 3) / (7 / 3) = 210, (280 / 3 + 350 + 420) / (7 / 3) = 370.
  const next = (data: number[]): number[] => [...texelLevels(new Uint8Array(data), 'r8unorm', data.length, 1, 1, '2d-array', true)[1].data];
  assert.deepEqual(next([10, 30, 90]), [43]);
  assert.deepEqual(next([0, 50, 100, 150, 200]), [40, 160]);
  assert.deepEqual([...texelLevels(new Float32Array([0, 70, 140, 210, 280, 350, 420]), 'r16float', 7, 1, 1, '2d-array', true)[1].data],
    [half(50), half(210), half(370)]);
  // Down a column, and through the slices of a volume.
  assert.deepEqual([...texelLevels(new Uint8Array([10, 30, 90]), 'r8unorm', 1, 3, 1, '2d-array', true)[1].data], [43]);
  assert.deepEqual([...texelLevels(new Uint8Array([10, 30, 90]), 'r8unorm', 1, 1, 3, '3d', true)[1].data], [43]);
  // IEEE binary16: 1 is 0x3c00, −2 is 0xc000, 0.5 is 0x3800.
  assert.deepEqual([...texelLevels(new Float32Array([1, -2]), 'r16float', 2, 1, 1, '2d-array', false)[0].data], [0x3c00, 0xc000]);
  assert.deepEqual([...texelLevels(new Float32Array([1, 0]), 'r16float', 2, 1, 1, '2d-array', true)[1].data], [0x3800]);
  assert.equal(texelLevels(new Uint8Array(4), 'r8unorm', 2, 2, 1, '3d', false).length, 1);
});

test('layer writes: one layer with its own mips; a mipmapped volume and a wrong layer or size are refused', () => {
  const array = checkTexels('a', desc({ dimension: '2d-array', format: 'r8unorm', data: new Uint8Array(8) }, { mipmaps: true }), LIMITS);
  assert.deepEqual(layerLevels(array, 1, new Uint8Array([4, 4, 8, 8])).map((l) => [...l.data]), [[4, 4, 8, 8], [6]]);
  assert.throws(() => layerLevels(array, 2, new Uint8Array(4)), /layer 2 is not 0 to 1/);
  assert.throws(() => layerLevels(array, -1, new Uint8Array(4)), /layer -1/);
  assert.throws(() => layerLevels(array, 0, new Uint8Array(5)), /data holds 5 values; it needs 4/);
  const volume = checkTexels('v', desc({ format: 'r8unorm', data: new Uint8Array(8) }, { mipmaps: true }), LIMITS);
  assert.throws(() => layerLevels(volume, 0, new Uint8Array(4)), /create it with mipmaps: false/);
});

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const GRADE: HookDesc = {
  name: 'grade', textures: ['lut', 'tiles'], textureTypes: { lut: '3d', tiles: '2d-array' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSampleLevel(lut, hookSampler, s.base, 0.0).rgb * textureSample(tiles, hookSampler, s.uv, 1).rgb; return o; }',
};

test('a hook declares the shapes; its bind group layout bits carry them, and an all-2D hook is as before', () => {
  const def = checkHookDesc(GRADE, NAMES);
  assert.ok(def.dims! >>> GROUP_HOOK_DIMS_SHIFT > 0);
  assert.equal(hookGroupOf(def), GROUP_HOOK | (2 << GROUP_HOOK_TEXTURES_SHIFT) | def.dims!);
  assert.deepEqual([dimensionOf(def.dims!, 0), dimensionOf(def.dims!, 1)], ['3d', '2d-array']);
  const env = hookEnvironment([], [], [], def.textures, false, false, def.dims);
  assert.ok(env.includes('var lut: texture_3d<f32>;') && env.includes('var tiles: texture_2d_array<f32>;'), env);
  const flat = checkHookDesc({ ...GRADE, textureTypes: undefined, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(lut, hookSampler, s.uv).rgb * textureSample(tiles, hookSampler, s.uv).rgb; return o; }' }, NAMES);
  assert.ok(!('dims' in flat));
  assert.equal(hookGroupOf(flat), GROUP_HOOK | (2 << GROUP_HOOK_TEXTURES_SHIFT));
  assert.throws(() => checkHookDesc({ ...GRADE, textureTypes: { nope: '3d' } }, NAMES), /textureTypes names 'nope'/);
  assert.throws(() => checkHookDesc({ ...GRADE, textureTypes: { lut: 'cube' as never } }, NAMES), /texture lut has type 'cube'/);
  // Sampling a volume with 2D coordinates is the subset's error.
  assert.throws(() => checkHookDesc({ ...GRADE, textureTypes: { lut: '2d-array' } }, NAMES), /hook grade/);
});

// ---------------------------------------------------------------------------
// The two renderers over fakes

const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 0 });
const LUT = texelTexture({ name: 'lut', dimension: '3d', width: 3, height: 3, depth: 3, data: new Uint8Array(108) });
// One layer: an array all the same.
const TILES = texelTexture({ name: 'tiles', mipmaps: true, dimension: '2d-array', width: 5, height: 3, depth: 2, format: 'r8unorm', data: new Uint8Array(30) });
const content = (hookTextures: Record<string, number>, textures: TextureDesc[] = [LUT, TILES]): SceneContent => ({
  textures, meshes: [flag], materials: [{ name: 'flag', hook: 'grade', hookTextures }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
});

async function refusals(create: (c: SceneContent) => Promise<unknown>): Promise<void> {
  await assert.rejects(create(content({ lut: 0 })), /material 0 \(flag\): hook 'grade' samples tiles as a 2d-array texture, and hookTextures gives none/);
  await assert.rejects(create(content({ lut: 1, tiles: 1 })), /samples lut as a 3d texture, and hookTextures gives a 2d-array one/);
  await assert.rejects(create({ ...content({ lut: 0, tiles: 1 }), materials: [{ name: 'm', color: [1, 1, 1], colorTexture: 0 }] }), /colorTexture is texture 0 \(lut\), a 3d texture; the slot takes a 2D one/);
}

test('WebGPU: a typed texture is created in its shape, written level by level, written by layer, released with its scene', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const made: { label?: string; size: number[]; dimension?: string; mipLevelCount?: number; format: string }[] = [];
    const writes: { label: string; mip: number; z: number; size: number[]; row: number }[] = [];
    const views: (GPUTextureViewDescriptor | undefined)[] = [];
    const device = fake.device() as unknown as { createTexture(d: never): { label: string; createView(d?: GPUTextureViewDescriptor): unknown }; queue: { writeTexture(...a: never[]): void } };
    const create = device.createTexture.bind(device), write = device.queue.writeTexture.bind(device.queue);
    device.createTexture = (d: never) => {
      const t = create(d), x = d as (typeof made)[number];
      if (x.label === 'lut' || x.label === 'tiles') {
        made.push(x);
        const view = t.createView.bind(t);
        t.createView = (v) => { if (x.label === 'tiles') views.push(v); return view(v); };
      }
      return t;
    };
    device.queue.writeTexture = ((...a: never[]) => {
      const [dst, , layout, size] = a as unknown as [{ texture: { label: string }; mipLevel?: number; origin?: number[] }, unknown, { bytesPerRow: number }, number[]];
      const label = (dst.texture as unknown as { label: string }).label;
      if (label === 'lut' || label === 'tiles') writes.push({ label, mip: dst.mipLevel ?? 0, z: dst.origin?.[2] ?? 0, size, row: layout.bytesPerRow });
      write(...a);
    }) as never;
    await refusals((c) => engine.createScene(c, { hooks: [GRADE] }));
    // Without hooks, the material set's own slot check refuses it, a texture of the slot's format too.
    const flat = (t: TextureDesc) => engine.createScene({ textures: [t], meshes: [flag], materials: [{ name: 'm', colorTexture: 0 }], statics: [{ mesh: 0 }], lights: [] });
    const same = texelTexture({ name: 'same', dimension: '2d-array', width: 2, height: 2, depth: 2, format: 'rgba8unorm-srgb', data: new Uint8Array(32) });
    await assert.rejects(flat(same), /texture same \(data, rgba8unorm-srgb\) cannot be used as color/);
    // A description written without texelTexture names the function that writes one.
    await assert.rejects(flat({ name: 'raw', usage: 'data', texels: { dimension: '3d', width: 1, height: 1, depth: 1, data: new Uint8Array(4) } } as unknown as TextureDesc),
      /texture raw: .*typed textures \(texels\) are made by texelTexture of zorzajs\/texels/);
    // A typed texture is no picture a video can follow, whatever its format.
    const srgb = texelTexture({ dimension: '2d-array', width: 2, height: 2, depth: 2, format: 'rgba8unorm-srgb', data: new Uint8Array(32) });
    const shown = await engine.createScene({ textures: [srgb], meshes: [flag], materials: [{ name: 'm' }], statics: [], lights: [] });
    assert.throws(() => createVideoTexture(engine, shown, 0, 'frames'), /must be an uncompressed sRGB picture/);
    shown.destroy();
    made.length = writes.length = views.length = 0;
    // What the engine makes once, for every scene, is made before the bytes are read.
    (await engine.createScene(content({ lut: 0, tiles: 1 }), { hooks: [GRADE] })).destroy();
    const before = engine.stats.textureBytes;
    // A scene refused while loading leaves no texture behind.
    await refusals((c) => engine.createScene(c, { hooks: [GRADE] }));
    assert.equal(engine.stats.textureBytes, before);
    // What a scene takes of its own without typed textures.
    const plain = await engine.createScene({ meshes: [flag], materials: [{ name: 'm' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [] });
    const own = engine.stats.textureBytes - before;
    plain.destroy();
    made.length = writes.length = views.length = 0;
    const scene = await engine.createScene(content({ lut: 0, tiles: 1 }), { hooks: [GRADE] });
    assert.deepEqual(made.map((t) => [t.label, t.format, t.dimension, t.size, t.mipLevelCount]), [
      ['lut', 'rgba8unorm', '3d', [3, 3, 3], 1], ['tiles', 'r8unorm', '2d', [5, 3, 2], 3],
    ]);
    // Rows are packed tightly, odd ones too (writeTexture needs no 256-byte alignment).
    assert.deepEqual(writes, [
      { label: 'lut', mip: 0, z: 0, size: [3, 3, 3], row: 12 },
      { label: 'tiles', mip: 0, z: 0, size: [5, 3, 2], row: 5 },
      { label: 'tiles', mip: 1, z: 0, size: [2, 1, 2], row: 2 },
      { label: 'tiles', mip: 2, z: 0, size: [1, 1, 2], row: 1 },
    ]);
    assert.ok(views.length > 0 && views.every((v) => v?.dimension === '2d-array'), 'the array is bound as an array');
    // Level bytes: 27 × 4 for the volume, (15 + 2 + 1) × 2 for the array.
    assert.equal(engine.stats.textureBytes - before - own, 108 + 36);
    writes.length = 0;
    writeTextureLayer(scene, 1, 1, new Uint8Array(15));
    assert.deepEqual(writes.map((w) => [w.mip, w.z, w.size]), [[0, 1, [5, 3, 1]], [1, 1, [2, 1, 1]], [2, 1, [1, 1, 1]]]);
    writeTextureLayer(scene, 0, 2, new Uint8Array(36));
    assert.throws(() => writeTextureLayer(scene, 7, 0, new Uint8Array(4)), /texture 7 is not a typed texture/);
    engine.frame(scene, engine.createCamera(), 16);
    scene.destroy();
    assert.equal(engine.stats.textureBytes, before);
    assert.throws(() => writeTextureLayer(scene, 0, 0, new Uint8Array(36)), /destroyed/);
    assert.deepEqual(fake.misuse ?? [], []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('WebGPU: a volume on a hook does not read as a lobe layout in a process that draws lobes', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const layouts: number[][] = [];
    const device = fake.device() as unknown as { createBindGroupLayout(d: GPUBindGroupLayoutDescriptor): unknown };
    const create = device.createBindGroupLayout.bind(device);
    device.createBindGroupLayout = (d) => {
      const entries = [...d.entries];
      if (entries.some((e) => e.texture?.viewDimension === '3d' && e.binding === 10)) layouts.push(entries.map((e) => e.binding));
      return create(d);
    };
    // A sheen material loads the lobes, whose group bits a volume's shape code shares.
    const both = content({ lut: 0, tiles: 1 });
    const scene = await engine.createScene({
      ...both,
      materials: [...both.materials!, { name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 } }],
      statics: [...both.statics!, { mesh: 0, position: [1, 0, 0] }],
    }, { hooks: [GRADE] });
    engine.frame(scene, engine.createCamera(), 16);
    assert.ok(layouts.length > 0, 'the hook layout was made');
    // The engine's six, the hook's two textures and its sampler: nothing of the lobes.
    for (const bindings of layouts) assert.deepEqual(bindings, [0, 1, 2, 3, 4, 5, 10, 11, 18]);
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('WebGL 2: the same textures are TEXTURE_3D and TEXTURE_2D_ARRAY, bound on the hook units as such', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  try {
    const gl = fake.gl;
    await refusals((c) => engine.createScene(c, { hooks: [GRADE] }));
    const before = engine.stats.textureBytes;
    fake.calls.length = 0;
    const given = content({ lut: 0, tiles: 1 });
    const scene = await engine.createScene({ ...given, meshes: given.meshes!.map((m) => ({ ...m, pick: true })) }, { hooks: [GRADE], keepMergedSources: true });
    assert.deepEqual(fake.named('texStorage3D').filter((c) => c[1] === gl.TEXTURE_3D && c[4] === 3).map((c) => c.slice(1)), [[gl.TEXTURE_3D, 1, gl.RGBA8, 3, 3, 3]]);
    assert.deepEqual(fake.named('texStorage3D').filter((c) => c[1] === gl.TEXTURE_2D_ARRAY && c[4] === 5).map((c) => c.slice(1)), [[gl.TEXTURE_2D_ARRAY, 3, gl.R8, 5, 3, 2]]);
    assert.equal(engine.stats.textureBytes - before >= 144, true);
    const fragment = fake.named('shaderSource').map((c) => c[2] as string).find((s) => s.includes('hookSurfaceApply'))!;
    assert.ok(fragment.includes('uniform highp sampler3D lut;') && fragment.includes('uniform highp sampler2DArray tiles;'));
    fake.calls.length = 0;
    engine.frame(scene, engine.createCamera(), 0);
    const bound = fake.calls.filter((c) => c[0] === 'bindTexture').map((c) => c[1]);
    assert.ok(bound.includes(gl.TEXTURE_3D) && bound.includes(gl.TEXTURE_2D_ARRAY), 'bound to their targets');
    // The outline's mask binds the material's hook textures too.
    (await createOutline(scene)).createSet().add({ staticIndex: 0 });
    fake.calls.length = 0;
    engine.frame(scene, engine.createCamera(), 16);
    const typed: unknown[] = scene.internal.textures.slice(0, 2).map((t) => (t as unknown as { handle: unknown }).handle);
    const targets = fake.calls.filter((c) => c[0] === 'bindTexture' && typed.includes(c[2])).map((c) => c[1]);
    assert.ok(targets.length > 2 && targets.every((t) => t !== gl.TEXTURE_2D), 'the mask binds them to their targets too');
    fake.calls.length = 0;
    writeTextureLayer(scene, 1, 1, new Uint8Array(15));
    assert.deepEqual(fake.named('texSubImage3D').map((c) => [c[2], c[5], c[6], c[7], c[8]]), [[0, 1, 5, 3, 1], [1, 1, 2, 1, 1], [2, 1, 1, 1, 1]]);
    assert.ok(fake.calls.some((c) => c[0] === 'pixelStorei' && c[1] === gl.UNPACK_ALIGNMENT && c[2] === 1));
    scene.destroy();
    assert.equal(engine.stats.textureBytes, before);
  } finally {
    engine.destroy();
  }
});

// The maps outside the material's base group: each lobe's, the separate occlusion map's and the height map's.
const FAR_SLOTS: [string, object][] = [
  ['sheen.colorTexture', { sheen: { color: [1, 1, 1], colorTexture: 0 } }],
  ['sheen.roughnessTexture', { sheen: { color: [1, 1, 1], roughnessTexture: 0 } }],
  ['diffuseRoughness.texture', { diffuseRoughness: { roughness: 0.5, texture: 0 } }],
  ['anisotropy.texture', { anisotropy: { strength: 1, texture: 0 } }],
  ['iridescence.strengthTexture', { iridescence: { strength: 1, strengthTexture: 0 } }],
  ['iridescence.thicknessTexture', { iridescence: { strength: 1, thicknessTexture: 0 } }],
  ['occlusion.texture', { occlusion: { texture: 0 } }],
  ['bump.texture', { bump: { texture: 0, factor: 1 } }],
];

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a typed texture is refused in every lobe slot and in the maps of the material states`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu !== null ? gpu.canvas : new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    // Without the limit the fake device would leave the lobes' maps out, and nothing would sample them.
    if (gpu !== null) Object.assign((gpu.device() as unknown as { limits: object }).limits, { maxSampledTexturesPerShaderStage: 16 });
    const plainHook: HookDesc = { name: 'plain', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
    try {
      for (const [slot, patch] of FAR_SLOTS) {
        const scene = (hooked: boolean) => engine.createScene({
          textures: [LUT], meshes: [flag], materials: [{ name: 'm', ...patch }, ...(hooked ? [{ name: 'h', hook: 'plain' }] : [])],
          statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
        }, hooked ? { hooks: [plainHook] } : {});
        // Without hooks, the slot check of the material set, which names the texture.
        await assert.rejects(scene(false), /texture lut \(data, [a-z0-9-]+\) cannot be used as (color|orm) .*texels\) goes to a hook .*hookTextures/, slot);
        // With hooks in the scene, the typed-texture check, which names the slot too.
        await assert.rejects(scene(true), new RegExp(`material 0 \\(m\\): ${slot.replace('.', '\\.')} is texture 0 \\(lut\\), a 3d texture`), slot);
      }
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}

const LUT_PASS = {
  name: 'lutpass',
  wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return textureSampleLevel(lut, screenSampler, hdr, 0.0).rgb * textureSample(tiles, screenSampler, c.uv, 1).rgb; }',
};
const PASS: ScreenPassDesc = { name: 'a', hook: LUT_PASS, textures: { lut: LUT, tiles: TILES } };
const plainContent = (textures: TextureDesc[] = [LUT, TILES]): SceneContent => ({
  textures, meshes: [flag], materials: [{ name: 'm' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
});

test('screen passes: a pass names typed textures, whose shapes declare them, within the sampled textures the context takes', async () => {
  const context: ScreenChainContext = { engineNames: new Set(SCREEN_ENGINE_NAMES), fogSpace: null, maxTextures: 16, floatTargets: true, maxSize: 4096 };
  const plan = (pass: Partial<ScreenPassDesc>, over: Partial<ScreenChainContext> = {}) => planScreenChain([{ ...PASS, ...pass }], { ...context, ...over }, new Map(), null);
  const [pass] = (await plan({})).passes;
  assert.ok(pass.textures!.every((d, k) => d === [LUT, TILES][k]));
  // The names are the pass's, the shapes the descriptions'.
  assert.deepEqual(pass.def.textures, [{ name: 'lut', dimension: '3d' }, { name: 'tiles', dimension: '2d-array' }]);
  // A name the hook uses and the pass does not give is undeclared, and so is one given in the other shape.
  await assert.rejects(plan({ textures: { lut: LUT } }), /tiles/);
  await assert.rejects(plan({ textures: { lut: TILES, tiles: TILES } }), /lutpass/);
  await assert.rejects(plan({ textures: { lut: LUT, tiles: { name: 'flat', usage: 'color' } as TextureDesc } }), /textures.tiles is not a typed texture made by texelTexture/);
  await assert.rejects(plan({ textures: { lut: LUT, tiles: TILES, screenSampler: LUT } }), /texture name screenSampler is a name of the engine's/);
  await assert.rejects(plan({ textures: { lut: LUT, tiles: TILES, 'no good': LUT } }), /texture name no good is not a lower-case letter/);
  await assert.rejects(plan({ textures: Object.fromEntries(['lut', 'tiles', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7'].map((n) => [n, n === 'tiles' ? TILES : LUT])) }), /samples at most 8 textures, not 9/);
  // The scene colour and the two typed textures: three sampled textures.
  await assert.rejects(plan({}, { maxTextures: 2 }), /screen pass a: it binds 3 textures and this context takes 2/);
  // One hook, fused into the output pass, names none: its use of one is refused.
  assert.throws(() => checkScreenHookDesc(LUT_PASS, new Set(SCREEN_ENGINE_NAMES)), /lut/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a screen pass samples the scene's typed textures, and everything goes with the scene`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const canvas = gpu !== null ? gpu.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    try {
      const modules: string[] = [];
      if (gpu !== null) {
        const device = gpu.device() as unknown as { createShaderModule(d: { code: string }): unknown };
        const make = device.createShaderModule.bind(device);
        device.createShaderModule = (d) => { modules.push(d.code); return make(d); };
      }
      const warm = await engine.createScene(plainContent(), { screen: [PASS] });
      engine.frame(warm, engine.createCamera(), 0);
      warm.destroy();
      const before = engine.stats.textureBytes;
      gl && (gl.calls.length = 0);
      const scene = await engine.createScene(plainContent(), { screen: [PASS] });
      engine.frame(scene, engine.createCamera(), 16);
      if (gpu !== null) {
        const code = modules.find((c) => c.includes('screen pass a'))!;
        assert.ok(code.includes('@group(0) @binding(6) var lut: texture_3d<f32>;') && code.includes('@group(0) @binding(7) var tiles: texture_2d_array<f32>;')
          && code.includes('@group(0) @binding(8) var screenSampler: sampler;'));
        assert.equal(engine.stats.gpuErrors, 0);
        assert.deepEqual(gpu.misuse, []);
      } else {
        const sources = gl!.named('shaderSource').map((c) => c[2] as string);
        const bound = gl!.calls.filter((c) => c[0] === 'bindTexture' && c[2] !== null).map((c) => c[1]);
        assert.ok(bound.includes(gl!.gl.TEXTURE_3D) && bound.includes(gl!.gl.TEXTURE_2D_ARRAY));
        // The programs were linked for the first scene and are reused or made again; either way they declare both.
        assert.ok(sources.length === 0 || sources.some((s) => s.includes('uniform highp sampler3D lut;') && s.includes('uniform highp sampler2DArray tiles;')));
      }
      // The scene's texture and the pass's are one (a layer written by its index is what the pass samples): 108 bytes of
      // the volume and 36 of the array, once.
      const taken = engine.stats.textureBytes - before;
      writeTextureLayer(scene, 0, 0, new Uint8Array(36));
      scene.destroy();
      assert.equal(engine.stats.textureBytes, before);
      // Textures that only the passes name are made for them.
      const alone = await engine.createScene(plainContent([]), { screen: [PASS] });
      engine.frame(alone, engine.createCamera(), 32);
      assert.equal(engine.stats.textureBytes - before, taken);
      alone.destroy();
      assert.equal(engine.stats.textureBytes, before);
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}

test('the shape bits of hook textures meet no other group feature', () => {
  // Every id packTextureDims can give lies in these bits.
  const shapes = (127 << GROUP_HOOK_DIMS_SHIFT) >>> 0;
  const lobes = GROUP_LOBES | (lobeMaps(~0) << 17);
  assert.equal(shapes & (lobes | GROUP_AO), 0);
  assert.equal(shapes & (GROUP_SPECULAR | GROUP_GLASS | GROUP_HOOK | GROUP_CLEARCOAT | (15 << GROUP_HOOK_TEXTURES_SHIFT) | (255 << GROUP_ABSENT_SHIFT)), 0);
  assert.ok(shapes > 0 && shapes < 2 ** 31);
});
