// The WebGL 2 output pass (src/render/gl/renderer.ts, shaders/gl/output.glsl.ts): the post uniform block WebGPU's output
// pass reads, the effects WebGL 2 draws, the colour LUT, and the settings it reports as not drawn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, generateLut, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene/camera.ts';
import {
  FLAG_DEBUG_RAMP, FLAG_DITHER, FLAG_GRAIN, FLAG_LUT, FLAG_SHARPEN, FLAG_VIGNETTE, POST_FLOATS, PostStruct,
} from '../../src/render/post-settings.ts';
import { TONEMAP_AGX } from '../../src/render/post-tonemap.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { FORWARD_UNITS } from '../../shaders/gl/forward.glsl.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const P_MODE = f32Index(PostStruct, 'mode'), P_GRADE = f32Index(PostStruct, 'grade'), P_MISC = f32Index(PostStruct, 'misc');
const P_SCENE_UV = f32Index(PostStruct, 'sceneUv'), P_SCENE_SIZE = f32Index(PostStruct, 'sceneSize');

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });

async function start(tier: 'low' | 'high' = 'high') {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier, fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  const scene = await engine.createScene(content());
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  return { fake, canvas, engine, scene, camera, errors };
}

/** The post block the last frame uploaded: words and floats (the renderer reuses one array). */
function postBlock(fake: FakeGl): { f: Float32Array; u: Uint32Array } {
  const upload = fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && c[5] === POST_FLOATS).at(-1)!;
  const f = upload[3] as Float32Array;
  return { f, u: new Uint32Array(f.buffer) };
}

