// The WebGL 2 half of zorzajs/water on the call-recording context: what it draws per view, what a remove frees and the
// refusal without float colour targets. The picture is examples/water-check, on a real GPU.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createWaters } from '../../src/water/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const floor = buildMesh({ name: 'floor', positions: [-4, -1, -4, 4, -1, -4, 4, -1, 4, -4, -1, 4], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const content = { textures: [], materials: [{ color: [0.5, 0.5, 0.5] as [number, number, number] }], meshes: [floor], statics: [{ mesh: 0 }] };

async function start(extensions: string[]) {
  const fake = createFakeGl({ extensions });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const scene = await engine.createScene(content);
  const camera = engine.createCamera({ near: 0.1, far: 50 });
  lookAt(camera, 0, 3, 5, 0, 0, 0);
  return { fake, engine, scene, camera };
}

test('a water draws its surface in the views that see it and nothing after remove', async () => {
  const { fake, engine, scene, camera } = await start(['EXT_color_buffer_float']);
  engine.frame(scene, camera, 1);
  const plain = fake.named('drawArrays').length;
  const waters = await createWaters(scene, [{ bounds: [-2, -2, 2, 2] }, { outline: [3, 0, 3.5, 0, 3.5, 1, 3, 1] }]);
  const count = () => {
    const before = fake.named('drawArrays').length;
    engine.frame(scene, camera, 17);
    return fake.named('drawArrays').slice(before);
  };
  const corners = (calls: ReturnType<typeof count>) => calls.map(c => c[3]).filter(n => n === 6);
  assert.equal(corners(count()).length, 2);
  waters.list[1].visible = false;
  assert.equal(corners(count()).length, 1);
  waters.list[0].visible = false;
  const without = count().length;
  waters.list[0].visible = true;
  waters.remove();
  assert.equal(count().length, without);
  assert.ok(plain <= without);
  engine.destroy();
});

test('without float colour targets the call is refused by name and the scene stays free', async () => {
  const { engine, scene, camera } = await start([]);
  await assert.rejects(createWaters(scene, [{ bounds: [-2, -2, 2, 2] }]), /EXT_color_buffer_float/);
  await assert.rejects(createWaters(scene, [{ bounds: [-2, -2, 2, 2] }]), /EXT_color_buffer_float/);
  engine.frame(scene, camera, 1);
  engine.destroy();
});

test('a screen pass that reads beforeVolumes gets the opaque picture taken again with the waters in it', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const hook = { name: 'meter', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }', glsl: 'vec3 grade(ScreenHookIn c, vec3 hdr) { return hdr + maskAt(c.uv).rgb; }' };
  const scene = await engine.createScene(content, { screen: [{ name: 'meter', hook, inputs: { mask: 'beforeVolumes' } }] });
  const camera = engine.createCamera({ near: 0.1, far: 50 });
  lookAt(camera, 0, 3, 5, 0, 0, 0);
  engine.frame(scene, camera, 1);
  const count = () => {
    const before = fake.named('blitFramebuffer').length;
    engine.frame(scene, camera, 17);
    return fake.named('blitFramebuffer').length - before;
  };
  const without = count();
  const waters = await createWaters(scene, [{ bounds: [-2, -2, 2, 2] }]);
  // The part's picture and depth for the water, then the picture again.
  assert.ok(count() >= without + 2);
  waters.remove();
  assert.equal(count(), without);
  engine.destroy();
});
