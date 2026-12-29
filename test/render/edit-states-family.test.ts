// A scene that uses the occlusion map, the height map or alpha to coverage loads the module of those states for the
// whole page. An edit and a streamed level that add an ordinary material and a static of it must still commit, in that
// scene and in every other one, on both backends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 1, 1, 1, 1, 0] });
const picture = (name: string, usage: 'color' | 'orm' = 'color') => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } });

const FAMILY: Record<string, Partial<MaterialDesc>> = {
  'an occlusion map': { occlusion: { texture: 1 } },
  'a height map': { bump: { texture: 1, factor: 0.01 } },
  'alpha to coverage': { alphaMode: 'mask', alphaCutoff: 0.5, alphaToCoverage: true },
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: edits and streamed levels add plain materials after a scene used the states family`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 32, maxCombinedTextureImageUnits: 64 }) : null;
    const engine: Engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    const camera = engine.createCamera();
    let now = 0;
    const finish = async (scene: Scene, work: Promise<unknown>): Promise<void> => {
      let done = false, failed: unknown;
      work.then(() => { done = true; }, (e: unknown) => { done = true; failed = e; });
      for (let k = 0; k < 500 && !done; k++) {
        await new Promise((r) => setTimeout(r, 0));
        engine.frame(scene, camera, now += 16);
      }
      assert.ok(done, 'settled');
      if (failed !== undefined) throw failed;
    };
    const make = (first: Partial<MaterialDesc>) => engine.createScene({
      meshes: [quad('base')], statics: [{ mesh: 0 }], textures: [picture('colour'), picture('map', 'orm')],
      materials: [{ name: 'base', colorTexture: 0, ...first }],
    } satisfies SceneContent, { editable: true });
    const addPlain = async (scene: Scene, name: string): Promise<void> => {
      const edit = scene.edit();
      const material = edit.addMaterials([{ name, color: [1, 0, 0] }]);
      const mesh = quad(name);
      const at = edit.addMeshes([{ ...mesh, submeshes: mesh.submeshes.map((s) => ({ ...s, material })) }]);
      edit.addStatics([{ mesh: at, position: [3, 0, 0] }]);
      await finish(scene, edit.commit());
    };
    const plain = await make({});
    for (const [what, first] of Object.entries(FAMILY)) {
      const scene = await make(first);
      await addPlain(scene, `added beside ${what}`);
      const level = { textures: [picture('level colour')], materials: [{ name: 'level', colorTexture: 0 }], meshes: [quad('level')], statics: [{ mesh: 0, position: [3, 0, 0] as [number, number, number] }] };
      await finish(scene, createSceneStreamTarget(scene).show(0, 0, level, -1, new AbortController().signal));
      scene.destroy();
    }
    await addPlain(plain, 'added to the scene made before');
    await addPlain(await make({}), 'added to a scene made after');
    engine.destroy();
    fake?.restore();
  });
}
