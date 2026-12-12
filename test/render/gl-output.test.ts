// The WebGL 2 output pass (src/render/gl/renderer.ts, shaders/gl/output.glsl.ts): the post uniform block WebGPU's output
// pass reads, the effects WebGL 2 draws (with bloom, auto exposure and depth of field), the colour LUT, and the settings
// it reports as not drawn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, generateLut, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import {
  FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DEBUG_RAMP, FLAG_DITHER, FLAG_DOF, FLAG_GRAIN, FLAG_LUT, FLAG_SHARPEN, FLAG_VIGNETTE, POST_FLOATS,
  PostStruct,
} from '../../src/render/post-settings.ts';
import { TONEMAP_AGX } from '../../src/render/post-tonemap.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { FORWARD_UNITS } from '../../shaders/gl/forward.glsl.ts';
import { bloomFragmentGlsl } from '../../shaders/gl/bloom.glsl.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const P_MODE = f32Index(PostStruct, 'mode'), P_GRADE = f32Index(PostStruct, 'grade'), P_MISC = f32Index(PostStruct, 'misc');
const P_SCENE_UV = f32Index(PostStruct, 'sceneUv'), P_SCENE_SIZE = f32Index(PostStruct, 'sceneSize');
const P_BLOOM = f32Index(PostStruct, 'bloom'), P_EXPOSURE = f32Index(PostStruct, 'exposure'), P_DOF = f32Index(PostStruct, 'dof');

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });

/**
 * An engine and a scene. `effects`: bloom, auto exposure and depth of field loaded with the scene, as a scene created
 * with them on loads them (gl/renderer.ts loadPost), and turned off again, so a test turns them on when it wants.
 */
async function start(tier: 'low' | 'high' = 'high', disable: string[] = [], effects = false) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier, fixedDt: 1 / 60, onError: (m) => errors.push(m), gpu: { disableFeatures: disable } });
  if (effects) Object.assign(engine.post, { bloom: 0.1, autoExposure: true, depthOfField: true });
  const scene = await engine.createScene(content());
  if (effects) Object.assign(engine.post, { bloom: 0, autoExposure: false, depthOfField: false });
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
  // The output program's (linked first; depth of field's prefilter reads the scene on unit 0 as well).
  assert.deepEqual(units.filter(([name]) => name === 'sceneColor' || name === 'lutTex').slice(0, 2), [['sceneColor', 0], ['lutTex', FORWARD_UNITS]]);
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

