// Scene edits that add ASTC and ETC2/EAC textures, on both backends (fakes): the report and the ledger count every
// level at the bytes this file computes from the specification (whole blocks of the footprint, partial edge blocks
// counted whole), releasing them gives every byte back to the scene's and the engine's counters and frees every object,
// and an edit with a block-compressed texture that cannot load fails with nothing created and nothing counted.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const content = (): SceneContent => ({
  meshes: [panel], materials: [{ name: 'unlit', unlit: true, baseColorTexture: 0 }], statics: [{ mesh: 0 }],
  textures: [{ name: 'base', usage: 'baseColor', image: { width: 2, height: 2, data: new Uint8Array(16).fill(90) } }],
});

const BLOCK: Record<string, [number, number, number]> = {
  'astc-6x6-unorm-srgb': [6, 6, 16], 'astc-10x8-unorm': [10, 8, 16], 'astc-12x12-unorm': [12, 12, 16], 'etc2-rgb8unorm-srgb': [4, 4, 8],
  'eac-rg11unorm': [4, 4, 16], 'astc-4x4-unorm': [4, 4, 16],
};
/** The full chain's level bytes, by the specification: floor halving, whole blocks. */
function levelBytes(format: string, w: number, h: number): number[] {
  const [bw, bh, b] = BLOCK[format], out: number[] = [];
  for (let k = 0; k <= Math.floor(Math.log2(Math.max(w, h))); k++) {
    const lw = Math.max(1, Math.floor(w / 2 ** k)), lh = Math.max(1, Math.floor(h / 2 ** k));
    out.push(Math.ceil(lw / bw) * Math.ceil(lh / bh) * b);
  }
  return out;
}
const tex = (name: string, usage: TextureDesc['usage'], format: string, w: number, h: number): TextureDesc =>
  ({ name, usage, compressed: { format, width: w, height: h, levels: levelBytes(format, w, h).map((n) => new Uint8Array(n)) } } as TextureDesc);

/** Non-square, non-power-of-two, levels whose sides stop being whole blocks after level 0. */
const ADDED: TextureDesc[] = [
  tex('a6', 'baseColor', 'astc-6x6-unorm-srgb', 30, 18),
  tex('a10', 'orm', 'astc-10x8-unorm', 20, 24),
  tex('e8', 'emissive', 'etc2-rgb8unorm-srgb', 12, 20),
  tex('eac', 'normal', 'eac-rg11unorm', 8, 4),
  tex('a12n', 'normal', 'astc-12x12-unorm', 36, 12),
];
const EXPECTED = ADDED.reduce((n, t) => n + t.compressed!.levels.reduce((m, l) => m + l.length, 0), 0);

async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void, t: { now: number }) {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  done.catch(() => {});
  const camera = engine.createCamera();
  for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
    await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, t.now += 16);
  }
  return { edit, done };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: added ASTC and ETC2/EAC textures count every level, give every byte back when released, and a bad one leaves nothing`, async () => {
    let engine: Engine, restore = () => {}, liveObjects: () => number;
    if (backend === 'webgpu') {
      const fake = installFakeWebGpu({ features: ['texture-compression-astc', 'texture-compression-etc2'] });
      restore = () => fake.restore();
      engine = await createEngine(fake.canvas, { tier: 'high' });
      liveObjects = () => (fake.created.texture ?? 0) - (fake.destroyed.texture ?? 0);
    } else {
      const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc'] });
      engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
      liveObjects = () => [...fake.live].filter((o) => o.kind === 'Texture').length;
    }
    try {
      const scene = await engine.createScene(content(), { editable: true });
      const mem = (scene.internal as unknown as SceneCore).mem, t = { now: 0 };
      engine.frame(scene, engine.createCamera(), 0);
      const [sceneBefore, objectsBefore] = [mem.textureBytes, liveObjects()];
      // Added.
      let first = -1;
      const added = await publish(engine, scene, (e) => { first = e.addTextures(ADDED); }, t);
      const report = await added.done;
      assert.equal(report.uploadBytes, EXPECTED, 'report');
      assert.equal(mem.textureBytes - sceneBefore, EXPECTED, 'scene ledger');
      assert.equal(liveObjects() - objectsBefore, ADDED.length);
      // Released: every byte and object back.
      const freed = await publish(engine, scene, (e) => e.release({ textures: ADDED.map((_, k) => first + k) }), t);
      await freed.done;
      assert.equal(mem.textureBytes, sceneBefore, 'scene ledger after release');
      assert.equal(liveObjects(), objectsBefore, 'objects after release');
      // A block format that does not serve its usage, and one whose level is short: the edit fails, nothing made or counted.
      for (const bad of [tex('wrong', 'baseColor', 'astc-4x4-unorm', 8, 8), { ...tex('short', 'baseColor', 'astc-6x6-unorm-srgb', 12, 12), compressed: { ...tex('s', 'baseColor', 'astc-6x6-unorm-srgb', 12, 12).compressed!, levels: [new Uint8Array(64), new Uint8Array(8)] } } as TextureDesc]) {
        const failed = await publish(engine, scene, (e) => { e.addTextures([tex('fine', 'baseColor', 'astc-6x6-unorm-srgb', 12, 12), bad]); }, t);
        await assert.rejects(failed.done, /texture (wrong|short)/);
        assert.equal(failed.edit.state, 'failed');
        assert.equal(mem.textureBytes, sceneBefore, `${bad.name}: scene ledger`);
        assert.equal(liveObjects(), objectsBefore, `${bad.name}: objects`);
      }
      scene.destroy();
      engine.destroy();
    } finally {
      restore();
    }
  });
}
