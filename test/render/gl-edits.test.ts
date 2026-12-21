// Scene edits (RFC 22) on WebGL 2 (src/render/gl/edit-gl.ts), on the call-recording context (test/gpu/fake-gl.ts):
// the fields streaming stages. A level of a texture, a material, meshes and statics goes in as one edit and comes out
// as a group; released slots, texture sets and arena entries go to the next level; the material set grows past its
// count; a vertex buffer that is full is replaced by a larger one at the publish point, its vertex arrays dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { GL_EDIT_FIELDS } from '../../src/render/gl/edit-gl.ts';
import { WEBGPU_EDIT_FIELDS } from '../../src/render/edit-webgpu.ts';
import { INSTANCE_FLOATS, I_POS_SCALE } from '../../src/render/instance-layout.ts';
import { MESH_FLOATS } from '../../src/render/meshes.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

const quad = (name: string, x: number, material = 0): MeshDesc => buildMesh({
  name, positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], material,
});
const pixels = (name: string, size: number): TextureDesc =>
  ({ name, usage: 'color', colorSpace: 'srgb', image: { width: size, height: size, data: new Uint8Array(size * size * 4).fill(120) } });
const content = (): SceneContent => ({
  meshes: [quad('floor', 0)], textures: [pixels('base', 2)], materials: [{ name: 'base', unlit: true, colorTexture: 0 }],
  statics: [{ mesh: 0 }],
});

async function start(extensions: string[] = []): Promise<{ fake: FakeGl; engine: Awaited<ReturnType<typeof createEngine>> }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...extensions] });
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
    const material = e.addMaterials([{ name: `m${k}`, unlit: true, colorTexture: texture }], { group: 1 });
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
  scene.add(first.mesh, { materials: [first.material] }).remove();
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