test('webgl2 output: the post block holds the effects WebGL 2 draws, with none reported on float targets', async () => {
  const { fake, engine, scene, camera, errors } = await start('high', [], true);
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
  assert.equal(u[P_MODE + 1], FLAG_BLOOM | FLAG_SHARPEN | FLAG_VIGNETTE | FLAG_GRAIN | FLAG_DITHER | FLAG_AUTO_EXPOSURE | FLAG_DEBUG_RAMP | FLAG_DOF);
  assert.equal(u[P_MODE], TONEMAP_AGX);
  assert.equal(u[P_MODE + 2], 7, 'the grain seed');
  assert.deepEqual([...f.subarray(P_GRADE + 1, P_GRADE + 3)].map(v => Math.round(v * 100) / 100), [0.4, 0.05]);
  assert.deepEqual(errors, []);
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

test('webgl2 bloom, auto exposure and depth of field load when first turned on: none at a stock start, then from the frames after', async () => {
  const { fake, engine, scene, camera } = await start();
  const sources = (): string[] => fake.named('shaderSource').map(c => c[2] as string);
  const bloomLinked = (): boolean => sources().includes(bloomFragmentGlsl('first'));
  assert.ok(!bloomLinked(), 'a stock start links no bloom program');
  const programs = fake.named('createProgram').length;
  // The frame that turns bloom on draws without it and starts its load; once loaded, the frames draw it.
  engine.post.bloom = 0.2;
  engine.frame(scene, camera, 0);
  assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_BLOOM, 0);
  for (let i = 0; i < 100 && !bloomLinked(); i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(bloomLinked(), 'bloom linked after its load');
  assert.equal(fake.named('createProgram').length, programs + 4, 'three bloom passes and the meter');
  engine.frame(scene, camera, 16);
  assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_BLOOM, FLAG_BLOOM);
  // A second scene created with bloom on finds it loaded: nothing more to link.
  (await engine.createScene(content())).destroy();
  assert.equal(fake.named('createProgram').length, programs + 4);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 bloom: the chain has WebGPU\'s level sizes, draws down then blends up with the radius, and the output mixes it', async () => {
  const { fake, canvas, engine, scene, camera } = await start('high', [], true);
  const gl = fake.gl;
  engine.frame(scene, camera, 0);
  const bytesBefore = engine.stats.targetBytes;
  engine.post.bloom = 0.2; engine.post.bloomRadius = 0.6;
  fake.calls.length = 0;
  engine.frame(scene, camera, 8);
  // High: divisor 2, up to 6 levels: 64 × 48 → 32 × 24 … 1 × 1 (bloomMipSizes).
  const sizes = [[32, 24], [16, 12], [8, 6], [4, 3], [2, 1], [1, 1]];
  const levels = fake.named('texStorage2D').filter(c => c[3] === gl.RGBA16F && c[4] !== 64);
  assert.deepEqual(levels.map(c => c.slice(4)), sizes);
  const viewports = fake.named('viewport').map(c => c.slice(3));
  const first = viewports.findIndex(v => v[0] === 32 && v[1] === 24);
  assert.deepEqual(viewports.slice(first, first + 11), [...sizes, ...sizes.slice(0, 5).reverse()], 'down 0…5, then up 4…0');
  assert.deepEqual(fake.named('blendFunc').map(c => c.slice(1)), [[gl.CONSTANT_COLOR, gl.ONE_MINUS_CONSTANT_COLOR], [gl.ONE, gl.ONE_MINUS_SRC_ALPHA]]);
  assert.deepEqual(fake.named('blendColor').map(c => c.slice(1)), [[0.6, 0.6, 0.6, 0.6]]);
  assert.equal(fake.named('drawArrays').length, 6 + 5 + 1);
  const { f, u } = postBlock(fake);
  assert.equal(u[P_MODE + 1] & FLAG_BLOOM, FLAG_BLOOM);
  assert.deepEqual([...f.subarray(P_BLOOM, P_BLOOM + 2)].map(v => Math.round(v * 100) / 100), [0.2, 0.6]);
  // Level texels and the two 16-byte exposure states, counted as targets.
  const chain = sizes.reduce((n, [w, h]) => n + w * h * 8, 0);
  assert.equal(engine.stats.targetBytes, bytesBefore + chain + 32);
  // A resize resizes the chain on the next frame; a frame without bloom draws no bloom pass and keeps it.
  canvas.width = 32; canvas.height = 24;
  engine.post.bloom = 0;
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(fake.named('drawArrays').length, 1);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map(o => o.kind), []);
});

test('webgl2 auto exposure: meters the smallest level into the other 1×1 state, snapping the first frame it runs', async () => {
  const { fake, engine, scene, camera, errors } = await start('high', [], true);
  const gl = fake.gl;
  engine.post.autoExposure = true;
  engine.frame(scene, camera, 0);
  assert.equal(postBlock(fake).f[P_EXPOSURE + 3], 1, 'snap');
  const states = fake.named('texStorage2D').filter(c => c[3] === gl.RGBA32F && c[4] === 1);
  assert.deepEqual(states.map(c => c.slice(4)), [[1, 1], [1, 1]]);
  // 32-bit float is not filterable: NEAREST, or the state would be incomplete and read as zero.
  const nearest = fake.named('texParameteri').filter(c => c[2] === gl.TEXTURE_MAG_FILTER && c[3] === gl.NEAREST);
  assert.ok(nearest.length >= 2);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(postBlock(fake).f[P_EXPOSURE + 3], 0, 'adapts');
  // Auto exposure alone: the downsample chain and the metering, no upsample.
  assert.equal(fake.named('drawArrays').length, 6 + 1 + 1);
  assert.deepEqual(fake.named('blendFunc'), []);
  assert.equal(fake.named('viewport').filter(c => c[3] === 1 && c[4] === 1).length, 2, 'the 1 × 1 level and the state');
  assert.deepEqual(errors, []);
  // Each frame reads the state the frame before wrote, and writes the other one.
  const passes: { read: unknown; write: unknown }[] = [];
  for (let frame = 0; frame < 3; frame++) {
    fake.calls.length = 0;
    engine.frame(scene, camera, 32 + frame * 16);
    // The second 1 × 1 viewport: the first is the chain's smallest level.
    const metering = fake.calls.findLastIndex(c => c[0] === 'viewport' && c[3] === 1 && c[4] === 1);
    const draw = fake.calls.findIndex((c, i) => i > metering && c[0] === 'drawArrays');
    const fbo = fake.calls.findLast((c, i) => i < draw && c[0] === 'bindFramebuffer')![2];
    const unit1 = fake.calls.findLastIndex((c, i) => i < draw && c[0] === 'activeTexture' && c[1] === gl.TEXTURE1);
    const read = fake.calls.find((c, i) => i > unit1 && c[0] === 'bindTexture')![2];
    passes.push({ read, write: fbo });
  }
  assert.notEqual(passes[0].write, passes[1].write, 'the target alternates');
  assert.equal(passes[0].write, passes[2].write);
  assert.notEqual(passes[0].read, passes[1].read, 'and so does the state read');
  assert.equal(passes[0].read, passes[2].read);
  engine.destroy();
});

test('webgl2 depth of field: the scene depth blitted to a texture, three half-resolution passes, the output blends the result', async () => {
  const { fake, canvas, engine, scene, camera, errors } = await start('high', [], true);
  const gl = fake.gl;
  const units = fake.named('uniform1i').map(c => [(c[1] as { uniform: string }).uniform, c[2]]);
  assert.deepEqual(units.filter(([name]) => name === 'dofTex' || name === 'sceneDepth' || name === 'tileTex'), [['dofTex', FORWARD_UNITS + 3], ['sceneDepth', 1], ['tileTex', 1]]);
  engine.frame(scene, camera, 0);
  const bytesBefore = engine.stats.targetBytes;
  engine.post.depthOfField = true; engine.post.renderScale = 0.75;
  fake.calls.length = 0;
  engine.frame(scene, camera, 8);
  // The copy at the scene target's size (high: 64 × 48 at scale 1), then 32 × 24 colour and CoC, 2 × 2 tiles, the result.
  const storage = fake.named('texStorage2D').map(c => [c[3], c[4], c[5]]);
  assert.deepEqual(storage, [[gl.DEPTH_COMPONENT32F, 64, 48], [gl.RGBA16F, 32, 24], [gl.R16F, 2, 2], [gl.RGBA16F, 32, 24]]);
  assert.equal(engine.stats.targetBytes, bytesBefore + 64 * 48 * 4 + 32 * 24 * 8 * 2 + 2 * 2 * 2);
  // Depth is not filterable: the copy reads with texelFetch and NEAREST, or it would be incomplete.
  assert.ok(fake.named('texParameteri').some(c => c[2] === gl.TEXTURE_MIN_FILTER && c[3] === gl.NEAREST));
  // The MSAA colour resolve, then the depth over the same rendered 48 × 36, nearest.
  assert.deepEqual(fake.named('blitFramebuffer').map(c => c.slice(1)), [
    [0, 0, 48, 36, 0, 0, 48, 36, gl.COLOR_BUFFER_BIT, gl.NEAREST], [0, 0, 48, 36, 0, 0, 48, 36, gl.DEPTH_BUFFER_BIT, gl.NEAREST],
  ]);
  const viewports = fake.named('viewport').map(c => c.slice(3));
  assert.deepEqual(viewports.slice(-4), [[32, 24], [2, 2], [32, 24], [64, 48]], 'prefilter, tiles, gather, then the output');
  assert.equal(fake.named('drawArrays').length, 3 + 1);
  const { f, u } = postBlock(fake);
  assert.equal(u[P_MODE + 1] & FLAG_DOF, FLAG_DOF);
  assert.equal(u[P_MODE + 3], 32, 'the high tier\'s samples');
  assert.ok(f[P_DOF] > 0 && f[P_DOF + 2] >= 1, 'the lens: K and the largest radius');
  // The output binds the result where its dofTex reads it.
  const draw = fake.calls.findLastIndex(c => c[0] === 'drawArrays');
  const unit = fake.calls.findLastIndex((c, i) => i < draw && c[0] === 'activeTexture' && c[1] === gl.TEXTURE0 + FORWARD_UNITS + 3);
  assert.ok(unit > 0 && fake.calls.slice(unit, draw).some(c => c[0] === 'bindTexture'));
  // An orthographic camera has no lens: no passes, and the flag stays clear.
  const ortho = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.5, far: 20 });
  lookAt(ortho, 0, 0, 5, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, ortho, 16);
  assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_DOF, 0);
  assert.equal(fake.named('drawArrays').length, 1);
  // A resize reallocates on the next frame; the copy follows the scene target.
  canvas.width = 32; canvas.height = 24;
  fake.calls.length = 0;
  engine.frame(scene, camera, 24);
  assert.deepEqual(fake.named('texStorage2D').map(c => [c[3], c[4], c[5]]).filter(c => c[0] !== gl.RGBA16F || c[1] !== 32),
    [[gl.DEPTH_COMPONENT32F, 32, 24], [gl.RGBA16F, 16, 12], [gl.R16F, 1, 1], [gl.RGBA16F, 16, 12]]);
  assert.deepEqual(errors, []);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map(o => o.kind), []);
});

