// Clustered lamps on WebGL 2 (src/render/gl/clusters.ts, shaders/gl/clusters.glsl.ts) under the fake context: the
// lights table behind the light records holds what cluster-grid.ts makes, packed as the walk reads it; only changed
// words go up; a scene that cannot use clusters has the text and the table it had.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type LightDesc, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { CLUSTER_THRESHOLD } from '../../src/render/backend.ts';
import { buildClusters, clusterSlice, createClusterGrid, CLUSTER_CELLS, CLUSTER_X, CLUSTER_Y } from '../../src/render/cluster-grid.ts';
import { LIGHT_FLOATS } from '../../src/render/lights.ts';
import { F_CLUSTER_DIMS, FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const WIDTH = 320, HEIGHT = 180;
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

/** `count` lamps in a row of depths before the camera, every third one a spot light. */
function lamps(count: number): LightDesc[] {
  return Array.from({ length: count }, (_, i): LightDesc => {
    const position: [number, number, number] = [(i % 5) - 2, (i % 3) - 1, 2 - i * 0.7];
    return i % 3 === 2
      ? { kind: 'spot', position, direction: [0, 0, -1], innerAngle: 0.2, outerAngle: 0.5, range: 3, intensity: 2 }
      : { kind: 'point', position, range: 1.5 + (i % 4), intensity: 2 };
  });
}

const content = (lights: LightDesc[]): SceneContent => ({
  meshes: [panel], materials: [{ name: 'grey' }, { name: 'flat', unlit: true }],
  statics: [{ mesh: 0, position: [0, 0, -1], materials: [0] }, { mesh: 0, position: [1, 0, -1], materials: [1] }],
  lights,
});

async function start(lights: LightDesc[], options: SceneOptions = {}) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, WIDTH, HEIGHT);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content(lights), options);
  let time = 0;
  /** A frame, and the words it wrote into the lights table kept in `table`. */
  const table = new Uint32Array(64 * 4096);
  const frame = () => {
    fake.calls.length = 0;
    engine.frame(scene, camera, time += 16);
    return apply(fake, table);
  };
  return { fake, engine, camera, scene, frame, table };
}

/** Replays the frame's RGBA32UI writes (the lights table is the only such table a resting scene writes). */
function apply(fake: FakeGl, table: Uint32Array): number {
  let bytes = 0;
  for (const c of fake.named('texSubImage2D')) {
    const [, , , x, y, w, h, format, , view, offset] = c as [string, number, number, number, number, number, number, number, number, Uint32Array, number];
    if (format !== fake.gl.RGBA_INTEGER) continue;
    table.set(view.subarray(offset, offset + w * h * 4), (y * 1024 + x) * 4);
    bytes += w * h * 16;
  }
  return bytes;
}

/** The grid cluster-grid.ts makes for the engine's camera over the scene's light records. */
function expected(s: Awaited<ReturnType<typeof start>>) {
  const lights = s.scene.internal.lights, camera = s.camera;
  const grid = createClusterGrid(CLUSTER_CELLS * 16);
  const entries = buildClusters(grid, lights.f32, lights.u32, lights.count, camera.view, camera.proj[0], camera.proj[5], camera.near,
    false, -camera.proj[8], -camera.proj[9]);
  return { grid, entries };
}

/** The cell's list as shaders/gl/clusters.glsl.ts lampRange and lampIndex read it from the table. */
function walk(table: Uint32Array, base: number, cells: number, cell: number): number[] {
  const word = table[base * 4 + cell];
  const first = word & 0xfffff, count = word >>> 20;
  return Array.from({ length: count }, (_, k) => table[(base + ((cells + 3) >> 2)) * 4 + first + k]);
}

const baseOf = (s: Awaited<ReturnType<typeof start>>): number => s.scene.internal.lights.capacity * (LIGHT_FLOATS / 4);

test('webgl2 clusters: the table behind the light records holds cluster-grid.ts’s grid, as the walk reads it', async () => {
  const s = await start(lamps(20));
  s.frame();
  assert.equal(s.engine.stats.clustered, 1);
  const { grid, entries } = expected(s);
  assert.equal(s.engine.stats.clusterEntries, entries);
  assert.ok(entries > 100);
  const base = baseOf(s);
  for (let c = 0; c < CLUSTER_CELLS; c++) {
    const want = Array.from(grid.list.subarray(grid.grid[c * 2], grid.grid[c * 2] + grid.grid[c * 2 + 1]));
    assert.deepEqual(walk(s.table, base, CLUSTER_CELLS, c), want, `cell ${c}`);
  }
});

