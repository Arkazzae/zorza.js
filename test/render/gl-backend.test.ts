// The WebGL 2 renderer (src/render/gl) through the engine on a call-recording context (test/gpu/fake-gl.ts): what a
// frame asks of GL, what a scene the renderer cannot draw does at load, and that destroy and context loss leave
// nothing behind. The pictures themselves are compared with WebGPU's in a browser (viewer scene=compat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene/camera.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { blockBytes, mipCount } from '../../src/gpu/resources.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});

function content(material: Record<string, unknown> = { name: 'unlit', unlit: true, baseColorTexture: 0 }): SceneContent {
  return {
    meshes: [panel],
    textures: [{ name: 'texels', usage: 'baseColor', colorSpace: 'srgb', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } }],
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
  for (let i = 0; i < 3; i++) scene.setPosition(scene.spawn('panel'), -3 - i, 0, 0);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 12, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);

  const gl = fake.gl;
  const draws = fake.named('drawElementsInstanced');
  // The plain static and the three spawned share a variant and a material: one draw; the mirrored static another.
  assert.deepEqual(draws.map(d => d[5]).sort(), [1, 4]);
  for (const d of draws) assert.deepEqual(d.slice(1, 5), [gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0]);
  const firsts = fake.named('uniform1ui').filter(c => (c[1] as { uniform: string }).uniform === 'firstInstance').map(c => c[2]);
  assert.deepEqual(firsts, [0, draws[0][5]], 'each draw starts where the one before ended');
  const order = fake.calls.map(c => c[0]);
  const mirrored = draws.findIndex(d => d[5] === 1), cw = fake.calls.findIndex(c => c[0] === 'frontFace' && c[1] === gl.CW);
  assert.ok(cw >= 0 && cw < fake.calls.indexOf(draws[mirrored]), 'the mirrored draw turns its front faces clockwise first');
  assert.ok(fake.named('depthFunc').some(c => c[1] === gl.GEQUAL));
  assert.ok(fake.named('clearBufferfv').some(c => c[1] === gl.DEPTH && (c[3] as Float32Array)[0] === 0), 'depth cleared to 0 (far)');
  assert.equal(fake.named('drawArrays').length, 1, 'the output pass: one triangle over the canvas');
  assert.ok(order.lastIndexOf('drawElementsInstanced') < order.indexOf('drawArrays'));
  assert.equal(engine.stats.drawCalls, 2);
  assert.equal(engine.stats.dynamicVisible, 5);
  assert.equal(engine.stats.triangles, 10);
  assert.equal(engine.stats.gpuErrors, 0);

  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map(o => o.kind), [], 'every GL object deleted');
  assert.deepEqual([engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes], [0, 0, 0]);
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
  const scene = await engine.createScene(content(), { pick: { meshes: ['panel'] }, dynamicCapacity: 4 });
  const spawned = scene.spawn('panel');
  scene.setPosition(spawned, -6, 0, 0);
  engine.frame(scene, engine.createCamera(), 0);
  const hit = createMeshHit();
  const down = (x: number, y: number): Float32Array => new Float32Array([x, y, 5, 0, 0, -1]);
  assert.ok(scene.pick(down(0.5, 0.5), hit));
  assert.deepEqual([hit.handle, hit.staticIndex], [0, 0]);
  assert.ok(scene.pick(down(3.5, -0.5), hit));
  assert.deepEqual([hit.handle, hit.staticIndex], [0, 1], 'the mirrored static');
  assert.ok(scene.pick(down(-6.2, 0.3), hit));
  assert.deepEqual([hit.handle, hit.staticIndex], [spawned, -1]);
  scene.setVisible(spawned, false);
  assert.ok(!scene.pick(down(-6.2, 0.3), hit), 'hidden');
  assert.ok(scene.pickBytes > 0);
  engine.destroy();
});

test('webgl2: block-compressed textures upload level by level with the BPTC and RGTC extensions, and fail at load without', async () => {
  const levels = Array.from({ length: mipCount(8, 8) }, (_, i) => new Uint8Array(blockBytes(Math.max(1, 8 >> i), Math.max(1, 8 >> i))).fill(i + 1));
  const texels = { name: 'texels', usage: 'baseColor', compressed: { format: 'bc7-rgba-unorm-srgb', width: 8, height: 8, levels } } as const;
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
  const wide = { name: 'wide', usage: 'baseColor', compressed: { format: 'bc7-rgba-unorm-srgb', width: 128, height: 4, levels: [new Uint8Array(blockBytes(128, 4))] } } as const;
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
  for (let i = 0; i < 40; i++) scene.setPosition(scene.spawn('panel'), (i % 8) - 4, ((i / 8) | 0) - 2, 0);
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

test('webgl2: content the renderer cannot draw fails at load, naming it and the backend; nothing of the scene stays', async () => {
  const { engine } = await start();
  const before = [engine.stats.bufferBytes, engine.stats.textureBytes];
  // Glass is drawn smooth, in a float target, without dispersion or display-space fog so far (gl-glass.test.ts).
  const smooth = { name: 'pane', roughnessFactor: 0, glass: { transmissionFactor: 1, thicknessFactor: 1 } };
  await assert.rejects(engine.createScene(content({ ...smooth, glass: { ...smooth.glass, dispersion: 1 } })),
    /createScene: material 0 \(pane\) needs dispersion \(glass\), which the WebGL 2 renderer does not draw yet; use the WebGPU backend/);
  await assert.rejects(engine.createScene(content({ ...smooth, roughnessFactor: 0.2 })),
    /createScene: material 0 \(pane\) is rough glass \(roughnessFactor 0\.2\), which the WebGL 2 renderer does not draw yet/);
  await assert.rejects(engine.createScene(content(smooth), { fog: { color: [1, 1, 1], density: 0.1, space: 'srgb' } }),
    /createScene: material 0 \(pane\) is glass under display-space fog/);
  const eightBit = await start(['EXT_color_buffer_float']);
  await assert.rejects(eightBit.engine.createScene(content(smooth)), /material 0 \(pane\) is glass, which needs float colour targets on WebGL 2/);
  eightBit.engine.destroy();
  await assert.rejects(engine.createScene(content(), { particles: [] }), /SceneOptions\.particles is particles/);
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