test('webgl2 depth of field: off below the high tier as on WebGPU, and reported without EXT_color_buffer_float', async () => {
  const dofPrograms = (fake: FakeGl): number => fake.named('shaderSource').filter(c => (c[2] as string).includes('GOLDEN_ANGLE')).length;
  {
    const { fake, engine, scene, camera, errors } = await start('low');
    assert.equal(dofPrograms(fake), 0);
    engine.post.depthOfField = true;
    engine.frame(scene, camera, 0);
    assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_DOF, 0);
    assert.deepEqual(errors, [], 'the tier turns it off silently, as WebGPU\'s does');
    engine.destroy();
  }
  {
    const { fake, engine, scene, camera, errors } = await start('high', ['EXT_color_buffer_float']);
    assert.equal(dofPrograms(fake), 0);
    engine.post.depthOfField = true;
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    assert.equal(postBlock(fake).u[P_MODE + 1] & FLAG_DOF, 0);
    assert.equal(fake.named('blitFramebuffer').filter(c => c[9] === fake.gl.DEPTH_BUFFER_BIT).length, 0);
    assert.deepEqual(errors, [
      'engine.post: depth of field needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect',
    ]);
    engine.destroy();
  }
});

test('webgl2 bloom without EXT_color_buffer_float: reported once, nothing linked or drawn for it', async () => {
  const { fake, engine, scene, camera, errors } = await start('high', ['EXT_color_buffer_float']);
  assert.equal(fake.named('shaderSource').filter(c => (c[2] as string).includes('down13(')).length, 0);
  engine.post.bloom = 0.2; engine.post.autoExposure = true;
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  engine.frame(scene, camera, 16);
  assert.equal(postBlock(fake).u[P_MODE + 1] & (FLAG_BLOOM | FLAG_AUTO_EXPOSURE), 0);
  assert.equal(fake.named('drawArrays').length, 2, 'the output pass of each frame');
  assert.deepEqual(errors, [
    'engine.post: bloom needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect',
    'engine.post: auto exposure needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect',
  ]);
  assert.equal(engine.stats.gpuErrors, 0, 'a setting the context cannot draw is reported, not counted as a GPU error');
  engine.destroy();
});

