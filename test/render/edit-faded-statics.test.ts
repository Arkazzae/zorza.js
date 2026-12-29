// Statics that read the scene's targets (volumeFade and glass materials) placed, replaced and removed by a scene edit
// (edit-statics.ts, gl/edit-gl.ts), on both backends' fakes: they are dynamic instances, as the build's are.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import type { EditStaticDesc } from '../../src/scene-contract/edit-plan.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material = 0) => buildMesh({
  name, positions: [-1, 0, 0, 1, 0, 0, 1, 2, 0, -1, 2, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const PLAIN: MaterialDesc = { name: 'plain' };
const FADED: MaterialDesc = { name: 'stain', alphaMode: 'blend', alpha: 0.5, volumeFade: true };
const GLASS: MaterialDesc = { name: 'pane', glass: { transmission: 1 } };
const VOLUMES = [{ size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [8, 8, 8],
  medium: { scattering: [1, 1, 1], extinction: 0.1 } }];
const content = (materials: MaterialDesc[], built: boolean): SceneContent => ({
  // Mesh 1 is placed only by the build's merged static, so WebGPU uploads it late.
  meshes: [quad('wall'), quad('sign'), quad('card', materials.length - 1)], materials,
  statics: [{ mesh: 0 }, { mesh: 0, position: [4, 0, 0] }, { mesh: 1 }, ...(built ? [{ mesh: 2, group: 7 } as EditStaticDesc] : [])],
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  async function run(materials: MaterialDesc[], built: boolean, body: (scene: Scene, publish: (stage: (e: ReturnType<Scene['edit']>) => void) => Promise<void>) => Promise<void>): Promise<void> {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const errors: string[] = [];
    try {
      const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, onError: (e) => errors.push(e) });
      if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
      const camera = engine.createCamera();
      const scene = await engine.createScene(content(materials, built), { editable: true, volumes: VOLUMES });
      let t = 0;
      const draw = (): void => engine.frame(scene, camera, t += 16);
      draw();
      await body(scene, async (stage) => {
        const edit = scene.edit();
        stage(edit);
        const done = edit.commit();
        done.catch(() => {});
        for (let k = 0; k < 40 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
          await new Promise((r) => setImmediate(r));
          draw();
        }
        await done;
        draw();
      });
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      assert.deepEqual(errors, []);
      engine.destroy();
      if (gpu !== null) assert.deepEqual(gpu.misuse, []);
    } finally { gpu?.restore(); }
  }
  /** Instances in the dynamic set: on WebGL 2 every static is one. */
  const alive = (scene: Scene): number => (scene.internal as { dynamic: { alive: number } }).dynamic.alive;

  for (const material of [FADED, GLASS]) {
    test(`${backend}: an edit places, replaces and removes a static of the ${material.name} material`, async () => {
      await run([PLAIN, material], false, async (scene, publish) => {
        const before = alive(scene);
        await publish((e) => { e.addStatics([{ mesh: 1, materials: [1], position: [0, 0, 1], group: 1 }, { mesh: 2, group: 2 }]); });
        assert.equal(alive(scene), before + 2);
        // Replaced: one goes and one comes in the same edit.
        await publish((e) => { e.removeStatics(1); e.addStatics([{ mesh: 2, position: [0, 0, 2], group: 3 }]); });
        assert.equal(alive(scene), before + 2);
        await publish((e) => { e.removeStatics(2); e.removeStatics(3); });
        assert.equal(alive(scene), before);
      });
    });

    test(`${backend}: an edit removes a static of the ${material.name} material that the scene was built with`, async () => {
      await run([PLAIN, material], true, async (scene, publish) => {
        const before = alive(scene);
        // The content's static of group 7 wears the material (mesh 2's own).
        await publish((e) => e.removeStatics(7));
        assert.equal(alive(scene), before - 1);
      });
    });
  }

  test(`${backend}: a volume-faded static is refused by name where createScene made no volume-faded pipelines`, async () => {
    await run([PLAIN], false, async (scene, publish) => {
      await assert.rejects(publish((e) => {
        const stain = e.addMaterials([FADED]);
        e.addStatics([{ mesh: 0, materials: [stain] }]);
      }), /static 3 has a volumeFade material, and the scene was made without one; give createScene a material with volumeFade: true/);
    });
  });
}

// Without float colour targets a WebGL 2 context fades no surface by the volumes, so createScene draws the material
// unfaded; an edit that places it does the same.
test('webgl2: where nothing fades, an edit places a volume-faded static of a scene that declares the material', async () => {
  const canvas = new FakeCanvas(createFakeGl().gl, 64, 48).canvas, errors: string[] = [];
  const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60, onError: (e) => errors.push(e) });
  const camera = engine.createCamera();
  const scene = await engine.createScene(content([PLAIN, FADED], false), { editable: true, volumes: VOLUMES });
  let t = 0;
  engine.frame(scene, camera, t += 16);
  const dynamic = (): number => (scene.internal as { dynamic: { alive: number } }).dynamic.alive;
  const before = dynamic();
  for (const materials of [[1], [undefined]]) {
    const edit = scene.edit();
    const added = materials[0] === undefined ? edit.addMaterials([{ ...FADED, name: 'second stain' }]) as unknown as number : materials[0];
    edit.addStatics([{ mesh: 1, materials: [added], position: [0, 0, 1], group: 1 }]);
    const done = edit.commit();
    done.catch(() => {});
    for (let k = 0; k < 40 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
      await new Promise((r) => setImmediate(r));
      engine.frame(scene, camera, t += 16);
    }
    await done;
  }
  assert.equal(dynamic(), before + 2);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
});
