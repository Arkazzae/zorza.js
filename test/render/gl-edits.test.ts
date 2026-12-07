// Scene edits (RFC 22) on WebGL 2 (src/render/gl/edit-gl.ts), on the call-recording context (test/gpu/fake-gl.ts):
// the fields streaming stages. A level of a texture, a material, meshes and statics goes in as one edit and comes out
// as a group; released slots, texture sets and arena entries go to the next level; the material set grows past its
// count; a vertex buffer that is full is replaced by a larger one at the publish point, its vertex arrays dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc, TextureDesc } from '../../src/render/content-types.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const quad = (name: string, x: number, material = 0): MeshDesc => buildMesh({
  name, positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], material,
});
const pixels = (name: string, size: number): TextureDesc =>
  ({ name, usage: 'baseColor', colorSpace: 'srgb', image: { width: size, height: size, data: new Uint8Array(size * size * 4).fill(120) } });
const content = (): SceneContent => ({
  meshes: [quad('floor', 0)], textures: [pixels('base', 2)], materials: [{ name: 'base', unlit: true, baseColorTexture: 0 }],
  statics: [{ mesh: 0 }],
});

async function start(): Promise<{ fake: FakeGl; engine: Awaited<ReturnType<typeof createEngine>> }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  return { fake, engine: await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} }) };
}

/** Commits `stage`'s edit and draws frames until it publishes; resolves with its report. */
async function publish(engine: Awaited<ReturnType<typeof createEngine>>, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void, clock: { t: number }) {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  const camera = engine.createCamera();
  for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
    await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, clock.t += 16);
  }
  return done;
}

test('webgl2: a level goes in as one edit and out as a group; the next level takes its slot, texture set and arena entry', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 };
  engine.frame(scene, engine.createCamera(), 0);
  const level = (k: number) => (e: ReturnType<Scene['edit']>): { material: number; mesh: number } => {
    const texture = e.addTextures([pixels(`t${k}`, 4)], { group: 1 });
    const material = e.addMaterials([{ name: `m${k}`, unlit: true, baseColorTexture: texture }], { group: 1 });
    const mesh = e.addMeshes([quad(`q${k}`, 3, material)], { group: 1 });
    e.addStatics([{ mesh, position: [0, 0, k], group: 1 }, { mesh, position: [4, 0, k], group: 1 }]);
    return { material, mesh };
  };
  let first = { material: -1, mesh: -1 };
  const report = await publish(engine, scene, (e) => { first = level(0)(e); }, clock);
  assert.ok(report.uploadBytes > 0);
  assert.equal(gl.dynamic.staticSlot.reduce((n, v) => n + v, 0), 3, 'the build\'s static and the level\'s two');
  const slot = gl.materialSlot![first.material], at = gl.meshArena![first.mesh], group = gl.materials.bindGroupOf[slot];
  assert.equal(gl.materials.names[slot], 'm0');
  // A spawn of the level's mesh with the level's material draws.
  scene.despawn(scene.spawn(first.mesh, { materials: [first.material] }));
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  const textures = fake.named('deleteTexture').length;
  await publish(engine, scene, (e) => e.releaseGroup(1), clock);
  assert.equal(gl.dynamic.staticSlot.reduce((n, v) => n + v, 0), 1, 'the level\'s statics gone');
  assert.equal(fake.named('deleteTexture').length - textures, 1, 'its texture freed');
  assert.deepEqual([gl.materialSlot![first.material], gl.meshArena![first.mesh]], [-1, -1]);
  let second = { material: -1, mesh: -1 };
  await publish(engine, scene, (e) => { second = level(1)(e); }, clock);
  assert.deepEqual([gl.materialSlot![second.material], gl.meshArena![second.mesh], gl.materials.bindGroupOf[gl.materialSlot![second.material]]], [slot, at, group],
    'the slot, arena entry and texture set index the first level gave back');
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: past its count the material set grows, its parameter table with it', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 };
  assert.equal(gl.materials.count, 1);
  let first = -1;
  await publish(engine, scene, (e) => { first = e.addMaterials(Array.from({ length: 70 }, (_, k) => ({ name: `m${k}`, unlit: true, baseColorFactor: [k / 70, 0.5, 0.5, 1] }))); }, clock);
  assert.equal(gl.materials.count, 71, 'max(64, 2N, the slots needed): the build had no room');
  assert.equal(gl.materials.data.length % 71, 0);
  assert.ok(gl.materials.params.capacity * 4 >= gl.materials.data.length, 'the table holds the grown blocks');
  // Material 69's factor at its slot, at the grown stride.
  const s = gl.materialSlot![first + 69];
  assert.equal(gl.materials.names[s], 'm69');
  scene.spawn(0, { materials: [first + 69] });
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: meshes past a full vertex buffer go into a larger one at the publish point, the vertex arrays dropped', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 };
  engine.frame(scene, engine.createCamera(), 0);
  const old = gl.arena.vertexBuffers[0]!, vaos = fake.named('deleteVertexArray').length;
  let first = -1;
  const meshes = Array.from({ length: 8 }, (_, k) => quad(`q${k}`, k * 3));
  const report = await publish(engine, scene, (e) => { first = e.addMeshes(meshes); }, clock);
  assert.equal(report.uploadBytes, meshes.reduce((n, m) => n + m.vertices.byteLength + m.indices.byteLength, 0));
  assert.notEqual(gl.arena.vertexBuffers[0], old, 'a larger buffer');
  assert.ok(gl.arena.vertexBuffers[0]!.size >= old.size + meshes.reduce((n, m) => n + m.vertices.byteLength, 0));
  assert.ok(fake.named('copyBufferSubData').length > 0, 'the old bytes copied over');
  assert.ok(fake.named('deleteVertexArray').length > vaos, 'the vertex arrays made again on the new buffer');
  for (let k = 0; k < meshes.length; k++) scene.spawn(first + k);
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a field the backend does not apply yet is refused by name', async () => {
  const { engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const edit = scene.edit();
  edit.addTextures([pixels('t', 2)]);
  edit.replaceMesh(0, quad('floor', 0));
  const rejected = assert.rejects(edit.commit(), /scene edit: WebGL 2 does not apply replaceMeshes yet/);
  for (let k = 0; k < 10 && edit.state !== 'failed'; k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, engine.createCamera(), k * 16); }
  await rejected;
  edit.abort();
  engine.destroy();
});
