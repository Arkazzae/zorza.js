// Lit surfaces on the WebGL 2 renderer (src/render/gl), on a call-recording context (test/gpu/fake-gl.ts): the
// ambient cube made on the CPU against the WebGPU pass's arithmetic, the light table and the frame words a lit frame
// writes, the samplers of the lit programs, and what a lit scene still refuses. The shading itself is compared with
// WebGPU's in a browser (viewer scene=compat-lit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createAmbientState, updateAmbient, type Ambient } from '../../src/render/environment.ts';
import { ambientTexel } from '../../src/render/gl/environment.ts';
import { AMBIENT_TEXEL_WGSL, FACE_BASIS } from '../../shaders/ambient.wgsl.ts';
import { ENV_MIPS, IRRADIANCE_SIZE, studioIrradianceTexels } from '../../src/render/environment.ts';
import { F_COUNTS, F_DIRECTIONAL, F_EXPOSURE, F_TIME, FrameStruct } from '../../src/render/material-layout.ts';
import { FORWARD_SAMPLERS, UNIT_CLEARCOAT, UNIT_CLEARCOAT_ROUGHNESS, UNIT_THICKNESS, UNIT_TRANSMISSION } from '../../shaders/gl/forward.glsl.ts';
import { forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import { FEATURE_COLORS, FEATURE_STRETCH, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM } from '../../src/render/materials.ts';
import { toHalf } from '../../src/gpu/resources.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { fromHalf } from './cube-sampler.ts';
import { translateWgsl } from './wgsl-vector.ts';

const f32 = Math.fround;
type Vec = { x: number; y: number; z: number; w?: number };
const vec4 = (a: ArrayLike<number>, o: number): Vec => ({ x: f32(a[o]), y: f32(a[o + 1]), z: f32(a[o + 2]), w: f32(a[o + 3]) });
const wgsl = translateWgsl(AMBIENT_TEXEL_WGSL, ['ambientTexel']) as unknown as { ambientTexel: (d: Vec, env: Vec, sky: Vec, ground: Vec, up: Vec) => Vec };
const noReport = (message: string): void => { throw new Error(`unexpected report: ${message}`); };

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
});

function litContent(normalUsage: 'normal' | 'color' = 'normal'): SceneContent {
  return {
    meshes: [panel],
    textures: [
      { name: 'albedo', usage: 'color', colorSpace: 'srgb', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } },
      { name: 'bumps', usage: normalUsage, colorSpace: normalUsage === 'color' ? 'srgb' : 'linear', image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } },
      { name: 'orm', usage: 'orm', colorSpace: 'linear', image: { width: 2, height: 2, data: new Uint8Array(16).fill(255) } },
    ],
    materials: [{ name: 'painted metal', colorTexture: 0, normalTexture: 1, ormTexture: 2, metallic: 1, roughness: 0.4 }],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
    lights: [
      { kind: 'directional', direction: [0, -1, -1], intensity: 2 },
      { kind: 'point', position: [0, 1, 2], range: 6, intensity: 10, layer: 1 },
      { kind: 'spot', position: [1, 2, 2], direction: [0, -1, -1], range: 8, innerAngle: 0.2, outerAngle: 0.5 },
    ],
  };
}

async function start(): Promise<{ fake: FakeGl; engine: Awaited<ReturnType<typeof createEngine>>; errors: string[] }> {
  const errors: string[] = [];
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: (m) => errors.push(m) });
  return { fake, engine, errors };
}

/** The frame block as the last frame uploaded it (the renderer reuses one array; the post block is the other upload). */
function frameWords(fake: FakeGl): { f: Float32Array; u: Uint32Array } {
  const upload = fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && c[5] === FrameStruct.size >> 2).at(-1)!;
  const f = upload[3] as Float32Array;
  return { f, u: new Uint32Array(f.buffer) };
}

