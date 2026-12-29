// Depth passes (shadows, temporal movers, the outline's mask) bind a material's plain group, the colour passes its full
// one. For every map a material can name, as a static and as a moving instance, built with the scene or added by an
// edit, every draw of a frame binds groups of its pipeline's layouts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type MaterialDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createOutline } from '../../src/scene/editing.ts';
import type { EXTRA_SLOTS } from '../../src/scene/material-slots.ts';
import { watchDrawLayouts } from './draw-layouts.ts';
import { installFakeWebGpu } from './fakes.ts';

type Slot = (typeof EXTRA_SLOTS)[number] extends infer S ? S extends readonly [infer R extends string, infer F extends string] ? `${R}.${F}` : never : never;

// Textures: 0 colour, 1 linear, 2 normal, 3 specular. A new slot does not compile until it has a material here.
const SLOTS: Record<Slot, MaterialDesc> = {
  'specular.strengthTexture': { specular: { strengthTexture: 3 } }, 'specular.colorTexture': { specular: { colorTexture: 3 } },
  'glass.transmissionTexture': { glass: { transmission: 1, transmissionTexture: 4 } },
  'glass.thicknessTexture': { glass: { transmission: 1, thickness: 1, thicknessTexture: 5 } },
  'clearcoat.strengthTexture': { clearcoat: { strength: 1, strengthTexture: 1 } },
  'clearcoat.roughnessTexture': { clearcoat: { strength: 1, roughnessTexture: 1 } },
  'clearcoat.normalTexture': { clearcoat: { strength: 1, normalTexture: 2 } },
  'sheen.colorTexture': { sheen: { color: [1, 1, 1], colorTexture: 0 } },
  'sheen.roughnessTexture': { sheen: { color: [1, 1, 1], roughnessTexture: 1 } },
  'diffuseRoughness.texture': { diffuseRoughness: { roughness: 1, texture: 1 } },
  'anisotropy.texture': { anisotropy: { strength: 1, texture: 1 } },
  'iridescence.strengthTexture': { iridescence: { strength: 1, strengthTexture: 1 } },
  'iridescence.thicknessTexture': { iridescence: { strength: 1, thicknessTexture: 1 } },
  'occlusion.texture': { occlusion: { texture: 1 } },
  'bump.texture': { bump: { texture: 1, factor: 0.01 } },
};
const CASES: Record<string, MaterialDesc> = {
  'no map': {},
  'the base maps': { colorTexture: 0, ormTexture: 1, normalTexture: 2, emissiveTexture: 0 },
  ...SLOTS,
  'an occlusion map with a cutout': { occlusion: { texture: 1 }, alphaMode: 'mask', colorTexture: 0 },
  'alpha to coverage': { alphaMode: 'mask', colorTexture: 0, alphaToCoverage: true },
};

const triangle = (name: string) => buildMesh({ name, positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1], indices: [0, 1, 2], uvs: [0, 1, 1, 1, 1, 0] });
const picture = (name: string, usage: 'color' | 'orm' | 'normal' | 'specular' | 'transmission' | 'thickness') =>
  ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } });
const textures = () => [picture('colour', 'color'), picture('linear', 'orm'), picture('normal', 'normal'), picture('specular', 'specular'),
  picture('transmission', 'transmission'), picture('thickness', 'thickness')];
const sun = () => ({ kind: 'directional' as const, direction: [0.2, -1, 0.1] as [number, number, number], intensity: 2, castShadows: true });

async function start() {
  const fake = installFakeWebGpu();
  // The fake has no texture limit of its own, and without one the lobes would be left out.
  (await navigator.gpu.requestAdapter() as unknown as { limits: Record<string, number> }).limits.maxSampledTexturesPerShaderStage = 16;
  const refused = watchDrawLayouts();
  const engine: Engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 3, 6, 0, 0, 0);
  let now = 0, x = 0;
  /** A static, and a moving outlined instance, over some frames: the movers need the frame before. */
  const show = async (scene: Scene, material: number, mesh: number): Promise<void> => {
    const mover = scene.add(mesh, { position: [0, 0, 0], materials: [material] });
    const outline = await createOutline(scene), set = outline.createSet();
    set.add(mover);
    for (let k = 0; k < 4; k++) {
      mover.position.set(x += 0.1, 0, 0);
      engine.frame(scene, camera, now += 16);
    }
    mover.remove();
    outline.clear();
  };
  return { engine, camera, refused, show, frame: (scene: Scene) => engine.frame(scene, camera, now += 16), close: () => { engine.destroy(); fake.restore(); } };
}