test('webgl2 clusters: the walk at a point holds every lamp whose range reaches it', async () => {
  const s = await start(lamps(20));
  s.frame();
  const { grid } = expected(s);
  const base = baseOf(s), view = s.camera.view, proj = s.camera.proj, f32 = s.scene.internal.lights.f32;
  let reached = 0;
  for (let n = 0; n < 4000; n++) {
    // A pixel and a view depth, unprojected to the world point a fragment there would shade.
    const px = (n * 37) % WIDTH + 0.5, py = (n * 53) % HEIGHT + 0.5, depth = 0.6 + (n % 97) * 0.2;
    const ndcX = px / WIDTH * 2 - 1, ndcY = py / HEIGHT * 2 - 1;
    const v = [ndcX * depth / proj[0], ndcY * depth / proj[5], -depth];
    const world = [0, 1, 2].map(i => view[i * 4] * (v[0] - view[12]) + view[i * 4 + 1] * (v[1] - view[13]) + view[i * 4 + 2] * (v[2] - view[14]));
    // gl_FragCoord's y runs bottom to top, the grid's rows top to bottom.
    const tx = Math.min(Math.floor(px / WIDTH * CLUSTER_X), CLUSTER_X - 1), ty = Math.min(Math.floor((HEIGHT - py) / HEIGHT * CLUSTER_Y), CLUSTER_Y - 1);
    const list = walk(s.table, base, CLUSTER_CELLS, (clusterSlice(grid, depth) * CLUSTER_Y + ty) * CLUSTER_X + tx);
    for (let i = 0; i < 20; i++) {
      const o = i * LIGHT_FLOATS;
      if (i % 3 === 2 || Math.hypot(world[0] - f32[o], world[1] - f32[o + 1], world[2] - f32[o + 2]) >= f32[o + 3]) continue;
      reached++;
      assert.ok(list.includes(i), `lamp ${i} at pixel ${px},${py} depth ${depth}`);
    }
  }
  assert.ok(reached > 500, `${reached} lamp-point pairs checked`);
});

test('webgl2 clusters: a resting scene writes nothing, a moved lamp its records and the changed words', async () => {
  const s = await start(lamps(20).map((light, i): LightDesc => (i === 3 ? { ...light, name: 'moved' } : light)));
  assert.ok(s.frame() > 0);
  assert.equal(s.frame(), 0);
  assert.equal(s.engine.stats.clusterUploadBytes, 0);
  s.scene.lights.moved.set({ position: [-1, 0, -2] });
  s.frame();
  // At most the cells and the list in use, each widened to whole texels; the rest of the region is left alone.
  const bytes = s.engine.stats.clusterUploadBytes, { grid, entries } = expected(s);
  assert.ok(bytes > 0 && bytes <= (CLUSTER_CELLS + entries + 6) * 4, `${bytes} bytes`);
  for (let c = 0; c < CLUSTER_CELLS; c++) {
    const want = Array.from(grid.list.subarray(grid.grid[c * 2], grid.grid[c * 2] + grid.grid[c * 2 + 1]));
    assert.deepEqual(walk(s.table, baseOf(s), CLUSTER_CELLS, c), want, `cell ${c}`);
  }
});

test('webgl2 clusters: flat below the threshold and on request, live; lamps added at run time are clustered', async () => {
  const s = await start(lamps(CLUSTER_THRESHOLD - 1), { maxLights: 32 });
  s.frame();
  assert.equal(s.engine.stats.clustered, 0);
  s.scene.addLight({ kind: 'point', position: [0, 0, 0], range: 2, intensity: 1 });
  s.frame();
  assert.equal(s.engine.stats.clustered, 1);
  s.scene.lightCulling = 'flat';
  s.frame();
  assert.equal(s.engine.stats.clustered, 0);
  assert.equal(s.engine.stats.clusterEntries, 0);
});

/** The forward fragment texts of a scene, and the bytes of its textures. */
async function build(lights: LightDesc[], options: SceneOptions = {}) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, WIDTH, HEIGHT).canvas, { backend: 'webgl2', tier: 'high' });
  await engine.createScene(content(lights), options);
  return { text: fake.named('shaderSource').map(c => c[2] as string).join('\n'), bytes: engine.stats.textureBytes + engine.stats.bufferBytes };
}

test('webgl2 clusters: a scene that cannot use them keeps its text and its table', async () => {
  const flat = await build(lamps(20), { lightCulling: 'flat' }), few = await build(lamps(4)), clustered = await build(lamps(20));
  for (const scene of [flat, few]) assert.ok(!scene.text.includes('lampRange'));
  assert.ok(clustered.text.includes('uint li = lampIndex(lamps.x, lampAt);'));
  assert.ok(clustered.bytes - flat.bytes > CLUSTER_CELLS * 16 * 4, `${clustered.bytes - flat.bytes} bytes for the grid`);
  // The default light capacity alone asks for nothing: a few lamps and no maxLights, or a named one.
  assert.ok((await build(lamps(2), { maxLights: 64 })).text.includes('lampRange'));
});

