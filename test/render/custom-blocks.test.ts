// The custom variant room (forward-variants.ts CUSTOM_VARIANT_FIRST; ARCHITECTURE §20, owner decision 10): every pair
// of a hook (or rung-2 definition) and a feature word takes a block of 12 custom variants for the engine's life. A
// two-level game with three vertex hooks, each on a plain and a textured material, with a vertex-coloured mesh, takes
// 12 blocks in its fogged level and 12 more in its level without fog: the 21 blocks the range had until 2026-12-08
// refused the second level (`more than 21 combinations of hook and material features`); it loads now, and its spawns
// draw with blocks past the old 21.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { BASE_VARIANTS, CUSTOM_VARIANT_FIRST } from '../../src/render/forward-variants.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { installFakeWebGpu } from './fakes.ts';

const plain = buildMesh({ name: 'plain', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
const coloured = buildMesh({ name: 'coloured', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1], indices: [0, 1, 2] });
const hook = (name: string): HookDesc => ({
  name, maxDisplacement: 0, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }',
});
const hooks = ['sway', 'water', 'flag'].map(hook);
const content = {
  meshes: [plain, coloured],
  textures: [{ name: 'white', usage: 'baseColor', image: { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) } }],
  materials: hooks.flatMap((h) => [{ name: `${h.name}-plain`, hook: h.name }, { name: `${h.name}-textured`, hook: h.name, baseColorTexture: 0 }]),
  statics: [{ mesh: 0 }], lights: [],
} as unknown as SceneContent;

test('a two-level game with three hooks on plain and textured materials, fog on then off, loads both levels', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'medium' });
  try {
    const camera = engine.createCamera();
    const levels: SceneOptions[] = [{ hooks, fog: { density: 0.05, color: [0.5, 0.5, 0.5] } }, { hooks }];
    let blocks: number[] = [];
    for (const options of levels) {
      const scene = await engine.createScene(content, options);
      const set = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemVariant: Uint16Array } }).dynamic;
      blocks = [];
      for (let mesh = 0; mesh < 2; mesh++) {
        for (let material = 0; material < 6; material++) {
          const h = scene.spawn(mesh, { materials: [material] });
          const variant = set.itemVariant[set.firstItem[h & 0xffff]];
          assert.ok(variant >= CUSTOM_VARIANT_FIRST, `mesh ${mesh}, material ${material}: variant ${variant}`);
          blocks.push(((variant - CUSTOM_VARIANT_FIRST) / BASE_VARIANTS) | 0);
        }
      }
      engine.frame(scene, camera, 16);
      scene.destroy();
    }
    // The second level's twelve (hook, word) pairs take blocks 12–23: three past the 21 there used to be.
    assert.deepEqual([Math.min(...blocks), Math.max(...blocks), new Set(blocks).size], [12, 23, 12]);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
