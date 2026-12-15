// ASTC and ETC2/EAC textures through createScene on both backends (fakes): engine.caps reports the families the device
// samples, a scene's ASTC and ETC2 levels upload as given in their own formats, and the material slot checks read what
// the upload recorded for each texture's use, so one linear ASTC format fills a normal slot for a normal map and an ORM
// slot for data, and neither the other's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import type { BlockFormat, CompressedLevels } from '../../src/gpu/texture-levels.ts';
import { createEngine, lookAt, type Engine, type MaterialDesc, type MeshDesc, type SceneContent, type TextureDesc } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** Levels of `format` at w × h, the full chain. */
function blocks(format: BlockFormat, width: number, height: number): CompressedLevels {
  const count = 32 - Math.clz32(Math.max(width, height));
  return { format, width, height, levels: Array.from({ length: count }, (_, i) => new Uint8Array(blockLevelBytes(format, Math.max(1, width >> i), Math.max(1, height >> i)))) };
}

const quad: MeshDesc = {
  name: 'quad', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
  indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
  aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};

/** ASTC colour, one linear ASTC format as the normal map and as ORM data, ETC2 RGB8 emissive. */
const TEXTURES: TextureDesc[] = [
  { name: 'base', usage: 'baseColor', compressed: blocks('astc-6x6-unorm-srgb', 24, 24) },
  { name: 'normal', usage: 'normal', compressed: blocks('astc-8x8-unorm', 16, 16) },
  { name: 'orm', usage: 'orm', compressed: blocks('astc-8x8-unorm', 16, 16) },
  { name: 'glow', usage: 'emissive', compressed: blocks('etc2-rgb8unorm-srgb', 8, 8) },
];
const content = (materials: MaterialDesc[], textures = TEXTURES): SceneContent =>
  ({ meshes: [quad], textures, materials, statics: [{ mesh: 0 }], lights: [] });
const FULL: MaterialDesc[] = [{ name: 'm', baseColorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3, emissiveFactor: [1, 1, 1] }];

/** The slot checks: the ASTC data texture is no normal map, the ASTC normal map no data, neither a colour. */
async function slotChecks(engine: Engine): Promise<void> {
  const refused = async (material: MaterialDesc, pattern: RegExp): Promise<void> => {
    await assert.rejects(engine.createScene(content([material])), (e: unknown) => e instanceof EngineError && pattern.test(e.message), pattern.source);
  };
  await refused({ name: 'm', normalTexture: 2 }, /texture orm \(orm, astc-8x8-unorm\) cannot be used as normal/);
  await refused({ name: 'm', ormTexture: 1 }, /texture normal \(normal, astc-8x8-unorm\) cannot be used as orm/);
  await refused({ name: 'm', baseColorTexture: 1 }, /texture normal \(normal, astc-8x8-unorm\) cannot be used as baseColor/);
  // A format that serves no use of its texture is refused at load, naming what would serve it.
  await assert.rejects(engine.createScene(content(FULL, [...TEXTURES.slice(0, 3), { name: 'glow', usage: 'emissive', compressed: blocks('eac-rg11unorm', 8, 8) }])),
    (e: unknown) => e instanceof EngineError && /texture glow: emissive \(srgb\) needs .*etc2-rgba8unorm-srgb blocks, got eac-rg11unorm/.test(e.message));
}

test('webgl2: engine.caps reports ASTC and ETC2 when the context offers their extensions', async () => {
  for (const [extensions, want] of [[[], [false, false]], [['WEBGL_compressed_texture_astc'], [true, false]], [['WEBGL_compressed_texture_etc'], [false, true]]] as const) {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...extensions] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
    assert.deepEqual([engine.caps.astc, engine.caps.etc2], want, extensions.join());
    engine.destroy();
  }
});

test('webgl2: a scene\'s ASTC and ETC2 levels upload in their formats; each slot takes the texture uploaded for its use', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  fake.calls.length = 0;
  const scene = await engine.createScene(content(FULL));
  const astc = fake.gl.getExtension('WEBGL_compressed_texture_astc') as unknown as Record<string, number>;
  const etc = fake.gl.getExtension('WEBGL_compressed_texture_etc') as unknown as Record<string, number>;
  assert.deepEqual(fake.named('texStorage2D').filter((c) => c[3] !== fake.gl.RGBA16F).map((c) => [c[3], c[4], c[5]]).slice(0, 4), [
    [astc.COMPRESSED_SRGB8_ALPHA8_ASTC_6x6_KHR, 24, 24], [astc.COMPRESSED_RGBA_ASTC_8x8_KHR, 16, 16], [astc.COMPRESSED_RGBA_ASTC_8x8_KHR, 16, 16],
    [etc.COMPRESSED_SRGB8_ETC2, 8, 8],
  ]);
  const uploads = fake.named('compressedTexSubImage2D');
  assert.equal(uploads.length, 5 + 5 + 5 + 4);
  assert.deepEqual(fake.named('generateMipmap'), [], 'the levels are the mips');
  // The ledger counts their block bytes.
  const bytes = TEXTURES.reduce((n, t) => n + t.compressed!.levels.reduce((m, l) => m + l.length, 0), 0);
  assert.equal(uploads.reduce((n, c) => n + (c[8] as Uint8Array).length, 0), bytes);
  engine.frame(scene, engine.createCamera(), 0);
  await slotChecks(engine);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('webgl2 without ASTC: the scene fails naming the texture and the extension it needs', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'WEBGL_compressed_texture_etc'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  await assert.rejects(engine.createScene(content(FULL)), (e: unknown) => e instanceof EngineError
    && /^texture base: astc-6x6-unorm-srgb needs WEBGL_compressed_texture_astc, which this device does not offer/.test(e.message));
  engine.destroy();
});

test('webgpu: a scene\'s ASTC and ETC2 textures are made in their formats; each slot takes the texture uploaded for its use', async () => {
  const fake = installFakeWebGpu({ features: ['texture-compression-astc', 'texture-compression-etc2'] });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    assert.deepEqual([engine.caps.bc, engine.caps.astc, engine.caps.etc2], [false, true, true]);
    const scene = await engine.createScene(content(FULL));
    assert.deepEqual(scene.internal.textures.map((t) => t.format), ['astc-6x6-unorm-srgb', 'astc-8x8-unorm', 'astc-8x8-unorm', 'etc2-rgb8unorm-srgb']);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 3, 0, 0, 0);
    engine.frame(scene, camera, 16.7);
    assert.deepEqual(fake.misuse, []);
    await slotChecks(engine);
    engine.destroy();
  } finally {
    fake.restore();
  }
  // Without the feature: refused at load, naming it.
  const plain = installFakeWebGpu({ features: ['texture-compression-astc'] });
  try {
    const engine = await createEngine(plain.canvas, { tier: 'low' });
    await assert.rejects(engine.createScene(content(FULL)), (e: unknown) => e instanceof EngineError
      && /^texture glow: etc2-rgb8unorm-srgb needs texture-compression-etc2, which this device does not offer/.test(e.message));
    engine.destroy();
  } finally {
    plain.restore();
  }
});
