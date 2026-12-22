// Models packed with sharedGeometry: a snapshot holds the model once, and scene.add makes its copies again.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { Scene } from '../../src/index.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { copiesGlb } from '../pack/shared-fixture.ts';
import { rig } from './world.ts';

type Model = Instance & { readonly _modelParts: readonly Instance[] };

// With the instanced node alone every part is a copy, and the model object is a hidden anchor.
const glbs = {
  'a model with a mesh of its own': copiesGlb(),
  'a model of copies only': copiesGlb(125, (g) => { g.json.scenes[0].nodes = [g.json.scenes[0].nodes[0]]; }),
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [what, bytes] of Object.entries(glbs)) {
    test(`${what} packed with sharedGeometry restores with its copies and shadows (${backend})`, async () => {
      const pack = await openPack(buildPack([{ file: 'copies.glb', bytes, sharedGeometry: true }], { codecs: nodeCodecs }).bytes);
      const content = () => ({ models: { bolts: { pack, name: 'copies', events: [], warnings: [] } } });
      const { engine, close } = await rig(backend);
      try {
        const scene = await engine.createScene(content(), { maxInstances: 512 });
        const model = scene.add('bolts', { position: [1, 2, 3], tint: [0.5, 1, 1, 1] }) as unknown as Model;
        const saved = saveScene(scene);
        assert.equal(saved.nodes.length, 1);
        assert.equal(saved.nodes[0].castShadows, true);
        assert.equal(saved.nodes[0].visible, true);
        const restored = await restoreScene(engine, saved, { resolve: () => ({ content: content(), options: { maxInstances: 512 } }) });
        assert.equal(snapshotToJson(saveScene(restored.scene)), snapshotToJson(saved));
        const copy = [...restored.instances.values()][0] as Model;
        assert.equal(copy._modelParts.length, model._modelParts.length);
        const shadows = (s: Pick<Scene, 'internal'>, m: Model): number[] => m._modelParts.map((p) => s.internal.dynamic.castShadow[p.slot]);
        assert.deepEqual(shadows(restored.scene, copy), shadows(scene, model));
      } finally {
        close();
      }
    });
  }
}