test('webgl2: an application that draws no frame: the commit of a mesh and its static resolves, and the next frame draws them', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene;
  const edit = scene.edit();
  const mesh = edit.addMeshes([quad('level', 3)]);
  edit.addStatics([{ mesh, position: [0, 0, 2] }]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timed out'>((resolve) => { timer = setTimeout(() => resolve('timed out'), 1000); });
  const won = await Promise.race([edit.commit().then((report) => report.revision), timeout]);
  clearTimeout(timer);
  assert.equal(won, 1, 'published without a frame');
  assert.equal(gl.dynamic.staticSlot.reduce((n, v) => n + v, 0), 2, 'the build\'s static and the edit\'s');
  engine.frame(scene, engine.createCamera(), 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a scene whose coat over glass was built without some maps takes an edit that adds a material', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const { fake, engine } = await start();
  const scene = await engine.createScene({
    ...content(), textures: [pixels('colour', 2), { ...pixels('normal', 2), usage: 'normal', colorSpace: 'linear' }, { ...pixels('linear', 2), usage: 'orm', colorSpace: 'linear' }],
    materials: [{
      name: 'full', colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 0, specular: { strengthTexture: 0, colorTexture: 0 },
      glass: { transmission: 1, transmissionTexture: 2, thicknessTexture: 2, thickness: 0.5 },
      clearcoat: { strength: 1, strengthTexture: 2, roughnessTexture: 2, normalTexture: 1 },
    }],
  }, { editable: true });
  assert.equal(warned.mock.callCount(), 1, 'the build left some of its coat\'s maps out');
  await publish(engine, scene, (e) => e.addMaterials([{ name: 'added' }]), { t: 0 });
  assert.ok((scene.internal as unknown as GlRenderScene).materials.names.includes('added'));
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: glass, with a coat or without, is refused by name, before any coat-over-glass code is needed', async () => {
  const { engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  for (const [name, desc] of [['pane', {}], ['coated pane', { clearcoat: { strength: 1 } }]] as const) {
    const edit = scene.edit();
    edit.addMaterials([{ name, glass: { transmission: 1 }, ...desc }]);
    await assert.rejects(edit.commit(), new RegExp(`material \\d+ \\(${name}\\) is glass`));
    edit.abort();
  }
  engine.destroy();
});

test('webgl2: past its count the material set grows, its parameter table with it', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 };
  assert.equal(gl.materials.count, 1);
  let first = -1;
  await publish(engine, scene, (e) => { first = e.addMaterials(Array.from({ length: 70 }, (_, k) => ({ name: `m${k}`, unlit: true, color: [k / 70, 0.5, 0.5] }))); }, clock);
  assert.equal(gl.materials.count, 71, 'max(64, 2N, the slots needed): the build had no room');
  assert.equal(gl.materials.data.length % 71, 0);
  assert.ok(gl.materials.params.capacity * 4 >= gl.materials.data.length, 'the table holds the grown blocks');
  // Material 69's factor at its slot, at the grown stride.
  const s = gl.materialSlot![first + 69];
  assert.equal(gl.materials.names[s], 'm69');
  scene.add(0, { materials: [first + 69] });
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
  for (let k = 0; k < meshes.length; k++) scene.add(first + k);
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: an edit discarded after its prepare leaves the bytes the draws read; the replaced range is freed only at the publish point', async (t) => {
  holdEditTimer(t);
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 }, camera = engine.createCamera();
  let a = -1;
  await publish(engine, scene, (e) => { a = e.addMeshes([quad('a', 3)]); }, clock);
  scene.add(a);
  engine.frame(scene, camera, clock.t += 16);
  // Where the live mesh's vertices are: its row's base vertex in its layout's buffer.
  const at = gl.meshArena![a], row = gl.arena.firstGeometry[at], mesh = quad('a', 3);
  const stride = mesh.vertices.byteLength / mesh.vertexCount, buffer = gl.arena.vertexBuffers[gl.arena.geometry.layout[row]]!.handle;
  const first = gl.arena.geometry.baseVertex[row] * stride, end = first + mesh.vertices.byteLength;
  /** bufferSubData calls since `from` into the live mesh's vertex bytes. */
  const hits = (from: number): number[] => {
    let bound: unknown = null;
    const out: number[] = [];
    for (const c of fake.calls.slice(from)) {
      if (c[0] === 'bindBuffer' && c[1] === fake.gl.ARRAY_BUFFER) bound = c[2];
      if (c[0] === 'bufferSubData' && c[1] === fake.gl.ARRAY_BUFFER && bound === buffer) {
        const offset = c[2] as number, bytes = (c[3] as ArrayBufferView).byteLength;
        if (offset < end && offset + bytes > first) out.push(offset);
      }
    }
    return out;
  };
  // A replacement of the same size, prepared and then aborted before a frame publishes it.
  let from = fake.calls.length;
  const edit = scene.edit();
  edit.replaceMesh(a, quad('a', 5));
  const done = edit.commit();
  for (let k = 0; k < 20 && edit.state !== 'ready'; k++) await new Promise((r) => setImmediate(r));
  assert.equal(edit.state, 'ready');
  assert.ok(fake.named('bufferSubData').length > 0);
  edit.abort();
  await assert.rejects(done, /aborted/);
  assert.deepEqual(hits(from), [], 'the replacement went into bytes no draw reads');
  engine.frame(scene, camera, clock.t += 16);
  // Published: the same, and its old range is free for the mesh after it, which takes it.
  from = fake.calls.length;
  await publish(engine, scene, (e) => e.replaceMesh(a, quad('a', 5)), clock);
  assert.deepEqual(hits(from), []);
  const b = (await (async () => { let n = -1; await publish(engine, scene, (e) => { n = e.addMeshes([quad('b', 7)]); }, clock); return n; })());
  assert.equal(gl.arena.geometry.baseVertex[gl.arena.firstGeometry[gl.meshArena![b]]] * stride, first, 'the next mesh takes the range the replaced one gave back');
  engine.frame(scene, camera, clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: the backend applies every field of RFC 22\'s plans', () => {
  assert.deepEqual([...GL_EDIT_FIELDS].sort(), [...WEBGPU_EDIT_FIELDS].sort());
});

/** A 64-texel editable canvas. */
const canvas = (name: string): TextureDesc => ({ ...pixels(name, 64), editable: true } as unknown as TextureDesc);

test('webgl2: a vertex update, a rectangle and the replacements go in at the publish point', async () => {
  const { fake, engine } = await start();
  const flat = buildMesh({ name: 'flat', positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], indices: [0, 2, 1, 0, 3, 2], uvs: [0, 0, 1, 0, 1, 1, 0, 1], mutable: true, ranges: { aabbMin: [0, -1, 0], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1] } });
  const raised = buildMesh({ name: 'flat', positions: [0, 0, 0, 1, 0.5, 0, 1, 0, 1, 0, 0, 1], indices: [0, 2, 1, 0, 3, 2], uvs: [0, 0, 1, 0, 1, 1, 0, 1], mutable: true, ranges: flat });
  const scene = await engine.createScene({ ...content(), meshes: [quad('floor', 0), flat], textures: [canvas('base')] }, { editable: true });
  const gl = scene.internal as unknown as GlRenderScene, clock = { t: 0 };
  const h = scene.add(1);
  engine.frame(scene, engine.createCamera(), 0);
  // A vertex update: one changed vertex's bytes, written into the arena's buffer at the publish point.
  let calls = fake.named('bufferSubData').length;
  const report = await publish(engine, scene, (e) => e.updateMesh(1, raised), clock);
  // The vertices whose bytes differ: the raised one and those whose normals it turned.
  const stride = flat.vertices.byteLength / flat.vertexCount;
  let changed = 0;
  for (let v = 0; v < flat.vertexCount; v++) if (flat.vertices.subarray(v * stride, (v + 1) * stride).some((x, k) => x !== raised.vertices[v * stride + k])) changed++;
  assert.ok(changed > 0 && changed < flat.vertexCount);
  assert.equal(report.uploadBytes, changed * stride);
  assert.ok(fake.named('bufferSubData').length > calls);
  // A rectangle: texSubImage2D at the publish point, the chain made again.
  const patches = (): number => fake.named('texSubImage2D').filter((c) => c[3] === 32 && c[4] === 32 && c[5] === 32 && c[6] === 32).length;
  calls = patches();
  const mips = fake.named('generateMipmap').length;
  await publish(engine, scene, (e) => e.writeTextureRegion(0, { x: 32, y: 32, width: 32, height: 32 }, new Uint8Array(4096).fill(200)), clock);
  assert.equal(patches() - calls, 1);
  assert.equal(fake.named('generateMipmap').length - mips, 1);
  // A texture replaced: a new one at its index, the texture set made again on it, the old one freed.
  const old = gl.textures[0], group = gl.materials.bindGroups[gl.materials.bindGroupOf[0]];
  await publish(engine, scene, (e) => e.replaceTexture(0, pixels('repainted', 8)), clock);
  assert.notEqual(gl.textures[0], old);
  assert.notEqual(gl.materials.bindGroups[gl.materials.bindGroupOf[0]], group);
  assert.equal(gl.materials.bindGroups[gl.materials.bindGroupOf[0]].base, gl.textures[0]);
  // A mesh replaced: the same index and rows, and the instance's records written again from the new mesh info.
  const at = gl.meshArena![1], first = gl.arena.firstGeometry[at];
  const big = buildMesh({ name: 'flat', positions: [0, 0, 0, 30, 0, 0, 30, 0, 30, 0, 0, 30, 15, 5, 15], indices: [0, 2, 1, 0, 3, 2, 0, 4, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5] });
  await publish(engine, scene, (e) => e.replaceMesh(1, big), clock);
  assert.deepEqual([gl.meshArena![1], gl.arena.firstGeometry[at]], [at, first]);
  const it = gl.dynamic.firstItem[h.slot];
  assert.equal(gl.dynamic.records[it * INSTANCE_FLOATS + I_POS_SCALE], gl.arena.meshInfo[at * MESH_FLOATS], 'the record\'s dequantisation is the new mesh\'s');
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a vertex update of an attribute a hook reads writes the run into the hook\'s stream', async () => {
  const { fake, engine } = await start();
  const BEND = {
    name: 'bend', maxDisplacement: 1, castShadows: true, attributes: { bend: 'f32' },
    wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
  };
  const flag = (bend: number[]): MeshDesc => buildMesh({
    name: 'flag', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3], material: 1,
    attributes: [{ name: 'bend', size: 1, values: bend }], mutable: true, ranges: { aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1] },
  } as Parameters<typeof buildMesh>[0]);
  const scene = await engine.createScene({
    meshes: [flag([0, 0, 1, 1])], materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend' }],
    statics: [{ mesh: 0 }, { mesh: 0, position: [3, 0, 0] }],
  } as unknown as SceneContent, { hooks: [BEND], editable: true, mergeStatics: false } as Parameters<typeof engine.createScene>[1]);
  const clock = { t: 0 };
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  const gl = scene.internal as unknown as GlRenderScene;
  const stream = gl.hookStreams[0].buffers[0]!;
  const from = fake.calls.length;
  const report = await publish(engine, scene, (e) => e.updateMesh(0, flag([0, 0, 1, 0.25])), clock);
  // Vertex 3's bend: one float in the hook's stream at its vertex, bound to the stream's buffer; the positions did not change.
  const base = gl.arena.firstVertex[0];
  const calls = fake.calls.slice(from);
  const writes = calls.flatMap((c, i) => {
    if (c[0] !== 'bufferSubData' || c[1] !== fake.gl.ARRAY_BUFFER) return [];
    const bound = calls.slice(0, i).reverse().find((b) => b[0] === 'bindBuffer' && b[1] === fake.gl.ARRAY_BUFFER);
    return [{ buffer: bound?.[2], offset: c[2] as number, data: c[3] as Uint8Array }];
  });
  const streamWrites = writes.filter((w) => w.buffer === stream.handle);
  assert.equal(streamWrites.length, 1, JSON.stringify(writes.map((w) => [w.offset, w.data.byteLength])));
  assert.equal(streamWrites[0].offset, (base + 3) * 4);
  assert.deepEqual([...new Float32Array(streamWrites[0].data.buffer, streamWrites[0].data.byteOffset, 1)], [0.25]);
  assert.equal(report.uploadBytes, 4);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: an edit that adds a block-compressed texture counts the bytes of every level it wrote', async () => {
  const { fake, engine } = await start(['WEBGL_compressed_texture_etc', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc']);
  const scene = await engine.createScene(content(), { editable: true });
  engine.frame(scene, engine.createCamera(), 0);
  // ETC2 RGBA8 at 16 × 8: levels of 128, 32, 16, 16 and 16 bytes; BC7 at 8 × 8: 64, 16, 16, 16.
  const etc = [128, 32, 16, 16, 16].map((n) => new Uint8Array(n)), bc = [64, 16, 16, 16].map((n) => new Uint8Array(n));
  const report = await publish(engine, scene, (e) => e.addTextures([
    { name: 'etc', usage: 'color', compressed: { format: 'etc2-rgba8unorm-srgb', width: 16, height: 8, levels: etc } },
    { name: 'bc', usage: 'orm', compressed: { format: 'bc7-rgba-unorm', width: 8, height: 8, levels: bc } },
    pixels('plain', 4),
  ]), { t: 0 });
  assert.equal(fake.named('compressedTexSubImage2D').length, 9);
  assert.equal(report.uploadBytes, (128 + 32 + 16 * 3) + (64 + 16 * 3) + 4 * 4 * 4);
  engine.destroy();
});

test('webgl2: new materials compile stretched and mirrored variants', async () => {
  const { engine } = await start();
  try {
    const scene = await engine.createScene({ meshes: [{ ...quad('panel', 0), stretch: true }], materials: [{ name: 'base' }] }, { editable: true });
    const clock = { t: 0 };
    let material = -1;
    await publish(engine, scene, e => { material = e.addMaterials([{ name: 'two-sided', doubleSided: true }]); }, clock);
    const panel = scene.add(0, { materials: [material], position: [0, 0, -3] });
    const camera = engine.createCamera({ position: [0, 0, 0], target: [0, 0, -3] });
    for (const x of [2, -2]) {
      panel.scale.set(x, 1, 1);
      engine.frame(scene, camera, clock.t += 16);
      assert.equal(engine.stats.dynamicVisible, 1);
    }
  } finally { engine.destroy(); }
});
