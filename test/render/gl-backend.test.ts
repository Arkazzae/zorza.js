// The WebGL 2 renderer (src/render/gl) through the engine on a call-recording context (test/gpu/fake-gl.ts): what a
// frame asks of GL, what a scene the renderer cannot draw does at load, and that destroy and context loss leave
// nothing behind. The pictures themselves are compared with WebGPU's in a browser (viewer scene=compat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import { mipCount } from '../../src/gpu/resources.ts';
import { EngineError } from '../../src/core/assert.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { variantWord } from '../../src/render/forward-pipelines.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH } from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});

function content(material: Record<string, unknown> = { name: 'unlit', unlit: true, colorTexture: 0 }): SceneContent {
  return {
    meshes: [panel],
    textures: [{ name: 'texels', usage: 'color', colorSpace: 'srgb', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } }],
    materials: [material],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 0, position: [3, 0, 0], scale: [-1, 1, 1] }],
  };
}

async function start(disable: string[] = [], extensions: string[] = []): Promise<{ fake: FakeGl; canvas: FakeCanvas; engine: Engine }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...extensions] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {}, gpu: { disableFeatures: disable } });
  return { fake, canvas, engine };
}

/** Bytes of the scene target at `pixels`: half-float colour, its 4× MSAA copy and 4× depth32f (8 + 32 + 16 B a pixel). */
const targetBytes = (pixels: number): number => pixels * (8 + 4 * 8 + 4 * 4);

test('webgl2: a frame draws the dynamic set instanced, mirrors clockwise, depth reverse-Z, then the output pass', async () => {
  // No WebGPU here: the GL path imports and starts without WebGPU's globals (plan-0.6.0.md milestone 2).
  assert.equal(typeof (globalThis as { GPUBufferUsage?: unknown }).GPUBufferUsage, 'undefined');
  assert.equal(typeof (globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu, 'undefined');
  const { fake, engine } = await start();
  assert.equal(engine.backend, 'webgl2');
  assert.deepEqual(engine.skippedBackends, []);
  assert.equal(engine.stats.colorFormat, 'rgba16float');
  const scene = await engine.createScene(content(), { dynamicCapacity: 8 });
  for (let i = 0; i < 3; i++) scene.add('panel').position.set(-3 - i, 0, 0);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 12, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);

  const gl = fake.gl;
  const draws = fake.named('drawElementsInstanced');
  // Three draws: the plain static on the mesh's stretch rows (it has twins for its mirrored static), the three spawned
  // on its own rows (SceneOptions.stretch does not list it), and the mirrored static on the mirror rows.
  assert.deepEqual(draws.map(d => d[5]).sort(), [1, 1, 3]);
  for (const d of draws) assert.deepEqual(d.slice(1, 5), [gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0]);
  const firsts = fake.named('uniform1ui').filter(c => (c[1] as { uniform: string }).uniform === 'firstInstance').map(c => c[2]);
  assert.deepEqual(firsts, [0, draws[0][5], (draws[0][5] as number) + (draws[1][5] as number)], 'each draw starts where the one before ended');
  const order = fake.calls.map(c => c[0]);
  // The front face in force at each draw: clockwise for the mirrored static only, which turns it first.
  let front: unknown = gl.CCW;
  const faces = fake.calls.flatMap(c => c[0] === 'frontFace' ? (front = c[1], []) : c[0] === 'drawElementsInstanced' ? [[c[5], front]] : []);
  assert.deepEqual(faces.filter(([, f]) => f === gl.CW), [[1, gl.CW]], 'the mirrored draw turns its front faces clockwise first');
  assert.ok(fake.named('depthFunc').some(c => c[1] === gl.GEQUAL));
  assert.ok(fake.named('clearBufferfv').some(c => c[1] === gl.DEPTH && (c[3] as Float32Array)[0] === 0), 'depth cleared to 0 (far)');
  assert.equal(fake.named('drawArrays').length, 1, 'the output pass: one triangle over the canvas');
  assert.ok(order.lastIndexOf('drawElementsInstanced') < order.indexOf('drawArrays'));
  assert.equal(engine.stats.drawCalls, 3);
  assert.equal(engine.stats.dynamicVisible, 5);
  assert.equal(engine.stats.triangles, 10);
  assert.equal(engine.stats.gpuErrors, 0);

  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map(o => o.kind), [], 'every GL object deleted');
  assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], [0, 0, 0]);
});