test('every map a material can name: built with the scene, each draw binds its pipeline\'s layouts', async () => {
  for (const [name, material] of Object.entries(CASES)) {
    const r = await start();
    try {
      const scene = await r.engine.createScene({
        meshes: [triangle('a'), triangle('b')], statics: [{ mesh: 0 }], textures: textures(), materials: [material], lights: [sun()],
      });
      await r.show(scene, 0, 1);
      assert.deepEqual([...r.refused], [], name);
    } finally {
      r.close();
    }
  }
});

// Scenes built with one record of the states family, and with every record that has parameters of its own: what an edit
// adds beside them takes the slots and parameter regions they left.
const SEEDS: Record<string, readonly MaterialDesc[]> = {
  'the states family': [SLOTS['occlusion.texture']],
  'every record with parameters': [SLOTS['occlusion.texture'], SLOTS['specular.colorTexture'], SLOTS['clearcoat.normalTexture'],
    SLOTS['sheen.colorTexture'], SLOTS['anisotropy.texture'], SLOTS['iridescence.thicknessTexture'], SLOTS['diffuseRoughness.texture']],
};

test('every map a material can name: added by an edit, each draw binds its pipeline\'s layouts', async () => {
  const added: Record<string, number> = {};
  for (const [seed, built] of Object.entries(SEEDS)) for (const [name, material] of Object.entries(CASES)) {
    const where = `${name}, beside ${seed}`;
    const r = await start();
    try {
      const scene = await r.engine.createScene({
        meshes: [triangle('a'), triangle('b')], statics: [{ mesh: 0 }], textures: textures(),
        materials: [{ name: 'plain' }, ...built.map((m, i) => ({ name: `seed${i}`, ...m }))], lights: [sun()],
      }, { editable: true });
      const edit = scene.edit();
      const index = edit.addMaterials([{ name, ...material }]);
      const mesh = triangle('added');
      const at = edit.addMeshes([{ ...mesh, submeshes: mesh.submeshes.map((s) => ({ ...s, material: index })) }]);
      edit.addStatics([{ mesh: at, position: [2, 0, 0] }]);
      const commit = async (pending: Promise<unknown>): Promise<unknown> => {
        let failed: unknown, done = false;
        pending.then(() => { done = true; }, (e: unknown) => { done = true; failed = e; });
        for (let k = 0; k < 500 && !done; k++) {
          await new Promise((ok) => setTimeout(ok, 0));
          r.frame(scene);
        }
        assert.ok(done, `${where}: settled`);
        return failed;
      };
      const failed = await commit(edit.commit());
      // What a scene was not built for, an edit refuses by name.
      if (failed !== undefined) { assert.match((failed as Error).message, /^(scene edit: )?material/, where); continue; }
      added[seed] = (added[seed] ?? 0) + 1;
      await r.show(scene, index, at);
      assert.deepEqual([...r.refused], [], where);
      // A replaced texture makes every group that binds it again.
      const change = scene.edit();
      change.replaceTexture(1, picture('other linear', 'orm'));
      assert.equal(await commit(change.commit()), undefined, where);
      await r.show(scene, index, at);
      assert.deepEqual([...r.refused], [], `${where}, after its texture was replaced`);
    } finally {
      r.close();
    }
  }
  // All but glass, which no edit adds.
  const all = Object.values(CASES).filter((m) => m.glass === undefined).length;
  assert.deepEqual(added, { 'the states family': all, 'every record with parameters': all });
});