/** The ambient cube's face uploads: texSubImage2D into a cube face at 16², level 0. */
const ambientUploads = (fake: FakeGl) => fake.named('texSubImage2D').filter(c => c[2] === 0 && c[5] === IRRADIANCE_SIZE
  && (c[1] as number) >= fake.gl.TEXTURE_CUBE_MAP_POSITIVE_X && (c[1] as number) <= fake.gl.TEXTURE_CUBE_MAP_NEGATIVE_Z);

test('the CPU ambient texel is the WGSL ambientTexel (translated) to the bit, on the parameters updateAmbient writes', () => {
  const state = createAmbientState();
  let seed = 11;
  const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const out = new Float32Array(3);
  for (let i = 0; i < 2000; i++) {
    const a: Ambient = {
      sky: Float64Array.from([rand() * 2, rand() * 2, rand() * 2]), ground: Float64Array.from([rand(), rand(), rand()]),
      intensity: rand() * 5, direction: Float64Array.from([rand() - 0.5, rand() - 0.5, rand() - 0.5]),
    };
    updateAmbient(state, a, i % 3 === 0 ? 0 : rand() * 2, i, noReport);
    const z = rand() * 2 - 1, phi = rand() * 2 * Math.PI, r = Math.sqrt(1 - z * z);
    const d = { x: f32(r * Math.cos(phi)), y: f32(r * Math.sin(phi)), z: f32(z) };
    const env = { x: f32(rand()), y: f32(rand()), z: f32(rand()) };
    ambientTexel(out, 0, state.data, d.x, d.y, d.z, env.x, env.y, env.z);
    const want = wgsl.ambientTexel(d, env, vec4(state.data, 0), vec4(state.data, 4), vec4(state.data, 8));
    assert.deepEqual([...out], [want.x, want.y, want.z]);
  }
});

test('webgl2: the ambient cube is the WebGPU pass\'s texels (the studio irradiance + the hemisphere), made on lit frames that change it only', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(litContent(), { ambient: { intensity: 0.8, sky: [0.6, 0.7, 1], ground: [0.3, 0.2, 0.1] } });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const faces = ambientUploads(fake);
  assert.equal(faces.length, 6, 'one upload per face on the first lit frame');
  assert.equal(frameWords(fake).f[F_TIME + 3], 1, 'time.w: the cube holds light');

  // The pass's texel at every texel centre: its face-table direction in single precision, the irradiance texel it
  // reads (nearest, the same size), the parameters it was given, stored as half floats.
  const state = createAmbientState();
  updateAmbient(state, scene.ambient, scene.envIntensity, 0, noReport);
  const irradiance = studioIrradianceTexels(), S = IRRADIANCE_SIZE;
  let worst = 0;
  for (let f = 0; f < 6; f++) {
    const call = faces[f], data = call[9] as Uint16Array, at = call[10] as number;
    assert.equal(call[1], fake.gl.TEXTURE_CUBE_MAP_POSITIVE_X + f);
    const [m, s, t] = FACE_BASIS[f];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = (f * S + y) * S + x;
        const sc = f32(f32((x + 0.5) / S) * 2 - 1), tc = f32(f32((y + 0.5) / S) * 2 - 1);
        const v = [0, 1, 2].map((k) => f32(f32(m[k] + f32(sc * s[k])) + f32(tc * t[k])));
        const l = f32(Math.sqrt(f32(f32(f32(v[0] * v[0]) + f32(v[1] * v[1])) + f32(v[2] * v[2]))));
        const d = { x: f32(v[0] / l), y: f32(v[1] / l), z: f32(v[2] / l) };
        const env = { x: fromHalf(irradiance[i * 4]), y: fromHalf(irradiance[i * 4 + 1]), z: fromHalf(irradiance[i * 4 + 2]) };
        const want = wgsl.ambientTexel(d, env, vec4(state.data, 0), vec4(state.data, 4), vec4(state.data, 8));
        const o = at + (y * S + x) * 4;
        [want.x, want.y, want.z].forEach((w, c) => {
          const got = fromHalf(data[o + c]), half = fromHalf(toHalf(w));
          worst = Math.max(worst, Math.abs(got - half) / Math.max(half, 1e-4));
        });
        assert.equal(fromHalf(data[o + 3]), 1);
      }
    }
  }
  // The directions differ in their last bits (cubeDirection in double precision): at most one half-float step.
  assert.ok(worst <= 2 ** -10, `worst relative difference ${worst}`);

  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(ambientUploads(fake).length, 0, 'an unchanged frame uploads nothing');
  scene.ambient.intensity = 0.4;
  engine.frame(scene, camera, 32);
  assert.equal(ambientUploads(fake).length, 6, 'a changed record remakes the cube');
  fake.calls.length = 0;
  scene.ambient.intensity = 0;
  scene.envIntensity = 0;
  engine.frame(scene, camera, 48);
  assert.equal(ambientUploads(fake).length, 0, 'a black cube is not made');
  assert.equal(frameWords(fake).f[F_TIME + 3], 0, 'time.w 0: the programs skip both lookups');
  engine.destroy();
});

