// The block-format code (gpu/block-formats.ts, render/texture-blocks.ts and each backend's block upload) is loaded only
// for content that has a block-compressed texture: a scene without textures or with images alone loads none of its
// modules, on either backend, and one with compressed levels loads them, its levels still checked before anything
// is created, with the same message as before. The encoder of pictures compressed at load (TextureOptions.compress) is
// loaded only for a picture that asks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type SceneContent, type TextureDesc } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';

const ENCODER_MODULES = ['render/texture-compress.ts', 'render/texture-compress-webgpu.ts', 'render/gl/texture-compress.ts'];
const BLOCK_MODULES = ['gpu/block-formats.ts', 'render/texture-blocks.ts', 'gpu/block-textures-webgpu.ts', 'gpu/block-textures-gl.ts'];

/**
 * The block modules a fresh process loads to build a scene of `kind` on `backend`: a module hook records every source
 * module the engine loads (the scene's own modules, not the test's).
 */
function blockModulesLoaded(backend: 'webgpu' | 'webgl2', kind: 'none' | 'pixels' | 'compressed' | 'asking'): string[] {
  const root = new URL('../../', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = new Set();
    registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
    const { createEngine } = await import('${root}src/engine.ts');
    const { buildMesh } = await import('${root}src/asset/mesh-builder.ts');
    const mesh = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 1, 1] });
    const textures = ${kind === 'none' ? '[]' : kind !== 'compressed'
      ? `[{ name: 'p', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64) }, compress: ${kind === 'asking'} }]`
      : "[{ name: 'c', usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 4, height: 4, levels: [new Uint8Array(16), new Uint8Array(16), new Uint8Array(16)] } }]"};
    const materials = [{ name: 'm', unlit: true, ...(textures.length > 0 ? { colorTexture: 0 } : {}) }];
    let canvas, restore = () => {};
    if (${JSON.stringify(backend)} === 'webgpu') {
      const { installFakeWebGpu } = await import('${root}test/render/fakes.ts');
      const fake = installFakeWebGpu({ features: ['texture-compression-bc'] });
      canvas = fake.canvas; restore = () => fake.restore();
    } else {
      const { createFakeGl, FakeCanvas } = await import('${root}test/gpu/fake-gl.ts');
      const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
      canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
    }
    const engine = await createEngine(canvas, { backend: ${JSON.stringify(backend)}, tier: 'low', fixedDt: 1 / 60, onError: () => {} });
    const scene = await engine.createScene({ meshes: [mesh], textures, materials, statics: [{ mesh: 0 }] });
    engine.frame(scene, engine.createCamera(), 16);
    engine.destroy();
    restore();
    console.log(JSON.stringify([...loaded].filter((u) => u.startsWith('${root}src/')).map((u) => u.slice('${root}src/'.length))));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const loaded = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as string[];
  assert.ok(loaded.includes('render/texture-decode.ts') || kind === 'none', `${backend} ${kind}: the scene runtime loaded`);
  return [...BLOCK_MODULES, ...ENCODER_MODULES].filter((m) => loaded.includes(m));
}

test('a scene without textures or with images alone loads no block-format module; one with compressed levels loads its backend\'s', () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    assert.deepEqual(blockModulesLoaded(backend, 'none'), [], `${backend}: no textures`);
    assert.deepEqual(blockModulesLoaded(backend, 'pixels'), [], `${backend}: images alone`);
  }
  for (const backend of ['webgpu', 'webgl2'] as const) assert.deepEqual(blockModulesLoaded(backend, 'compressed'), BLOCK_MODULES, `${backend}: compressed levels`);
});

test('a picture to compress loads the block-format modules and its own backend\'s encoder', () => {
  assert.deepEqual(blockModulesLoaded('webgpu', 'asking'), [...BLOCK_MODULES, 'render/texture-compress.ts', 'render/texture-compress-webgpu.ts']);
  assert.deepEqual(blockModulesLoaded('webgl2', 'asking'), [...BLOCK_MODULES, 'render/texture-compress.ts', 'render/gl/texture-compress.ts']);
});

const mesh = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 1, 1] });
/** A BC7 sRGB 8 × 8 texture whose level 1 is cut short: 8 bytes where its 4 × 4 takes 16. */
const short: TextureDesc = {
  name: 'bark', usage: 'color',
  compressed: { format: 'bc7-rgba-unorm-srgb', width: 8, height: 8, levels: [new Uint8Array(64), new Uint8Array(8)] },
};
const content: SceneContent = { meshes: [mesh], textures: [short], materials: [{ name: 'm', unlit: true, colorTexture: 0 }], statics: [{ mesh: 0 }] };
const MESSAGE = 'texture bark: mip level 1 (4 × 4) holds 8 bytes; bc7-rgba-unorm-srgb needs 16';

test('compressed levels given by the application are checked with the block-format code: createScene fails with the same text', async () => {
  const gpu = installFakeWebGpu({ features: ['texture-compression-bc'] });
  try {
    const engine = await createEngine(gpu.canvas, { tier: 'low' });
    const before = gpu.created.texture ?? 0;
    await assert.rejects(engine.createScene(content), (e: unknown) => e instanceof EngineError && e.message === MESSAGE);
    assert.equal(gpu.created.texture ?? 0, before, 'nothing created');
    engine.destroy();
  } finally {
    gpu.restore();
  }
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  await assert.rejects(engine.createScene(content), (e: unknown) => e instanceof EngineError && e.message === MESSAGE);
  assert.equal(gl.named('compressedTexSubImage2D').length, 0);
  engine.destroy();
});
