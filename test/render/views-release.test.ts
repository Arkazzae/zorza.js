// What view lists, edits and the outline leave behind them or count: the canvas's opaque picture and the culling's views
// after a release, the outline's notice and the instance count.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { Occlusion } from '../../src/render/occlusion.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const quad = (name: string, material = 0) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const content = (): SceneContent => ({ meshes: [quad('wall'), quad('box')], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }] });
const settle = async (): Promise<void> => { for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r)); };

test('webgl2: a view list leaves the canvas\'s opaque picture to go with its scene', async (t) => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 128, 128).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  t.after(() => engine.destroy());
  const camera = engine.createCamera(), other = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  lookAt(other, 3, 0, 5, 0, 0, 0);
  const plain = await engine.createScene(content());
  let time = 0;
  const frames = async (draw: () => void): Promise<void> => { for (let i = 0; i < 2; i++) { draw(); await settle(); } };
  await frames(() => engine.frame(plain, camera, time += 16));
  const textures = (): number => [...fake.live].filter((o) => o.kind === 'Texture').length;
  const before = textures();
  const hook = { name: 'mixed', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return mix(hdr, clearAt(c.uv).rgb, 0.5); }' };
  const scene = await engine.createScene(content(), { screen: [{ name: 'mixed', hook, inputs: { clear: 'beforeVolumes' } }] });
  await frames(() => engine.frame(scene, camera, time += 16));
  const views = await engine.prepareViews(scene, [{ camera: other }]);
  await frames(() => engine.frameViews(scene, views, time += 16));
  scene.destroy();
  await frames(() => engine.frame(plain, camera, time += 16));
  assert.equal(textures(), before);
  assert.deepEqual(fake.misuse, []);
});