test('webgl2: an instance of a mesh with a mirrored static, which SceneOptions.stretch does not list, draws as a plain instance: its own rows and variant, counter-clockwise, ratios 1', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { dynamicCapacity: 8 });
  const rs = scene.internal as unknown as SceneCore, dyn = rs.dynamic, st = dyn.st!;
  const h = scene.add('panel', { position: [-3, 0, 0], scale: 2 }), slot = h.slot, it = dyn.firstItem[slot];
  assert.deepEqual([st.capable[slot], st.mirrored[slot]], [0, 0]);
  assert.deepEqual(Array.from(st.ratios.subarray(slot * 4, slot * 4 + 3)), [1, 1, 1]);
  assert.equal(dyn.itemGeometry[it], rs.arena.firstGeometry[0], 'the mesh\'s own rows');
  assert.equal(variantWord(dyn.features!, dyn.itemVariant[it]) & (FEATURE_STRETCH | FEATURE_MIRROR), 0, 'the plain variant');
  assert.throws(() => h.scale.set(-2, 2, 2), /mesh 0 \(panel\): unequal or negative components need stretch: true on the mesh/);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 12, 0, 0, 0);
  engine.frame(scene, camera, 0);
  const pipelines = engine.stats.pipelines;
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  // Each draw with the front face in force: the instance counter-clockwise, the mirrored static clockwise.
  const gl = fake.gl;
  let front: unknown = gl.CCW;
  const draws: [number, unknown][] = [];
  for (const c of fake.calls) {
    if (c[0] === 'frontFace') front = c[1];
    else if (c[0] === 'drawElementsInstanced') draws.push([c[5] as number, front]);
  }
  assert.deepEqual(draws.filter(([, f]) => f === gl.CW).length, 1, 'the mirrored static');
  assert.equal(engine.stats.dynamicVisible, 3);
  assert.equal(engine.stats.pipelines, pipelines, 'no program linked as the frames draw');
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2: a resize between frames replaces the scene target; the old one is deleted and the bytes follow', async () => {
  const { fake, canvas, engine } = await start();
  const scene = await engine.createScene(content());
  const camera = engine.createCamera();
  engine.frame(scene, camera, 0);
  assert.equal(engine.stats.targetBytes, targetBytes(64 * 48));
  const before = new Set([...fake.live].filter(o => o.kind === 'Renderbuffer' || o.kind === 'Texture'));
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.deepEqual(fake.named('createRenderbuffer'), [], 'the same size makes nothing');
  fake.calls.length = 0;
  canvas.width = 100; canvas.height = 50;
  engine.frame(scene, camera, 32);
  assert.equal(engine.stats.targetBytes, targetBytes(100 * 50));
  assert.deepEqual([engine.stats.width, engine.stats.height], [100, 50]);
  assert.equal(fake.named('deleteRenderbuffer').length, 2, 'the old MSAA colour and depth');
  assert.ok(fake.named('viewport').every(c => c[3] === 100 && c[4] === 50));
  const blit = fake.named('blitFramebuffer');
  assert.deepEqual(blit.at(-1)!.slice(1, 9), [0, 0, 100, 50, 0, 0, 100, 50], 'the resolve covers the new size');
  assert.equal([...before].filter(o => o.kind === 'Renderbuffer').length, 2);
  assert.equal([...before].filter(o => o.kind === 'Renderbuffer' && !o.deleted).length, 0);
  assert.equal(fake.named('deleteTexture').length, 1, 'the old resolved colour');
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('webgl2: without EXT_color_buffer_float the scene colour is sRGB 8-bit and the frame still resolves and outputs', async () => {
  const { fake, engine } = await start(['EXT_color_buffer_float']);
  assert.equal(engine.stats.colorFormat, 'rgba8unorm-srgb');
  assert.ok(!fake.named('getExtension').some(c => c[1] === 'EXT_color_buffer_float'), 'a disabled extension is never enabled');
  const scene = await engine.createScene(content());
  engine.frame(scene, engine.createCamera(), 0);
  assert.equal(engine.stats.targetBytes, 64 * 48 * (4 + 4 * 4 + 4 * 4));
  assert.equal(fake.named('blitFramebuffer').length, 1);
  assert.equal(fake.named('drawArrays').length, 1);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('webgl2: Scene.pick reads the same dynamic set the GL renderer draws: statics, a mirrored static, an instance', async () => {
  const { engine } = await start();
  const scene = await engine.createScene({ ...content(), meshes: [{ ...panel, pick: true }] }, { dynamicCapacity: 4 });
  const spawned = scene.add('panel');
  spawned.position.set(-6, 0, 0);
  engine.frame(scene, engine.createCamera(), 0);
  const hit = createMeshHit();
  const down = (x: number, y: number): Float32Array => new Float32Array([x, y, 5, 0, 0, -1]);
  assert.ok(scene.pick(down(0.5, 0.5), hit));
  assert.ok(hit.object === null);
  assert.equal(hit.staticIndex, 0);
  assert.ok(scene.pick(down(3.5, -0.5), hit));
  assert.ok(hit.object === null);
  assert.equal(hit.staticIndex, 1, 'the mirrored static');
  assert.ok(scene.pick(down(-6.2, 0.3), hit));
  assert.ok(Object.is(hit.object, spawned));
  assert.equal(hit.staticIndex, -1);
  spawned.visible = false;
  assert.ok(!scene.pick(down(-6.2, 0.3), hit), 'hidden');
  assert.ok(scene.pickBytes > 0);
  engine.destroy();
});

test('webgl2: block-compressed textures upload level by level with the BPTC and RGTC extensions, and fail at load without', async () => {
  const levels = Array.from({ length: mipCount(8, 8) }, (_, i) => new Uint8Array(blockLevelBytes('bc7-rgba-unorm-srgb', Math.max(1, 8 >> i), Math.max(1, 8 >> i))).fill(i + 1));
  const texels = { name: 'texels', usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 8, height: 8, levels } } as const;
  const withBlocks = (): SceneContent => ({ ...content(), textures: [texels] });
  {
    const { fake, engine } = await start([], ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc']);
    assert.equal(engine.caps.bc, true);
    fake.calls.length = 0;
    const scene = await engine.createScene(withBlocks());
    const uploads = fake.named('compressedTexSubImage2D');
    assert.deepEqual(uploads.map(c => [c[2], c[5], c[6], c[8]]), levels.map((l, i) => [i, Math.max(1, 8 >> i), Math.max(1, 8 >> i), l]));
    assert.deepEqual(fake.named('generateMipmap'), [], 'the levels are the mips');
    assert.equal(fake.named('texStorage2D').find(c => c[4] === 8 && c[5] === 8)?.[2], levels.length);
    engine.frame(scene, engine.createCamera(), 0);
    engine.destroy();
    assert.equal(fake.live.size, 0);
  }
  {
    const { engine } = await start([], ['EXT_texture_compression_rgtc']);
    assert.equal(engine.caps.bc, false, 'BC7 needs EXT_texture_compression_bptc');
    await assert.rejects(engine.createScene(withBlocks()),
      (e: unknown) => e instanceof EngineError && /texture texels: bc7-rgba-unorm-srgb needs EXT_texture_compression_bptc/.test(e.message));
    engine.destroy();
  }
});

test('webgl2: past MAX_TEXTURE_SIZE, block-compressed levels that cannot shrink and a joint table fail, naming them', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'], maxTextureSize: 64 });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  // One level, 128 × 4: half of it (64 × 2) is not whole blocks, so the chain cannot start within the context's 64.
  const wide = { name: 'wide', usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 128, height: 4, levels: [new Uint8Array(blockLevelBytes('bc7-rgba-unorm-srgb', 128, 4))] } } as const;
  await assert.rejects(engine.createScene({ ...content(), textures: [wide] }),
    (e: unknown) => e instanceof EngineError && /texture wide: .*cannot start below 128 × 4.*at most 64 texels a side/.test(e.message));
  // Joint rows of 1 024 texels, 3 a joint: 64 rows hold 21 845 joints.
  const scene = await engine.createScene(content(), { jointCapacity: 16 });
  const first = scene.allocateJoints(8), before = scene.joints.length;
  assert.throws(() => scene.allocateJoints(30000),
    (e: unknown) => e instanceof EngineError && /joints: \d+ table entries need \d+ texture rows; this WebGL 2 context allows 64/.test(e.message));
  assert.equal(scene.joints.length, before, 'the failed growth keeps the joints the table holds');
  const storage = fake.named('texStorage2D').length;
  const next = scene.allocateJoints(40);
  assert.equal(next, first + 8);
  assert.equal(fake.named('texStorage2D').length, storage + 1, 'the table grows for the joints past its capacity');
  assert.ok(scene.joints.length >= (next + 40) * 12);
  engine.frame(scene, engine.createCamera(), 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.equal(fake.live.size, 0);
});

test('webgl2: spawning past the capacity grows the tables; every instance still draws', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { dynamicCapacity: 4 });
  for (let i = 0; i < 40; i++) scene.add('panel').position.set((i % 8) - 4, ((i / 8) | 0) - 2, 0);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 30, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const drawn = fake.named('drawElementsInstanced').reduce((n, d) => n + (d[5] as number), 0);
  assert.equal(drawn, 42);
  assert.equal(engine.stats.dynamicVisible, 42);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.equal(fake.live.size, 0);
});

