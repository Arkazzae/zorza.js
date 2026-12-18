// Scene.pickLines through the engine on both backends: only visible sets created pickable answer, an update or a
// new world matrix is picked as drawn, a destroyed set is gone, and a scene without SceneOptions.lines refuses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createPrimitiveHit } from '../../src/index.ts';
import { lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey', unlit: true }], statics: [{ mesh: 0, position: [0, 0, -2] }] });
const VIEW = { x: 0, y: 0, width: 640, height: 480 };

/** Output pixel where world point p is drawn. */
function pixel(camera: Camera, p: readonly number[]): [number, number] {
  const m = camera.viewProj, c = [0, 1, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
  return [VIEW.x + ((c[0] / c[2] + 1) / 2) * VIEW.width, VIEW.y + ((1 - c[1] / c[2]) / 2) * VIEW.height];
}

async function check(engine: Engine): Promise<void> {
  const plain = await engine.createScene(content());
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  updateCamera(camera, VIEW.width / VIEW.height);
  const hit = createPrimitiveHit();
  assert.throws(() => plain.pickLines(camera, VIEW, 320, 240, hit), /pickLines: the scene was created without SceneOptions\.lines/);
  plain.destroy();

  const scene = await engine.createScene(content(), { lines: true });
  // A route across the middle and a decoy over it that is not pickable.
  const route = scene.createLines({ kind: 'strip', positions: [-2, 0, 0, 0, 0, 0, 2, 1, 0], size: 4 }, { pickable: true });
  scene.createLines({ kind: 'segments', positions: [-2, 0, 0.5, 2, 0, 0.5], size: 12 });
  const [x, y] = pixel(camera, [-1, 0, 0]);
  assert.ok(scene.pickLines(camera, VIEW, x, y, hit), 'the route under the cursor');
  assert.deepEqual([hit.handle, hit.kind, hit.ordinal], [route.handle, 'segment', 0]);
  assert.ok(Math.abs(hit.point[0] + 1) < 1e-3 && Math.abs(hit.point[1]) < 1e-3);
  assert.ok(!scene.pickLines(camera, VIEW, x, y + 4, hit), '4 px away: past half the 4 px width');
  assert.ok(scene.pickLines(camera, VIEW, x, y + 4, hit, 3), 'within the slop');

  route.visible = false;
  assert.ok(!scene.pickLines(camera, VIEW, x, y, hit), 'a hidden set is not picked');
  route.visible = true;

  route.update({ kind: 'points', positions: [1, -1, 0], size: 10 });
  const [px, py] = pixel(camera, [1, -1, 0]);
  assert.ok(!scene.pickLines(camera, VIEW, x, y, hit), 'the strip is gone after the update');
  assert.ok(scene.pickLines(camera, VIEW, px + 3, py, hit));
  assert.deepEqual([hit.handle, hit.kind, hit.ordinal], [route.handle, 'point', 0]);

  // Moved by its world matrix: picked where it is drawn now.
  route.setWorld(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 2, 0, 1]));
  const [mx, my] = pixel(camera, [0, 1, 0]);
  assert.ok(scene.pickLines(camera, VIEW, mx, my, hit) && hit.handle === route.handle, 'the moved point');
  assert.ok(!scene.pickLines(camera, VIEW, px, py, hit), 'nothing where it was');

  assert.ok(route.alive);
  route.remove();
  assert.ok(!route.alive);
  route.remove();
  assert.ok(!scene.pickLines(camera, VIEW, mx, my, hit), 'a destroyed set is not picked');
  scene.destroy();
  assert.equal(scene.pickLines(camera, VIEW, mx, my, hit), false, 'a destroyed scene picks nothing');
  assert.equal(hit.kind, null);
}

test('webgpu: pickLines answers for the visible pickable sets as they are drawn', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    await check(engine);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: the same picks', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  await check(engine);
  engine.destroy();
});
