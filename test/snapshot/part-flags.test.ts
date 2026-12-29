// A model packed with PackInput.statics, whose first node has flags of its own, added with scene.add: a prefab copy and
// a saved scene keep the shadow, visibility and light-mask flags of every part, as packed and after live writes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { INSTANCE_FLOATS, I_LIGHT_MASK } from '../../src/render/instance-layout.ts';
import { createPrefab } from '../../src/scene/prefabs.ts';
import { restoreScene, saveScene } from '../../src/snapshot/index.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { box } from '../pack/shared-fixture.ts';
import { rig } from './world.ts';

function level(): Uint8Array {
  const g = new GltfBuilder();
  const wall = g.mesh({ name: 'wall', primitives: [box(g, [0, 0, 0], [1, 2, 1])] });
  g.scene([0, 1].map((k) => g.node({ name: `wall${k}`, mesh: wall, translation: [k * 3, 0, 0] })));
  return g.glb();
}

/** The flags of each node's part, by node index. */
function flags(scene: any, model: any): [number, number, number, number][] {
  const d = scene.internal.dynamic;
  return model._modelParts.filter((p: any) => p._source !== undefined)
    .map((p: any) => [p._source.node, d.recordsU32[d.firstItem[p.slot] * INSTANCE_FLOATS + I_LIGHT_MASK] >>> 0, d.castShadow[p.slot], d.visibility?.[p.slot] ?? 1]);
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a prefab copy and a restored scene keep the flags of each part, and an old snapshot restores`, async () => {
    const statics = (n: { index: number }) => (n.index === 0 ? { lightMask: 2, castShadows: false, visibility: 4 } : undefined);
    const pack = await openPack(buildPack([{ file: 'level.glb', bytes: level(), statics }], { codecs: nodeCodecs }).bytes);
    const content = () => ({ models: { level: { pack, name: 'level', events: [], warnings: [] } } });
    const options = { maxInstances: 64, groups: true };
    const { engine, close } = await rig(backend);
    try {
      const scene: any = await engine.createScene(content(), options);
      const model: any = scene.add('level');
      const group = scene.createGroup({ name: 'g' });
      group.add(model, { name: 'level' });
      const restored = async (snapshot: unknown) => {
        const out = await restoreScene(engine, snapshot as never, { resolve: () => ({ content: content(), options }) });
        return flags(out.scene, [...out.instances.values()][0]);
      };
      const packed = flags(scene, model);
      assert.deepEqual(packed, [[0, 2, 0, 4], [1, 0xffffffff, 1, 1]]);
      const copy: any = createPrefab(group).spawn({ position: [0, 0, 20] });
      assert.deepEqual(flags(scene, copy.find('level').object), packed);
      copy.remove();
      assert.deepEqual(await restored(saveScene(scene)), packed);

      model.lightMask = 8;
      model.castShadows = true;
      model.visibility = 3;
      const written = [[0, 8, 1, 3], [1, 8, 1, 3]];
      assert.deepEqual(flags(scene, model), written);
      const again: any = createPrefab(group).spawn();
      assert.deepEqual(flags(scene, again.find('level').object), written);
      again.remove();
      const saved = JSON.parse(JSON.stringify(saveScene(scene)));
      assert.deepEqual(await restored(saved), written);

      // As a snapshot made before `parts` was: the model's own flags on every part that the pack gives none.
      for (const node of saved.nodes) delete node.parts;
      const old = await restored(saved);
      assert.equal(old.length, 2);
      assert.deepEqual(old.map((f) => f[0]), [0, 1]);
    } finally {
      close();
    }
  });
}