test('webgl2: content that fails at load names what fails; nothing of the scene stays', async () => {
  const { engine } = await start();
  const before = [engine.stats.bufferBytes, engine.stats.textureBytes];
  // Particles are checked after the scene is built (gl-particles.test.ts draws them): the scene goes with the failure.
  await assert.rejects(engine.createScene(content(), { particles: [] }), /SceneOptions\.particles must declare at least one kind/);
  assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes], before);
  // A custom environment is checked as on WebGPU (gl-environment.test.ts bakes one).
  await assert.rejects(engine.createEnvironment({ width: 1, height: 1, data: new Float32Array(4) } as never), /createEnvironment: pixel data length does not match the image dimensions/);
  engine.destroy();
});

test('webgl2: after a context loss frames draw nothing and do not throw; destroy deletes nothing', async () => {
  const errors: string[] = [];
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', onError: (m) => errors.push(m) });
  const scene = await engine.createScene(content());
  const camera = engine.createCamera();
  engine.frame(scene, camera, 0);
  fake.lost = true;
  canvas.dispatchEvent(new Event('webglcontextlost'));
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.deepEqual(fake.named('drawElementsInstanced'), []);
  assert.deepEqual(errors, ['WebGL 2 context lost']);
  assert.equal(engine.stats.gpuErrors, 1);
  engine.destroy();
  assert.deepEqual(fake.calls.filter(c => c[0].startsWith('delete')), []);
  assert.equal(canvas.listeners, 0);
});

test('webgl2: stats.pipelines counts every program linked, the output, bloom, line and depth of field ones too', async () => {
  const { fake, engine } = await start();
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  engine.post.bloom = 0.04;
  engine.post.depthOfField = true;
  const scene = await engine.createScene(content({ name: 'lit' }), { lines: true });
  for (let f = 1; f <= 3; f++) engine.frame(scene, camera, f * 16);
  assert.equal(engine.stats.pipelines, fake.named('linkProgram').length);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
});