test('webgl2: a lit frame writes the light count, the directional list and the studio\'s last level, and uploads moved lights only', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(litContent());
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  engine.frame(scene, camera, 0);
  const { f, u } = frameWords(fake);
  assert.equal(u[F_COUNTS], 3);
  assert.deepEqual([...u.subarray(F_DIRECTIONAL, F_DIRECTIONAL + 2)], [1, 0], 'one directional light, light 0');
  assert.equal(f[F_EXPOSURE + 2], ENV_MIPS - 1);
  engine.frame(scene, camera, 16);
  const still = engine.stats.uploadBytes;
  scene.lights[1].position.set(0, 2, 2);
  engine.frame(scene, camera, 32);
  assert.equal(engine.stats.uploadBytes - still, 64, 'one light record: 4 texels of 16 B');
  scene.addLight({ kind: 'directional', direction: [1, -1, 0] });
  engine.frame(scene, camera, 48);
  assert.equal(frameWords(fake).u[F_COUNTS], 4);
  assert.deepEqual([...frameWords(fake).u.subarray(F_DIRECTIONAL, F_DIRECTIONAL + 3)], [2, 0, 3]);
  assert.equal(engine.stats.lights, 4);
  scene.lights[1].remove();
  engine.frame(scene, camera, 64);
  assert.equal(frameWords(fake).u[F_COUNTS], 4, 'the last directional light still uses slot 3');
  assert.equal(engine.stats.lights, 3);
  engine.destroy();
});

test('webgl2: a lit program samples its normal and ORM textures through units of their own; every sampler it declares has its unit', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(litContent());
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  const lit = sources.find(s => s.includes('#define MAP_NORMAL') && s.includes('fragColor'));
  assert.ok(lit !== undefined, 'a program with the normal map');
  assert.ok(lit.includes('#define MAP_ORM') && !lit.includes('#define UNLIT') && lit.includes('uniform samplerCube envCube'));
  const units = new Map<string, number>();
  for (const c of fake.named('uniform1i')) units.set((c[1] as { uniform: string }).uniform, c[2] as number);
  for (const [name, unit] of FORWARD_SAMPLERS) assert.equal(units.get(name), unit, name);
  // No two samplers share a unit, but a coat's strength and roughness maps, which take the glass maps' (a coat is never
  // glass, and each material group binds its own maps again).
  const own = FORWARD_SAMPLERS.filter(([name]) => name !== 'clearcoatTex' && name !== 'clearcoatRoughnessTex');
  assert.equal(new Set(own.map(([, unit]) => unit)).size, own.length, 'no two samplers share a unit');
  assert.equal(UNIT_CLEARCOAT, UNIT_TRANSMISSION);
  assert.equal(UNIT_CLEARCOAT_ROUGHNESS, UNIT_THICKNESS);
  fake.calls.length = 0;
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  engine.frame(scene, camera, 0);
  const bound = fake.named('bindSampler').map(c => c[1]);
  for (const name of ['normalTex', 'ormTex', 'envCube', 'ambientCube']) {
    assert.ok(bound.includes(FORWARD_SAMPLERS.find(([n]) => n === name)![1]), `${name}'s unit gets a sampler`);
  }
  engine.destroy();
});