test('webgl2 clusters: from 4,096 lights every lamp is walked, asked for or not', async () => {
  assert.ok((await build(lamps(2), { maxLights: 4095, lightCulling: 'clustered' })).text.includes('lampRange'));
  for (const options of [{ maxLights: 4096 }, { maxLights: 5000, lightCulling: 'clustered' }] as const) {
    assert.ok(!(await build(lamps(2), options)).text.includes('lampRange'), JSON.stringify(options));
  }
});

test('webgl2 clusters: a context lost while a clustered scene is drawn stops nothing, and destroy releases all', async () => {
  const reports: string[] = [];
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, WIDTH, HEIGHT);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: message => reports.push(message) });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content(lamps(20)), { maxLights: 32 });
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.clustered, 1);
  // Lost before its event has come: the frame still builds and writes, into calls that do nothing.
  fake.lost = true;
  lookAt(camera, 1, 0, 5, 0, 0, 0);
  engine.frame(scene, camera, 32);
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  assert.equal(reports.length, 1);
  // Known lost: a frame draws and writes nothing, and the scene can still be changed.
  fake.calls.length = 0;
  scene.addLight({ kind: 'point', position: [0, 0, 0], range: 2, intensity: 1 });
  scene.lightCulling = 'flat';
  engine.frame(scene, camera, 48);
  scene.lightCulling = 'clustered';
  engine.frame(scene, camera, 64);
  assert.equal(fake.named('texSubImage2D').length, 0);
  scene.destroy();
  assert.equal(engine.stats.clustered, 0);
  assert.equal(engine.stats.clusterEntries, 0);
  engine.destroy();
});

/** A box with lamps and lit particles: what walks the lamps beside the surfaces. */
const media: SceneOptions = {
  volumes: [{ size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [4, 3, 8], localLights: true, medium: { scattering: [0.1, 0.1, 0.1], extinction: 0.1 },
    density: new Uint8Array(8).fill(255) }],
  particles: [{ name: 'steam', capacity: 4, maxEmitters: 1, life: 2, size: 1, color: [1, 1, 1, 1], blend: 'premultiplied', lit: true }],
};

test('webgl2 clusters: the march and the lit particles walk the froxel, with no lit surface in the scene', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, WIDTH, HEIGHT).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene({ ...content(lamps(24)), statics: [{ mesh: 0, position: [0, 0, -1], materials: [1] }] }, media);
  scene.addEmitter('steam', { position: [0, 0, 0] }).burst(1);
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.clustered, 1);
  const texts = fake.named('shaderSource').map(c => c[2] as string);
  for (const [name, declared] of [['march', 'vec3 volumeLocalLights('], ['lit particles', 'void particleLamps(']]) {
    const walking = texts.filter(text => text.includes(declared));
    assert.ok(walking.length > 0, name);
    for (const text of walking) {
      assert.ok(text.includes('uvec2 lamps = froxelLamps(frame.counts.x, '), name);
      assert.ok(!/k < frame\.counts\.x/.test(text), `${name}: the flat walk over every lamp`);
    }
  }
});

/** frame.clusterDims.w of the frame block this frame uploaded. */
function clusteredWord(fake: FakeGl): number {
  const blocks = fake.named('bufferSubData').map(c => c[3]).filter((v): v is Float32Array => v instanceof Float32Array && v.length === FRAME_FLOATS);
  assert.equal(blocks.length, 1);
  return new Uint32Array(blocks[0].buffer)[F_CLUSTER_DIMS + 3];
}

for (const [name, lights, options] of [
  ['with no cluster code', lamps(2), {}],
  ["with lightCulling 'flat'", lamps(60), { lightCulling: 'flat' }],
] as const) {
  test(`webgl2 clusters: a scene ${name} drawn after a clustered one walks its own lamps, not the old table`, async () => {
    const s = await start(lamps(20));
    const next = await s.engine.createScene(content(lights), options);
    const draw = (scene: typeof next) => {
      s.fake.calls.length = 0;
      s.engine.frame(scene, s.camera, 16);
      return clusteredWord(s.fake);
    };
    assert.equal(draw(s.scene), 1);
    assert.equal(draw(next), 0);
    const stats = s.engine.stats;
    assert.deepEqual([stats.clustered, stats.clusterEntries, stats.clusterOverflow, stats.clusterUploadBytes, stats.cpuMs.cluster], [0, 0, 0, 0, 0]);
    assert.equal(draw(s.scene), 1, 'and back');
    // A change of level: the old scene is gone before the new one's next frame.
    s.scene.destroy();
    assert.equal(draw(next), 0);
  });
}