test('webgl2 temporal antialiasing without float colour targets: reported once, not drawn, not counted as a GPU error', async () => {
  const { engine, scene, camera, errors } = await start('high', ['EXT_color_buffer_float']);
  assert.equal(engine.caps.taa, false);
  engine.post.taa = true;
  for (let i = 0; i < 3; i++) engine.frame(scene, camera, i * 16);
  assert.deepEqual(errors, ['engine.post: temporal antialiasing needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect']);
  assert.equal(engine.stats.gpuErrors, 0);
  assert.deepEqual(engine.stats.taa, { historyFrames: 0, jitterX: 0, jitterY: 0 });
  engine.destroy();
});

test('webgl2 temporal antialiasing: linked as the scene loads, jittered, resolved into the scene colour, restarted, freed when off', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  assert.equal(engine.caps.taa, true);
  const sources = (): string[] => fake.named('shaderSource').map((c) => c[2] as string);
  assert.ok(!sources().some((t) => t.includes('VelocityParams')), 'nothing of it at a stock start');
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const textures = (): number => [...fake.live].filter((o) => o.kind === 'Texture').length;
  // A scene made with it on: its programs linked as load work.
  engine.post.taa = true;
  const scene = await engine.createScene(content());
  assert.ok(sources().some((t) => t.includes('uniform VelocityParams')) && sources().some((t) => t.includes('TaaParams')));
  const counts: number[] = [], jitters: number[][] = [];
  let now = 0;
  const frame = (): void => {
    fake.calls.length = 0;
    engine.frame(scene, camera, (now += 16));
    counts.push(engine.stats.taa.historyFrames);
    jitters.push([engine.stats.taa.jitterX, engine.stats.taa.jitterY]);
  };
  frame();
  const blits = fake.named('blitFramebuffer');
  assert.ok(blits.some((c) => c[9] === fake.gl.DEPTH_BUFFER_BIT), 'the depth copy');
  assert.ok(blits.filter((c) => c[9] === fake.gl.COLOR_BUFFER_BIT).length >= 1, 'the copy back into the scene colour');
  const withTaa = textures();
  for (let i = 0; i < 3; i++) frame();
  assert.deepEqual(counts, [0, 1, 2, 3]);
  for (const [x, y] of jitters) assert.ok(Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && (x !== 0 || y !== 0));
  assert.notDeepEqual(jitters[0], jitters[1]);
  engine.cut();
  frame();
  assert.equal(counts.at(-1), 0, 'a cut starts afresh');
  // Off: its targets (history ×2, velocity, depth) and the movers' table copies freed, nothing counted; back on: afresh.
  engine.post.taa = false;
  frame();
  assert.equal(counts.at(-1), 0);
  assert.equal(textures(), withTaa - 6);
  engine.post.taa = true;
  frame(); frame();
  assert.deepEqual(counts.slice(-2), [0, 1]);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  assert.deepEqual(errors, []);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing: moving instances draw their velocity, from tables copied before the frame\'s upload', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  engine.post.taa = true;
  const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
  assert.ok(fake.named('shaderSource').some((c) => (c[2] as string).includes('uniform MoversView')), 'the movers\' programs linked as the scene loads');
  const h = scene.spawn(1);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const frame = (x: number, t: number): { draws: number; copiesBeforeUpload: boolean } => {
    fake.calls.length = 0;
    scene.setPosition(h, x, 0, 0);
    engine.frame(scene, camera, t);
    const names = fake.calls.map((c) => c[0] as string);
    const firstUpload = names.indexOf('texSubImage2D'), firstBlit = names.indexOf('blitFramebuffer');
    return { draws: names.filter((n) => n === 'drawElementsInstanced').length, copiesBeforeUpload: firstBlit >= 0 && (firstUpload < 0 || firstBlit < firstUpload) };
  };
  frame(0, 0);
  engine.post.taa = false;
  frame(0, 8);
  const offBytes = engine.stats.targetBytes;
  engine.post.taa = true;
  const on = [frame(0, 16), frame(0.1, 32), frame(0.2, 48)];
  // The first frame starts the history afresh (its velocity is unused) after the renderer's one-off uploads.
  for (const f of on.slice(1)) assert.ok(f.copiesBeforeUpload, 'last frame\'s tables copied before this frame\'s upload');
  engine.post.taa = false;
  const off = frame(0.3, 64);
  assert.equal(on[2].draws, off.draws + 1, `the moving panel drawn again into the velocity: ${on[2].draws} against ${off.draws}`);
  // Turned off, its targets and the tables' copies go: the memory is what it was before it ran.
  assert.equal(engine.stats.targetBytes, offBytes, `${engine.stats.targetBytes} bytes against ${offBytes}`);
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing: a stretched instance draws its velocity with the stretch program, linked with the scene', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  engine.post.taa = true;
  const scene = await engine.createScene({ ...content(), meshes: [panel, panel] }, { stretch: [1] });
  const movers = fake.named('shaderSource').map((c) => c[2] as string).filter((t) => t.includes('uniform MoversView') && t.includes('gl_Position'));
  assert.ok(movers.some((t) => t.includes('#define STRETCH') && !t.includes('#define SKINNED')), 'the static stretch kind linked as the scene loads');
  assert.ok(movers.some((t) => t.includes('#define STRETCH') && t.includes('#define SKINNED')), 'the skinned stretch kind too');
  assert.ok(!movers.some((t) => t.includes('#define MORPH')), 'no morph kind for a scene without morph targets');
  const h = scene.spawn(1);
  scene.setScale(h, 2, 1, 0.5);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const draws = (x: number, t: number): number => {
    fake.calls.length = 0;
    scene.setPosition(h, x, 0, 0);
    engine.frame(scene, camera, t);
    return fake.calls.filter((c) => c[0] === 'drawElementsInstanced').length;
  };
  draws(0, 16);
  const pipelines = engine.stats.pipelines;
  draws(0.1, 32);
  const on = draws(0.2, 48);
  assert.equal(engine.stats.pipelines, pipelines, 'no program linked as the frames draw');
  engine.post.taa = false;
  const off = draws(0.3, 64);
  assert.equal(on, off + 1, `the stretched panel drawn again into the velocity: ${on} against ${off}`);
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing turned on after the scene loaded: no program links inside a frame; a kind it lacks is made after it, its draws skipped until then', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  const scene = await engine.createScene({ ...content(), meshes: [panel, panel] }, { stretch: [1] });
  const h = scene.spawn(1);
  scene.setScale(h, 2, 1, 0.5);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  let now = 0;
  /** One frame: its draws and the programs it linked or handed to the driver. */
  const frame = (): { draws: number; links: number } => {
    fake.calls.length = 0;
    scene.setPosition(h, now / 1000, 0, 0);
    engine.frame(scene, camera, (now += 16));
    return { draws: fake.calls.filter((c) => c[0] === 'drawElementsInstanced').length, links: fake.calls.filter((c) => c[0] === 'linkProgram' || c[0] === 'compileShader').length };
  };
  const tasks = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
  const off = frame().draws;
  // On: its code loads and its programs link between frames (loadPost); the frames draw without it meanwhile.
  engine.post.taa = true;
  let first = frame();
  const jittered = (): boolean => engine.stats.taa.jitterX !== 0 || engine.stats.taa.jitterY !== 0;
  for (let i = 0; i < 50 && !jittered(); i++) { assert.equal(first.links, 0, 'no link inside a frame'); await tasks(1); first = frame(); }
  // Its first frame (jittered): the scene's stretch kinds were never asked for, so they are made after the frame; the
  // stretched panel keeps the camera's motion until they are in.
  assert.ok(jittered(), 'resolving');
  assert.equal(first.links, 0, 'nothing linked by the frame that first draws the scene with it');
  assert.equal(first.draws, off, 'the stretched panel skipped while its program is made');
  const pipelines = engine.stats.pipelines;
  await tasks(3);
  assert.equal(engine.stats.pipelines, pipelines, 'stats.pipelines is written by frames');
  const later = [frame(), frame()];
  assert.ok(later.every((f) => f.links === 0));
  assert.equal(engine.stats.pipelines, pipelines + 2, 'the static and skinned stretch kinds linked between frames');
  assert.equal(later[1].draws, off + 1, `the stretched panel drawn into the velocity once its program is in: ${later[1].draws} against ${off}`);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  assert.deepEqual(errors, []);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing: an engine destroyed while its programs compile makes nothing more and reports nothing', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const errors: string[] = [];
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  const scene = await engine.createScene(content());
  const camera = engine.createCamera();
  // The driver still compiling: KHR_parallel_shader_compile's COMPLETION_STATUS_KHR answers false until `done`.
  let done = false, asked = 0;
  const gl = fake.gl as unknown as { getProgramParameter(p: unknown, name: number): unknown };
  const answer = gl.getProgramParameter.bind(gl);
  gl.getProgramParameter = (p, name) => {
    if (name === 0x91b1 && !done) { asked++; return false; }
    return answer(p, name);
  };
  engine.post.taa = true;
  engine.frame(scene, camera, 16);
  for (let i = 0; i < 100 && asked === 0; i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(asked > 0, 'its programs are compiling');
  const samplers = fake.created.Sampler ?? 0, buffers = fake.created.Buffer ?? 0;
  scene.destroy();
  engine.destroy();
  done = true;
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2));
  assert.deepEqual(errors, [], 'nothing reported after the engine is gone');
  assert.deepEqual([fake.created.Sampler ?? 0, fake.created.Buffer ?? 0], [samplers, buffers], 'no sampler or uniform buffer made after');
  assert.deepEqual([...fake.live].filter((o) => o.kind === 'Program' || o.kind === 'Shader'), [], 'its started programs dropped');
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing: a run of statics only is not drawn again; one shared with a game instance is', async () => {
  const draws = async (spawn: boolean, mergeStatics: boolean): Promise<{ on: number; off: number }> => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const canvas = new FakeCanvas(fake.gl, 64, 48);
    const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
    engine.post.taa = true;
    const scene = await engine.createScene(content(), { mergeStatics });
    // The game's instance of the static's mesh and material: the two share one instanced run.
    const h = spawn ? scene.spawn(0) : 0;
    const camera = engine.createCamera();
    const count = (x: number, t: number): number => {
      fake.calls.length = 0;
      if (spawn) scene.setPosition(h, x, 0, 0);
      lookAt(camera, x, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, t);
      return fake.calls.filter((c) => c[0] === 'drawElementsInstanced').length;
    };
    count(0, 16); count(0.1, 32);
    const on = count(0.2, 48);
    engine.post.taa = false;
    const off = count(0.3, 64);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    return { on, off };
  };
  for (const merge of [true, false]) {
    const still = await draws(false, merge);
    assert.equal(still.on, still.off, `the static (${merge ? 'merged' : 'instanced'}) moves with the camera only: ${still.on} draws against ${still.off}`);
  }
  const shared = await draws(true, false);
  assert.equal(shared.off, 1, 'the static and the game instance draw as one run');
  assert.equal(shared.on, shared.off + 1, `the shared run drawn again: ${shared.on} against ${shared.off}`);
});