test('webgl2 output: the program reads the frame and post blocks and the LUT on a unit no forward program uses', async () => {
  const { fake, engine, scene, camera } = await start();
  const gl = fake.gl;
  const output = fake.named('shaderSource').map(c => c[2] as string).filter(s => s.includes('uniform highp sampler3D lutTex;'));
  assert.equal(output.length, 1);
  assert.match(output[0], /layout\(std140\) uniform Post \{/);
  assert.match(output[0], /layout\(std140\) uniform Frame \{/);
  const units = fake.named('uniform1i').map(c => [(c[1] as { uniform: string }).uniform, c[2]]);
  assert.deepEqual(units.filter(([name]) => name === 'sceneColor' || name === 'lutTex'), [['sceneColor', 0], ['lutTex', FORWARD_UNITS]]);
  // Frame at 0 as in the forward programs, Post at 1.
  assert.deepEqual(fake.named('uniformBlockBinding').slice(0, 2).map(c => c[3]), [0, 1]);

  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  // The tables (units 0–4) read with no sampler object; the output pass's filtering one on unit 0 comes after the scene.
  const firstDraw = fake.calls.findIndex(c => c[0] === 'drawElementsInstanced');
  const lastDraw = fake.calls.findLastIndex(c => c[0] === 'drawElementsInstanced');
  for (let unit = 0; unit < 5; unit++) {
    const last = fake.calls.findLast((c, i) => i < firstDraw && c[0] === 'bindSampler' && c[1] === unit);
    assert.equal(last?.[2], null, `table unit ${unit}`);
  }
  const filtering = fake.calls.findIndex(c => c[0] === 'bindSampler' && c[1] === 0 && c[2] !== null);
  assert.ok(filtering > lastDraw);
  const draw = fake.calls.findIndex(c => c[0] === 'drawArrays');
  const lutBind = fake.calls.findLastIndex((c, i) => i < draw && c[0] === 'bindTexture' && c[1] === gl.TEXTURE_3D);
  assert.ok(lutBind > 0, 'the LUT is bound for the output pass');
  const post = fake.calls.findLastIndex((c, i) => i < draw && c[0] === 'bindBufferBase' && c[2] === 1);
  assert.ok(post > 0, 'the post block is bound for the output pass');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map(o => o.kind), []);
});

test('webgl2 output: the post block holds the effects WebGL 2 draws; the others are reported once and stay off', async () => {
  const { fake, engine, scene, camera, errors } = await start();
  engine.frame(scene, camera, 0);
  let { f, u } = postBlock(fake);
  // Defaults: dither only (the LUT is neutral, so its flag is clear though its strength is 1).
  assert.equal(u[P_MODE + 1], FLAG_DITHER);
  assert.deepEqual([f[P_GRADE + 3], f[P_MISC + 1]], [1, Math.fround(64 / 48)]);

  const post = engine.post;
  post.vignette = 0.4; post.grain = 0.05; post.grainSeed = 7; post.debugRamp = true; post.toneMapper = 'agx';
  post.bloom = 0.1; post.autoExposure = true; post.depthOfField = true; post.renderScale = 0.5;
  engine.frame(scene, camera, 16);
  engine.frame(scene, camera, 32);
  ({ f, u } = postBlock(fake));
  // renderScale 0.5 upscales, so the default sharpening (0.5) applies.
  assert.equal(u[P_MODE + 1], FLAG_SHARPEN | FLAG_VIGNETTE | FLAG_GRAIN | FLAG_DITHER | FLAG_DEBUG_RAMP);
  assert.equal(u[P_MODE], TONEMAP_AGX);
  assert.equal(u[P_MODE + 2], 7, 'the grain seed');
  assert.deepEqual([...f.subarray(P_GRADE + 1, P_GRADE + 3)].map(v => Math.round(v * 100) / 100), [0.4, 0.05]);
  assert.deepEqual(errors, [
    'engine.post: bloom is not drawn by the WebGL 2 renderer yet; the setting has no effect',
    'engine.post: auto exposure is not drawn by the WebGL 2 renderer yet; the setting has no effect',
    'engine.post: depth of field is not drawn by the WebGL 2 renderer yet; the setting has no effect',
  ]);
  // A seed of −1 follows the frame.
  post.grainSeed = -1;
  engine.frame(scene, camera, 48);
  assert.equal(postBlock(fake).u[P_MODE + 2], engine.stats.frame);
  engine.destroy();
});

test('webgl2 output: setColorLut validates as WebGPU does, reallocates on a new size, and its flag follows', async () => {
  const { fake, canvas, engine, scene, camera } = await start();
  const gl = fake.gl;
  const neutralBytes = 32 * 32 * 32 * 4;
  const before = engine.stats.textureBytes;
  assert.ok(before >= neutralBytes, 'the neutral LUT exists from the start');
  assert.throws(() => engine.setColorLut({ size: 1, data: new Uint8Array(4) }), /LUT size must be an integer in 2–64/);
  assert.throws(() => engine.setColorLut({ size: 4, data: new Uint8Array(4) }), /LUT data must be size³ × 4 = 256 bytes/);

  fake.calls.length = 0;
  const warm = generateLut(16, c => { c[0] = Math.min(1, c[0] * 1.1); });
  engine.setColorLut(warm);
  assert.equal(fake.named('deleteTexture').length, 1, 'the 32³ LUT is replaced');
  const storage = fake.named('texStorage3D').at(-1)!;
  assert.deepEqual(storage.slice(1), [gl.TEXTURE_3D, 1, gl.RGBA8, 16, 16, 16]);
  const upload = fake.named('texSubImage3D').at(-1)!;
  assert.deepEqual(upload.slice(1, 11), [gl.TEXTURE_3D, 0, 0, 0, 0, 16, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE]);
  assert.equal(upload[11], warm.data);
  engine.frame(scene, camera, 0);
  assert.equal(engine.stats.textureBytes, before - neutralBytes + 16 * 16 * 16 * 4);
  let { f, u } = postBlock(fake);
  assert.equal(u[P_MODE + 1], FLAG_LUT | FLAG_DITHER);
  assert.equal(f[P_MISC], 16, 'the LUT size');

  // Back to neutral at the current size: an upload, no new texture, and the flag clears.
  fake.calls.length = 0;
  engine.setColorLut(null);
  assert.deepEqual([fake.named('texStorage3D').length, fake.named('texSubImage3D').length], [0, 1]);
  engine.frame(scene, camera, 16);
  ({ f, u } = postBlock(fake));
  assert.equal(u[P_MODE + 1], FLAG_DITHER);

  // After a loss the LUT is still checked, and nothing reaches the context.
  fake.lost = true;
  canvas.dispatchEvent(new Event('webglcontextlost'));
  fake.calls.length = 0;
  assert.throws(() => engine.setColorLut({ size: 3, data: new Uint8Array(4) }), /LUT data must be/);
  engine.setColorLut(warm);
  assert.deepEqual(fake.calls.filter(c => c[0] !== 'getError'), []);
  engine.destroy();
});

test('webgl2 output: render scale draws into the bottom-left of targets at the tier\'s largest scale and upscales', async () => {
  // Low: largest scale 0.85, so 64 × 48 allocates ceil(54.4) × ceil(40.8) = 55 × 41 (targets.ts allocatedSize).
  const { fake, engine, scene, camera, errors } = await start('low');
  const gl = fake.gl;
  engine.frame(scene, camera, 0);
  const storage = fake.named('texStorage2D').filter(c => c[3] === gl.RGBA16F).at(-1)!;
  assert.deepEqual(storage.slice(4), [55, 41]);
  assert.deepEqual([engine.stats.renderScale, engine.stats.renderWidth, engine.stats.renderHeight], [0.85, 54, 41]);
  let { f, u } = postBlock(fake);
  assert.deepEqual([...f.subarray(P_SCENE_SIZE, P_SCENE_SIZE + 4)], [55, 41, 54, 41]);
  assert.equal(u[P_MODE + 1] & FLAG_SHARPEN, FLAG_SHARPEN);

  // A fixed scale moves the sub-rectangle and allocates nothing.
  engine.post.renderScale = 0.5;
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.deepEqual(fake.named('texStorage2D'), []);
  assert.deepEqual(fake.named('viewport').map(c => c.slice(1)), [[0, 0, 32, 24], [0, 0, 64, 48]], 'the main pass, then the output pass');
  ({ f, u } = postBlock(fake));
  assert.deepEqual([...f.subarray(P_SCENE_UV, P_SCENE_UV + 4)], [32 / 55, 24 / 41, 31.5 / 55, 23.5 / 41].map(Math.fround));
  assert.deepEqual([engine.stats.renderScale, engine.stats.renderWidth, engine.stats.renderHeight, engine.stats.renderScaleMin], [0.5, 32, 24, 0.5]);
  // Sharpening off: the plain bilinear tap.
  engine.post.sharpen = 0;
  engine.frame(scene, camera, 32);
  assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_SHARPEN, 0);
  // Dynamic resolution starts from the scale in use and is not reported.
  engine.post.dynamicResolution = true;
  engine.frame(scene, camera, 48);
  assert.equal(engine.stats.renderScale, 0.6, 'clamped into the tier\'s bounds (low: 0.6–0.85)');
  assert.deepEqual(errors, []);
  engine.destroy();
  assert.deepEqual([...fake.live].map(o => o.kind), []);
});

test('webgl2 output: with MSAA the resolve copies the rendered sub-rectangle only', async () => {
  const { fake, engine, scene, camera } = await start();
  engine.post.renderScale = 0.75;
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  assert.deepEqual(fake.named('blitFramebuffer').map(c => c.slice(1, 9)), [[0, 0, 48, 36, 0, 0, 48, 36]]);
  engine.destroy();
});