test('webgl2: a texture in a slot its format does not fit fails at load, as on WebGPU', async () => {
  const { engine } = await start();
  await assert.rejects(engine.createScene(litContent('color')), /texture bumps \(color, rgba8unorm-srgb\) cannot be used as normal \(rg8unorm\)/);
  engine.destroy();
});

test('webgl2: the program of a word: an unlit one samples its base colour only; the key tells every choice apart', () => {
  const all = TEX_BASE | TEX_NORMAL | TEX_ORM | TEX_EMISSIVE | UVX_NORMAL | UVX_ORM | UVX_EMISSIVE;
  const unlit = optionsOf(all | UNLIT, 0, 0);
  assert.deepEqual(
    [unlit.mapBase, unlit.mapNormal, unlit.mapOrm, unlit.mapEmissive, unlit.uvxNormal, unlit.uvxOrm, unlit.uvxEmissive],
    [true, false, false, false, false, false, false],
  );
  const lit = optionsOf(all, 1, 2);
  assert.deepEqual([lit.skinned, lit.alpha, lit.mapNormal, lit.uvxEmissive], [true, 2, true, true]);
  // A placement bit without its texture samples nothing at a placement.
  assert.equal(optionsOf(TEX_BASE | UVX_NORMAL, 0, 0).uvxNormal, false);
  const keys = new Set<number>();
  const bits = [TEX_BASE, TEX_NORMAL, TEX_ORM, TEX_EMISSIVE, UNLIT, FEATURE_COLORS, FEATURE_STRETCH];
  for (let mask = 0; mask < 1 << bits.length; mask++) {
    let word = 0;
    bits.forEach((b, i) => { if (mask & (1 << i)) word |= b; });
    for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) keys.add(forwardKey(optionsOf(word, layout, alpha)));
  }
  // Unlit words collapse their normal, ORM and emissive bits: 2⁴ fewer texture sets among them, nothing else.
  const lit6 = 2 ** 6, unlit3 = 2 ** 3;
  assert.equal(keys.size, (lit6 + unlit3) * 6);
});

test('webgl2 without EXT_color_buffer_float: the 8-bit target holds c / (1 + max c), its clear colour too, and the output pass is told to restore it', async () => {
  for (const disabled of [false, true]) {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const canvas = new FakeCanvas(fake.gl, 64, 48);
    const engine = await createEngine(canvas.canvas, { backend: 'webgl2', gpu: { disableFeatures: disabled ? ['EXT_color_buffer_float'] : [] } });
    assert.equal(engine.stats.colorFormat, disabled ? 'rgba8unorm-srgb' : 'rgba16float');
    const scene = await engine.createScene(litContent());
    scene.clearColor.set([3, 1, 0.5]);
    const fragment = fake.named('shaderSource').map(c => c[2] as string).filter(s => s.includes('fragColor') && s.includes('MaterialParams'));
    assert.ok(fragment.length > 0);
    for (const s of fragment) assert.equal(s.includes('#define RANGE_COMPRESSED'), disabled);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const color = fake.named('clearBufferfv').find(c => c[1] === fake.gl.COLOR)![3] as Float32Array;
    assert.deepEqual([...color], disabled ? [0.75, 0.25, 0.125, 1] : [3, 1, 0.5, 1]);
    const output = fake.named('shaderSource').map(c => c[2] as string).filter(s => s.includes('uniform highp sampler3D lutTex;'));
    assert.equal(output.length, 1);
    assert.equal(output[0].includes('#define RANGE_COMPRESSED'), disabled);
    engine.destroy();
  }
});
