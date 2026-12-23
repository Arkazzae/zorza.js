// Custom environments on WebGL 2 (src/render/gl/environment-bake.ts, gl/environments.ts): the GLSL twins of the bake
// shaders, the passes a bake runs (the source and radiance cube with mips, the specular cube's levels prefiltered face
// by face, the irradiance read back for the CPU ambient cube, one BRDF table for the engine), and an environment's
// life: used by scenes, bound for their frames, destroyed once none uses it. Without EXT_color_buffer_float nothing
// can be baked, and createEnvironment says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { F_EXPOSURE, F_POST, FrameStruct } from '../../src/render/material-layout.ts';
import { ENV_GRID_SIZE as WGSL_GRID } from '../../shaders/environment.wgsl.ts';
import { ENV_GRID_SIZE, ENVIRONMENT_PREFILTER_GLSL, ENVIRONMENT_VERTEX_GLSL } from '../../shaders/gl/environment.glsl.ts';
import { UNIT_ENV_BRDF, UNIT_ENVIRONMENT } from '../../shaders/gl/forward.glsl.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

/** The GLSL radicalInverse's bit steps, in JavaScript. */
function radicalInverse(i: number): number {
  let b = ((i << 16) | (i >>> 16)) >>> 0;
  b = (((b & 0x55555555) << 1) | ((b & 0xaaaaaaaa) >>> 1)) >>> 0;
  b = (((b & 0x33333333) << 2) | ((b & 0xcccccccc) >>> 2)) >>> 0;
  b = (((b & 0x0f0f0f0f) << 4) | ((b & 0xf0f0f0f0) >>> 4)) >>> 0;
  b = (((b & 0x00ff00ff) << 8) | ((b & 0xff00ff00) >>> 8)) >>> 0;
  return b * 2.3283064365386963e-10;
}

test('webgl2 environment text: the grid and the face rows are WebGPU\'s, and radicalInverse is reverseBits · 2^−32', () => {
  assert.equal(ENV_GRID_SIZE, WGSL_GRID);
  // Rows of a face from NDC y −1, so its memory rows are those the WebGPU pass writes.
  assert.ok(ENVIRONMENT_VERTEX_GLSL.includes('gl_Position = vec4(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0, 0.0, 1.0);'));
  assert.ok(ENVIRONMENT_PREFILTER_GLSL.includes('sum += weight * textureLod(sourceCube, sampleDirection.xyz, params.z).rgb;'));
  const reverse = (i: number): number => { let r = 0; for (let k = 0; k < 32; k++) r = (r * 2) + ((i >>> k) & 1); return r; };
  for (const i of [0, 1, 2, 3, 5, 511, 1024, 2047, 0x12345678, 0xffffffff]) assert.equal(radicalInverse(i), reverse(i >>> 0) * 2.3283064365386963e-10, `i = ${i}`);
});

async function start(extensions: string[]) {
  const fake = createFakeGl({ extensions });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  return { fake, engine };
}

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const panorama = { width: 8, height: 4, data: new Float32Array(8 * 4 * 3).fill(0.5) };
const liveTextures = (fake: FakeGl) => [...fake.live].filter(o => o.kind === 'Texture').length;

test('webgl2 environment: a bake\'s passes, the scene that uses it, its frames, and its life', async () => {
  const { fake, engine } = await start(['EXT_color_buffer_float']);
  const gl = fake.gl;
  const before = liveTextures(fake);
  fake.calls.length = 0;
  const env = await engine.createEnvironment(panorama, { size: 32 });
  assert.equal(env.size, 32);
  // Specular cube 32 → 8 (3 levels): level 0 copied face by face, levels 1 and 2 prefiltered, the irradiance once.
  const cubes = fake.named('texStorage2D').filter(c => c[1] === gl.TEXTURE_CUBE_MAP).map(c => [c[2], c[4]]);
  assert.deepEqual(cubes, [[6, 32], [3, 32], [1, 16]], 'radiance (every mip), specular, irradiance');
  assert.equal(fake.named('copyTexSubImage2D').length, 6);
  const draws = fake.named('drawArrays').length;
  assert.equal(draws, 1 + 6 + 2 * 6 + 6, 'the BRDF table, the reprojection, two specular levels and the irradiance');
  assert.equal(fake.named('readPixels').length, 6, 'the irradiance read back, a face at a time');
  // Kept: the BRDF table, the grid's directions, the specular and irradiance cubes; the scratch ones are gone.
  assert.equal(liveTextures(fake) - before, 4);

  const sources = fake.named('shaderSource').length;
  // The scene holds it from the call on, though its build first loads the scene's code.
  const pending = engine.createScene({ meshes: [panel], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] }, { environment: env });
  assert.throws(() => env.destroy(), (e: unknown) => e instanceof EngineError && /a live or loading scene uses it/.test(e.message));
  const scene = await pending;
  // Its lit programs are their own: the studio's text, and pixels, stay as they were.
  const texts = fake.named('shaderSource').slice(sources).map(c => c[2] as string).filter(t => t.includes('#define ALPHA'));
  assert.ok(texts.some(t => t.includes('#define CUSTOM_ENV')));
  const studioScene = await engine.createScene({ meshes: [panel], materials: [{ name: 'm2', roughness: 0.5 }], statics: [{ mesh: 0 }] });
  assert.notEqual(studioScene.internal.dynamic, scene.internal.dynamic);
  // The studio scene's programs leave the custom environment out (CUSTOM_ENV not defined, so its code is compiled out).
  const studioTexts = fake.named('shaderSource').slice(sources).map(c => c[2] as string).filter(t => t.includes('#define ALPHA') && t.includes('roughness'));
  assert.ok(studioTexts.some(t => !t.includes('#define CUSTOM_ENV')));
  studioScene.destroy();
  assert.throws(() => env.destroy(), (e: unknown) => e instanceof EngineError && /a live or loading scene uses it/.test(e.message));
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const frame = fake.named('bufferSubData').filter(c => c[1] === gl.UNIFORM_BUFFER && c[5] === FrameStruct.size >> 2).at(-1)![3] as Float32Array;
  assert.equal(frame[F_POST + 3], 1, 'frame.post.w: a custom environment');
  assert.equal(frame[F_EXPOSURE + 2], 2, 'its last level');
  const bound = (unit: number) => fake.calls.some((c, i) => c[0] === 'activeTexture' && c[1] === gl.TEXTURE0 + unit && fake.calls[i + 1]?.[0] === 'bindTexture');
  assert.ok(bound(UNIT_ENVIRONMENT) && bound(UNIT_ENV_BRDF));
  scene.destroy();
  const withEnvironment = liveTextures(fake);
  env.destroy();
  assert.equal(env.destroyed, true);
  assert.equal(withEnvironment - liveTextures(fake), 2, 'its two cubes; the engine keeps its BRDF table and grid');
  engine.destroy();
  assert.equal(liveTextures(fake), 0);
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 environment: without EXT_color_buffer_float nothing is baked, and createEnvironment says why', async () => {
  const { fake, engine } = await start([]);
  await assert.rejects(engine.createEnvironment(panorama), (e: unknown) => e instanceof EngineError && /EXT_color_buffer_float/.test(e.message));
  assert.equal(fake.named('drawArrays').length, 0);
  engine.destroy();
});
