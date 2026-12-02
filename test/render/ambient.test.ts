// The hemisphere ambient light and the scene's ambient cube (ARCHITECTURE §23, piece A1): the pass's face table
// against cubeDirection; its texel arithmetic (the WGSL, translated) against three.js's formula; the hemisphere stored
// at 16² and read back with seamless bilinear filtering against the formula; the environment's irradiance cube against
// exact references; the cube made only on frames that change what it holds (passes counted on the fake WebGPU), in
// its place among the frame's passes and timed; the frame word that skips both lookups; validation of the record at
// load and at run time; no allocation per frame; teardown to the byte; the pipeline compiled with the engine.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import ambientWgsl, { AMBIENT_TEXEL_WGSL, FACE_BASIS } from '../../shaders/ambient.wgsl.ts';
import forwardWgsl from '../../shaders/forward.wgsl.ts';
import {
  buildEnvironmentData, cubeDirection, irradianceData, studioRadiance, texelSolidAngle, IRRADIANCE_SIZE, type RadianceFn,
} from '../../src/render/environment.ts';
import {
  AMBIENT_PASS_LABELS, AMBIENT_SIZE, AMBIENT_UNIFORM_FLOATS, createAmbient, createAmbientCube, encodeAmbient, prepareAmbient, type Ambient,
  type AmbientCube, type AmbientPass,
} from '../../src/render/ambient.ts';
import { createMemory, toHalf } from '../../src/gpu/resources.ts';
import { F_EXPOSURE, F_TIME } from '../../src/render/frame-uniforms.ts';
import { PASS_AMBIENT } from '../../src/render/post-chain.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/render/content-types.ts';
import { countingDevice, installFakeWebGpu, type FakeWebGpu } from './fakes.ts';
import { translateWgsl } from './wgsl-vector.ts';
import { fibonacci, fromHalf, sampleCube, type CubeLevel } from './cube-sampler.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const f32 = Math.fround;
/** A reporter for unit tests that never expect a bad record. */
const noReport = (message: string): void => { throw new Error(`unexpected report: ${message}`); };
type Vec = { x: number; y: number; z: number; w?: number };
const vec3 = (a: ArrayLike<number>, o = 0): Vec => ({ x: f32(a[o]), y: f32(a[o + 1]), z: f32(a[o + 2]) });
const vec4 = (a: ArrayLike<number>, o: number): Vec => ({ x: f32(a[o]), y: f32(a[o + 1]), z: f32(a[o + 2]), w: f32(a[o + 3]) });
const { ambientTexel } = translateWgsl(AMBIENT_TEXEL_WGSL, ['ambientTexel']) as unknown as { ambientTexel: (d: Vec, env: Vec, sky: Vec, ground: Vec, up: Vec) => Vec };

/** A cube on a counting device, with stand-ins for the engine's pipeline: enough for prepareAmbient and encodeAmbient. */
function standaloneCube(): { cube: AmbientCube; device: GPUDevice; counts: ReturnType<typeof countingDevice>['counts'] } {
  const { device, counts } = countingDevice();
  const pass = { pipeline: {}, layout: {}, sampler: {} } as unknown as AmbientPass;
  return { cube: createAmbientCube(device, createMemory(), pass, {} as GPUTextureView, undefined), device, counts };
}

/** three.js's hemisphere, E/π in double precision: intensity/π × mix(ground, sky, ½·(n·d̂) + ½). */
function hemisphere(out: Float64Array, a: { sky: ArrayLike<number>; ground: ArrayLike<number>; intensity: number; direction: ArrayLike<number> }, n: ArrayLike<number>): Float64Array {
  const d = a.direction, l = Math.hypot(d[0], d[1], d[2]);
  const w = 0.5 * (n[0] * d[0] + n[1] * d[1] + n[2] * d[2]) / l + 0.5;
  for (let c = 0; c < 3; c++) out[c] = (a.intensity / Math.PI) * (a.ground[c] * (1 - w) + a.sky[c] * w);
  return out;
}

/**
 * The cube the pass makes, on the CPU: at each texel the pass's direction (the face table in single precision,
 * normalised), the translated ambientTexel with the uniform prepareAmbient wrote and `env` (the irradiance texel),
 * stored as half floats as the rgba16float target does.
 */
function cubeFromPass(data: Float32Array, env: Float64Array | null): CubeLevel {
  const S = AMBIENT_SIZE, out = new Float64Array(S * S * 6 * 3);
  const sky = vec4(data, 0), ground = vec4(data, 4), up = vec4(data, 8);
  for (let f = 0, o = 0; f < 6; f++) {
    const [m, s, t] = FACE_BASIS[f];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++, o += 3) {
        const sc = f32(f32((x + 0.5) / S) * 2 - 1), tc = f32(f32((y + 0.5) / S) * 2 - 1);
        const v = [0, 1, 2].map((k) => f32(f32(m[k] + f32(sc * s[k])) + f32(tc * t[k])));
        const l = f32(Math.sqrt(f32(f32(f32(v[0] * v[0]) + f32(v[1] * v[1])) + f32(v[2] * v[2]))));
        const d = { x: f32(v[0] / l), y: f32(v[1] / l), z: f32(v[2] / l) };
        const e = env === null ? { x: 0, y: 0, z: 0 } : vec3(env, o);
        const r = ambientTexel(d, e, sky, ground, up);
        out[o] = fromHalf(toHalf(r.x)); out[o + 1] = fromHalf(toHalf(r.y)); out[o + 2] = fromHalf(toHalf(r.z));
      }
    }
  }
  return { size: S, data: out };
}

// ---- the pass's arithmetic ----

test('the pass\'s face table is cubeDirection at the corners, edges and centre of every face, and the WGSL is made from it', () => {
  const d = new Float64Array(3);
  for (let f = 0; f < 6; f++) {
    const [m, s, t] = FACE_BASIS[f];
    for (const sc of [-1, -0.5, 0, 0.3, 1]) {
      for (const tc of [-1, 0.25, 0, 1]) {
        cubeDirection(d, f, sc, tc);
        const v = [0, 1, 2].map((k) => m[k] + sc * s[k] + tc * t[k]), l = Math.hypot(v[0], v[1], v[2]);
        for (let k = 0; k < 3; k++) assert.ok(Math.abs(v[k] / l - d[k]) < 1e-12, `face ${f} (${sc}, ${tc})`);
      }
    }
  }
  const arrays = [...ambientWgsl.matchAll(/var (major|s|t) = array<vec3f, 6>\((.*)\);/g)];
  assert.deepEqual(arrays.map((a) => a[1]), ['major', 's', 't']);
  arrays.forEach((a, k) => {
    const vs = [...a[2].matchAll(/vec3f\(([^)]*)\)/g)].map((v) => v[1].split(',').map(Number));
    assert.deepEqual(vs, FACE_BASIS.map((f) => [...f[k]]));
  });
  // The vertex stage hands the face's direction at the triangle's corners; the fragment stage only normalises it.
  assert.match(ambientWgsl, /o\.dir = faceDirection\(face, p\.x \* 2\.0 - 1\.0, p\.y \* 2\.0 - 1\.0\);/);
  assert.match(ambientWgsl, /let d = normalize\(in\.dir\);/);
});

test('the texel (the WGSL, translated) is envIntensity × the irradiance + three.js\'s hemisphere E/π, in single precision', () => {
  const { cube, device } = standaloneCube();
  let seed = 7;
  const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const e = new Float64Array(3), d = new Float64Array(3);
  let worst = 0;
  for (let i = 0; i < 2000; i++) {
    const a: Ambient = {
      sky: Float64Array.from([rand() * 2, rand() * 2, rand() * 2]), ground: Float64Array.from([rand(), rand(), rand()]),
      intensity: rand() * 5, direction: Float64Array.from([rand() - 0.5, rand() - 0.5, rand() - 0.5]),
    };
    const envIntensity = i % 3 === 0 ? 0 : rand() * 2;
    prepareAmbient(device, cube, a, envIntensity, 0, noReport);
    const z = rand() * 2 - 1, phi = rand() * 2 * Math.PI, r = Math.sqrt(1 - z * z);
    d[0] = r * Math.cos(phi); d[1] = r * Math.sin(phi); d[2] = z;
    const env = [rand(), rand(), rand()];
    const got = ambientTexel(vec3(d), vec3(env), vec4(cube.data, 0), vec4(cube.data, 4), vec4(cube.data, 8));
    hemisphere(e, a, d);
    const want = [0, 1, 2].map((c) => envIntensity * env[c] + e[c]);
    [got.x, got.y, got.z].forEach((g, c) => { worst = Math.max(worst, Math.abs(g - want[c]) / Math.max(want[c], 1e-3)); });
  }
  assert.ok(worst < 4e-6, `worst relative difference ${worst}`);
});

test('the hemisphere stored at 16² and read with seamless bilinear filtering is within 1.2 % of the formula (§23: 1.1 % at worst)', () => {
  const { cube, device } = standaloneCube();
  const normals = fibonacci(4000), n = normals.length / 3;
  const got = new Float64Array(3), want = new Float64Array(3);
  // The prototype's inputs (§23): a tilted direction, so no face is aligned with it.
  const proto: Ambient = { sky: Float64Array.from([0.6, 0.75, 1]), ground: Float64Array.from([0.25, 0.2, 0.15]), intensity: Math.PI, direction: Float64Array.from([0.3, 0.9, 0.2]) };
  prepareAmbient(device, cube, proto, 0, 0, noReport);
  assert.ok(cube.lit && cube.dirty);
  const level = cubeFromPass(cube.data, null);
  let worst = 0, mean = 0;
  for (let i = 0; i < n; i++) {
    const nn = normals.subarray(i * 3, i * 3 + 3);
    sampleCube(level, nn, got);
    hemisphere(want, proto, nn);
    for (let c = 0; c < 3; c++) { const r = Math.abs(got[c] - want[c]) / want[c]; worst = Math.max(worst, r); mean += r / 3; }
  }
  mean /= n;
  assert.ok(worst < 0.012, `worst ${(100 * worst).toFixed(3)} %`);
  assert.ok(mean < 0.001, `mean ${(100 * mean).toFixed(3)} %`);
  // Any hemisphere: the error is a share of the sky–ground difference (with a black ground the relative error at the
  // nadir has no bound), plus the half float's rounding.
  let seed = 3;
  const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let share = 0;
  for (let k = 0; k < 60; k++) {
    const a: Ambient = {
      sky: Float64Array.from([rand() * 3, rand() * 3, rand() * 3]), ground: Float64Array.from([rand(), 0, rand()]),
      intensity: 0.5 + rand() * 4, direction: Float64Array.from([rand() - 0.5, rand() - 0.5, rand() - 0.5]),
    };
    prepareAmbient(device, cube, a, 0, 0, noReport);
    const lv = cubeFromPass(cube.data, null);
    for (let i = 0; i < n; i += 4) {
      const nn = normals.subarray(i * 3, i * 3 + 3);
      sampleCube(lv, nn, got);
      hemisphere(want, a, nn);
      for (let c = 0; c < 3; c++) {
        const span = Math.abs(a.sky[c] - a.ground[c]) * a.intensity / Math.PI;
        const err = Math.abs(got[c] - want[c]) - want[c] * 2 ** -10;
        if (span > 0) share = Math.max(share, err / span);
      }
    }
  }
  assert.ok(share < 0.006, `worst error ${(100 * share).toFixed(3)} % of the sky–ground difference`);
});

// ---- the environment's irradiance cube ----

/** E/π at n, exact over a cube of `size`² point samples of the function (texel centres, exact solid angles). */
function exactIrradiance(radiance: RadianceFn, size: number): (n: ArrayLike<number>, out: Float64Array) => Float64Array {
  const count = size * size * 6, dirs = new Float64Array(count * 3), weighted = new Float64Array(count * 3);
  const d = new Float64Array(3), c = new Float64Array(3);
  for (let f = 0, i = 0; f < 6; f++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++, i++) {
    cubeDirection(d, f, ((x + 0.5) / size) * 2 - 1, ((y + 0.5) / size) * 2 - 1);
    radiance(c, d[0], d[1], d[2]);
    const w = texelSolidAngle(size, x, y);
    dirs.set(d, i * 3);
    weighted[i * 3] = c[0] * w; weighted[i * 3 + 1] = c[1] * w; weighted[i * 3 + 2] = c[2] * w;
  }
  return (n, out) => {
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < count; i++) {
      const cos = n[0] * dirs[i * 3] + n[1] * dirs[i * 3 + 1] + n[2] * dirs[i * 3 + 2];
      if (cos <= 0) continue;
      r += weighted[i * 3] * cos; g += weighted[i * 3 + 1] * cos; b += weighted[i * 3 + 2] * cos;
    }
    out[0] = r / Math.PI; out[1] = g / Math.PI; out[2] = b / Math.PI;
    return out;
  };
}

const lum = (c: ArrayLike<number>): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

test('the irradiance cube: E/π of a uniform and of a linear radiance exactly, the studio within 1.5 % where the 1×1 level is 30 % off', () => {
  // Solid angles: the six faces cover the sphere.
  let total = 0;
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) total += texelSolidAngle(32, x, y);
  assert.ok(Math.abs(6 * total - 4 * Math.PI) < 1e-12);
  const uniform = irradianceData((o) => { o[0] = 2; o[1] = 1; o[2] = 0.5; });
  assert.equal(uniform.length, IRRADIANCE_SIZE * IRRADIANCE_SIZE * 6 * 3);
  for (let i = 0; i < uniform.length; i += 3) {
    assert.ok(Math.abs(uniform[i] - 2) < 2e-4 && Math.abs(uniform[i + 1] - 1) < 1e-4 && Math.abs(uniform[i + 2] - 0.5) < 5e-5, `texel ${i / 3}`);
  }
  // L(d) = a + b·(d·u) has E/π(n) = a + ⅔·b·(n·u).
  const u = [0.3, 0.9, 0.2].map((c) => c / Math.hypot(0.3, 0.9, 0.2));
  const linear = irradianceData((o, x, y, z) => { o[0] = o[1] = o[2] = 0.5 + 0.4 * (x * u[0] + y * u[1] + z * u[2]); });
  const d = new Float64Array(3);
  for (let f = 0, o = 0; f < 6; f++) for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++, o += 3) {
    cubeDirection(d, f, ((x + 0.5) / 16) * 2 - 1, ((y + 0.5) / 16) * 2 - 1);
    const want = 0.5 + (2 / 3) * 0.4 * (d[0] * u[0] + d[1] * u[1] + d[2] * u[2]);
    assert.ok(Math.abs(linear[o] - want) / want < 2e-4, `face ${f} (${x}, ${y}): ${linear[o]} against ${want}`);
  }
  // The studio, as the engine uploads it (half floats), read with the sampler, against the exact convolution of a
  // 128² cube of the function; and today's 1×1 level against the same.
  const studio = irradianceData();
  const halves = new Float64Array(studio.length);
  for (let i = 0; i < studio.length; i++) halves[i] = fromHalf(toHalf(studio[i]));
  const cube: CubeLevel = { size: 16, data: halves };
  const old = buildEnvironmentData()[5];
  const one: CubeLevel = { size: 1, data: Float64Array.from({ length: 18 }, (_, i) => fromHalf(old[Math.floor(i / 3) * 4 + (i % 3)])) };
  const exact = exactIrradiance(studioRadiance, 128);
  const normals = fibonacci(600), n = normals.length / 3;
  const e = new Float64Array(3), g = new Float64Array(3), h = new Float64Array(3);
  let worst = 0, mean = 0, oldWorst = 0, oldMean = 0;
  for (let i = 0; i < n; i++) {
    const nn = normals.subarray(i * 3, i * 3 + 3);
    const le = lum(exact(nn, e)), lg = lum(sampleCube(cube, nn, g)), lo = lum(sampleCube(one, nn, h));
    const r = Math.abs(lg - le) / le, ro = Math.abs(lo - le) / le;
    worst = Math.max(worst, r); mean += r / n; oldWorst = Math.max(oldWorst, ro); oldMean += ro / n;
  }
  assert.ok(mean < 0.004 && worst < 0.015, `16²: mean ${(100 * mean).toFixed(2)} %, worst ${(100 * worst).toFixed(2)} %`);
  assert.ok(oldMean > 0.05 && oldWorst > 0.25, `1×1: mean ${(100 * oldMean).toFixed(2)} %, worst ${(100 * oldWorst).toFixed(2)} %`);
  // At the six axes the cube and today's level agree (both are the cosine-weighted mean there).
  for (let f = 0; f < 6; f++) {
    cubeDirection(d, f, 0, 0);
    sampleCube(cube, d, g);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(g[c] - one.data[f * 3 + c]) / one.data[f * 3 + c] < 0.015, `axis ${f}`);
  }
});

test('the texel of a lit environment: envIntensity × the irradiance texel it reads, plus the hemisphere', () => {
  const { cube, device } = standaloneCube();
  const studio = irradianceData();
  const a = createAmbient({ sky: [0.4, 0.5, 0.9], ground: [0.3, 0.25, 0.2], intensity: 2, direction: [0, 1, 0] });
  prepareAmbient(device, cube, a, 0.55, 0, noReport);
  const level = cubeFromPass(cube.data, studio);
  const d = new Float64Array(3), want = new Float64Array(3);
  for (let f = 0, o = 0; f < 6; f++) for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++, o += 3) {
    cubeDirection(d, f, ((x + 0.5) / 16) * 2 - 1, ((y + 0.5) / 16) * 2 - 1);
    hemisphere(want, a, d);
    for (let c = 0; c < 3; c++) {
      const w = 0.55 * studio[o + c] + want[c];
      assert.ok(Math.abs(level.data[o + c] - w) / w < 1.2e-3, `face ${f} (${x}, ${y})`);
    }
  }
});

// ---- the engine: when the cube is made, the frame word, validation, teardown ----

function quad(name: string): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-4, 0, -4], aabbMax: [4, 1, 4], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

const MATERIAL: MaterialDesc = {
  name: 'm', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 0.5, metallicFactor: 0,
  normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
};

/** A floor and a crate under a shadowed spot light, so a frame has shadow passes before the main pass. */
const CONTENT: SceneContent = {
  meshes: [quad('floor'), quad('crate')], textures: [], materials: [MATERIAL],
  statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }, { mesh: 1, position: [1, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }],
  lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
};

interface Pass { label: string; timestamps?: { begin?: number; end?: number }; draws: unknown[][] }
interface Rig {
  fake: FakeWebGpu; engine: Engine; camera: Camera; modules: string[];
  /** What the engine's onError received. */
  errors: string[];
  /** The last frame's passes in order, its uploads of the frame block and its writes to an ambient uniform. */
  passes: Pass[]; frameUploads: Float32Array[]; ambientWrites: Float32Array[];
}

async function rig(): Promise<Rig> {
  const fake = installFakeWebGpu();
  const modules: string[] = [];
  const r = { fake, modules, errors: [] as string[], passes: [] as Pass[], frameUploads: [] as Float32Array[], ambientWrites: [] as Float32Array[] } as Rig;
  type Device = Record<string, unknown> & { queue: Record<string, unknown> };
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createShaderModule = device.createShaderModule as (m: { label: string }) => unknown;
      device.createShaderModule = (m: { label: string }) => { modules.push(m.label); return createShaderModule(m); };
      const writeBuffer = device.queue.writeBuffer as (...a: unknown[]) => void;
      device.queue.writeBuffer = (b: { label: string }, offset: number, data: ArrayBuffer, dataOffset: number, size: number) => {
        if (b.label === 'frame') r.frameUploads.push(new Float32Array(data.slice(dataOffset, dataOffset + size)));
        if (b.label === 'ambient') r.ambientWrites.push(new Float32Array(data.slice(dataOffset, dataOffset + size)));
        writeBuffer(b, offset, data, dataOffset, size);
      };
      const createCommandEncoder = device.createCommandEncoder as () => Record<string, (...a: unknown[]) => unknown>;
      device.createCommandEncoder = () => {
        const enc = createCommandEncoder();
        const begin = enc.beginRenderPass;
        enc.beginRenderPass = (desc: unknown) => {
          const dd = desc as GPURenderPassDescriptor, tw = dd.timestampWrites;
          const entry: Pass = { label: dd.label ?? '', draws: [], ...(tw ? { timestamps: { begin: tw.beginningOfPassWriteIndex, end: tw.endOfPassWriteIndex } } : {}) };
          r.passes.push(entry);
          const pass = begin(desc) as Record<string, (...a: unknown[]) => unknown>;
          const draw = pass.draw;
          pass.draw = (...a: unknown[]) => { entry.draws.push(a); return draw(...a); };
          return pass;
        };
        return enc;
      };
      return device;
    };
    return adapter;
  };
  r.engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => r.errors.push(m) });
  r.camera = r.engine.createCamera();
  lookAt(r.camera, 0, 4, 9, 0, 0, 0);
  return r;
}

let now = 0;
/** One frame: its ambient passes, whether the frame word says lit, and the environment intensity it uploaded. */
function frame(r: Rig, scene: Scene): { ambient: Pass[]; lit: number; env: number; writes: number } {
  r.passes.length = 0; r.frameUploads.length = 0; r.ambientWrites.length = 0;
  r.engine.frame(scene, r.camera, (now += 16.7));
  const last = r.frameUploads[r.frameUploads.length - 1];
  return { ambient: r.passes.filter((p) => p.label.startsWith('ambient')), lit: last[F_TIME + 3], env: last[F_EXPOSURE + 1], writes: r.ambientWrites.length };
}

test('the cube is made on the first lit frame and on frames that change what it holds, never otherwise; the frame word says when it is black', async () => {
  const r = await rig();
  try {
    // The pipeline exists before any scene or frame (lateCompiles stays 0 below).
    assert.ok(r.modules.includes('ambient'));
    const scene = await r.engine.createScene(CONTENT);
    assert.equal(r.ambientWrites.length, 0, 'nothing written at build');
    let f = frame(r, scene);
    // First frame (envIntensity 1, no hemisphere): six passes, one per face, after the shadow passes and before the main pass.
    assert.deepEqual(f.ambient.map((p) => p.label), AMBIENT_PASS_LABELS);
    const labels = r.passes.map((p) => p.label);
    const firstAmbient = labels.indexOf('ambient +X'), main = labels.findIndex((l) => l.startsWith('forward'));
    assert.ok(labels.slice(0, firstAmbient).length > 0 && labels.slice(0, firstAmbient).every((l) => l.startsWith('shadow')), labels.join());
    assert.equal(firstAmbient + 6, main);
    // Each pass draws the full-screen triangle once, its face as the instance; the first and last carry the timer slot.
    f.ambient.forEach((p, face) => assert.deepEqual(p.draws, [[3, 1, 0, face]]));
    assert.deepEqual(f.ambient[0].timestamps, { begin: PASS_AMBIENT * 2, end: undefined });
    assert.deepEqual(f.ambient[5].timestamps, { begin: undefined, end: PASS_AMBIENT * 2 + 1 });
    assert.ok(f.ambient.slice(1, 5).every((p) => p.timestamps === undefined));
    assert.equal(f.writes, 1);
    assert.equal(f.lit, 1);
    assert.equal(f.env, 1);
    for (let k = 0; k < 5; k++) {
      f = frame(r, scene);
      assert.deepEqual([f.ambient.length, f.writes, f.lit], [0, 0, 1], `steady frame ${k}`);
    }
    const once = (what: string, write: () => void): void => {
      write();
      let g = frame(r, scene);
      assert.deepEqual([g.ambient.length, g.writes, g.lit], [6, 1, 1], what);
      g = frame(r, scene);
      assert.deepEqual([g.ambient.length, g.writes], [0, 0], `${what}, the frame after`);
    };
    once('intensity', () => { scene.ambient.intensity = 2; });
    once('sky', () => { scene.ambient.sky[1] = 0.5; });
    once('ground', () => { scene.ambient.ground[2] = 0.1; });
    once('direction', () => { scene.ambient.direction[0] = 0.3; });
    once('envIntensity', () => { scene.envIntensity = 0.5; });
    // The same values written again change nothing.
    scene.ambient.sky[1] = 0.5; scene.envIntensity = 0.5;
    f = frame(r, scene);
    assert.equal(f.ambient.length, 0);
    // The uniform: sky and ground × intensity / π with envIntensity, the direction normalised.
    scene.ambient.sky.set([0.6, 0.75, 1]); scene.ambient.ground.set([0.25, 0.2, 0.15]); scene.ambient.intensity = 3;
    scene.ambient.direction.set([0, 2, 0]);
    f = frame(r, scene);
    const k = 3 / Math.PI;
    assert.deepEqual([...r.ambientWrites[0]], [0.6 * k, 0.75 * k, k, 0.5, 0.25 * k, 0.2 * k, 0.15 * k, 0, 0, 1, 0, 0].map(f32));
    assert.equal(r.ambientWrites[0].length, AMBIENT_UNIFORM_FLOATS);

    // Off: the environment at 0 and the hemisphere at 0. Nothing is made, and the frame word skips both lookups.
    scene.envIntensity = 0; scene.ambient.intensity = 0;
    for (let i = 0; i < 3; i++) {
      f = frame(r, scene);
      assert.deepEqual([f.ambient.length, f.writes, f.lit, f.env], [0, 0, 0, 0], `off, frame ${i}`);
    }
    // On again: made once.
    scene.envIntensity = 0.5;
    f = frame(r, scene);
    assert.deepEqual([f.ambient.length, f.lit], [6, 1]);
    // The hemisphere alone: the cube holds light, the environment's specular lookup stays off.
    scene.envIntensity = 0; scene.ambient.intensity = 1;
    f = frame(r, scene);
    assert.deepEqual([f.ambient.length, f.lit, f.env], [6, 1, 0]);
    // A black hemisphere is off too.
    scene.ambient.sky.fill(0); scene.ambient.ground.fill(0);
    f = frame(r, scene);
    assert.deepEqual([f.ambient.length, f.lit], [0, 0]);
    // A NaN or negative envIntensity counts as 0, as `exposure.y > 0` does in the shader: no remaking every frame.
    scene.envIntensity = NaN;
    for (let i = 0; i < 3; i++) assert.deepEqual([frame(r, scene).ambient.length, frame(r, scene).lit], [0, 0]);
    scene.envIntensity = -1;
    assert.equal(frame(r, scene).ambient.length, 0);

    // Two scenes, two cubes: each is made by its own first frame and by its own changes.
    const other = await r.engine.createScene(CONTENT, { ambient: { intensity: 1, sky: [0.5, 0.7, 1], ground: [0.2, 0.2, 0.2] } });
    other.envIntensity = 0;
    assert.equal(frame(r, other).ambient.length, 6);
    assert.equal(frame(r, scene).ambient.length, 0);
    assert.equal(frame(r, other).ambient.length, 0);
    assert.notEqual(other.internal.ambientCube, scene.internal.ambientCube);
    assert.equal(scene.internal.ambientCube.builds, 9);
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.equal(r.engine.stats.gpuErrors, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a scene built with the environment off and no hemisphere makes no pass and writes nothing more, ever', async () => {
  const r = await rig();
  try {
    const scene = await r.engine.createScene(CONTENT);
    scene.envIntensity = 0;
    for (let i = 0; i < 10; i++) {
      const f = frame(r, scene);
      assert.deepEqual([f.ambient.length, f.writes, f.lit], [0, 0, 0]);
      // The frame block is the size it was before the cube (FrameStruct), with time.w 0.
      assert.equal(r.frameUploads.length, 1);
    }
    assert.equal(scene.internal.ambientCube.builds, 0);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('the forward text: frame.time.w gates both lookups; the diffuse term reads the ambient cube at level 0, the environment only its specular', () => {
  const body = forwardWgsl.slice(forwardWgsl.indexOf('fn shadeSurface('), forwardWgsl.indexOf('@fragment'));
  const gate = body.indexOf('if (!lightmapped && frame.time.w == 0.0) { return direct + s.emissive; }');
  assert.ok(gate > 0);
  const lookups = [...body.matchAll(/textureSampleLevel\((ambientCube|envCube), /g)];
  assert.deepEqual(lookups.map((m) => m[1]), ['ambientCube', 'envCube']);
  for (const m of lookups) assert.ok(m.index! > gate);
  assert.match(body, /indirectDiffuse = textureSampleLevel\(ambientCube, envSampler, N, 0\.0\)\.rgb;/);
  assert.match(body, /if \(envOn\) \{\n {4}let R = reflect\(-V, N\);\n {4}prefiltered = textureSampleLevel\(envCube, envSampler, R, /);
  assert.ok(body.indexOf('customEnvironment(') > gate);
  // The text has no hemisphere: no uniform, branch or code of its own.
  assert.ok(!/hemisphere|ambient\./i.test(body.replace(/ambientCube/g, '').replace(/\/\/.*$/gm, '')));
});

test('SceneOptions.ambient is checked at load (throws, naming the field); its arrays cannot be replaced', async () => {
  // Defaults: three.js's white sky and ground, off, towards +Y; the direction is normalised.
  const a = createAmbient();
  assert.deepEqual([[...a.sky], [...a.ground], a.intensity, [...a.direction]], [[1, 1, 1], [1, 1, 1], 0, [0, 1, 0]]);
  assert.deepEqual([...createAmbient({ direction: [0, 0, -3] }).direction], [0, 0, -1]);
  const bad: [unknown, RegExp][] = [
    [5, /SceneOptions\.ambient must be an object/],
    [{ sky: [-1, 0, 0] }, /SceneOptions\.ambient\.sky must be three finite numbers ≥ 0/],
    [{ sky: [1, 1] }, /SceneOptions\.ambient\.sky/],
    [{ ground: [0, NaN, 0] }, /SceneOptions\.ambient\.ground/],
    [{ intensity: -1 }, /SceneOptions\.ambient\.intensity must be a finite number ≥ 0, got -1/],
    [{ intensity: Infinity }, /SceneOptions\.ambient\.intensity/],
    [{ direction: [0, 0, 0] }, /SceneOptions\.ambient\.direction must be three finite numbers, not all 0, got 0, 0, 0/],
    [{ direction: [0, Infinity, 0] }, /SceneOptions\.ambient\.direction/],
  ];
  for (const [desc, message] of bad) assert.throws(() => createAmbient(desc as never), (e: unknown) => e instanceof EngineError && message.test(e.message), String(message));
  // The arrays are fixed: replacing one throws at the assignment (strict mode), so a frame only ever reads numbers.
  assert.throws(() => { (a as unknown as { sky: unknown }).sky = [1, 2]; }, TypeError);
  assert.ok(a.sky instanceof Float64Array && a.sky.length === 3);
  a.intensity = 2;
  assert.equal(a.intensity, 2);

  const r = await rig();
  try {
    await assert.rejects(r.engine.createScene(CONTENT, { ambient: { intensity: -2 } }), /SceneOptions\.ambient\.intensity/);
    assert.equal([...r.fake.live].filter((x) => x.label === 'ambient').length, 0, 'the failed build kept nothing');
    const scene = await r.engine.createScene(CONTENT, { ambient: { intensity: 1, direction: [1, 1, 0] } });
    const d = scene.ambient.direction;
    assert.ok(Math.abs(d[0] - Math.SQRT1_2) < 1e-15 && Math.abs(d[1] - Math.SQRT1_2) < 1e-15 && d[2] === 0);
    assert.deepEqual(r.errors, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a bad write to Scene.ambient never throws in a frame: the cube keeps its last valid light, onError hears it once, a valid write recovers', async () => {
  const r = await rig();
  try {
    const scene = await r.engine.createScene(CONTENT, { ambient: { intensity: 1, direction: [1, 1, 0] } });
    let f = frame(r, scene);
    assert.equal(f.ambient.length, 6);
    const cube = scene.internal.ambientCube, held = Float64Array.from(scene.ambient.direction);
    const writes: [string, () => void, () => void, RegExp][] = [
      ['intensity', () => { scene.ambient.intensity = -1; }, () => { scene.ambient.intensity = 1; }, /^scene\.ambient\.intensity must be a finite number ≥ 0, got -1; the ambient light keeps its last valid values/],
      ['intensity NaN', () => { scene.ambient.intensity = NaN; }, () => { scene.ambient.intensity = 1; }, /^scene\.ambient\.intensity must be a finite number ≥ 0, got NaN/],
      ['intensity not a number', () => { (scene.ambient as unknown as { intensity: unknown }).intensity = 'bright'; }, () => { scene.ambient.intensity = 1; }, /^scene\.ambient\.intensity must be a finite number ≥ 0, got bright/],
      ['sky', () => { scene.ambient.sky[0] = -0.5; }, () => { scene.ambient.sky[0] = 1; }, /^scene\.ambient\.sky must be three finite numbers ≥ 0 \(linear RGB\), got -0\.5, 1, 1/],
      ['ground', () => { scene.ambient.ground[2] = Infinity; }, () => { scene.ambient.ground[2] = 1; }, /^scene\.ambient\.ground .* got 1, 1, Infinity/],
      ['direction', () => { scene.ambient.direction.fill(0); }, () => { scene.ambient.direction.set(held); }, /^scene\.ambient\.direction must be three finite numbers, not all 0, got 0, 0, 0/],
    ];
    for (const [what, write, undo, message] of writes) {
      r.errors.length = 0;
      const reports = cube.reports, data = Float32Array.from(cube.data);
      write();
      // Frame after frame: drawn and submitted, nothing thrown, no pass and no uniform write, the light as it was, one report.
      for (let i = 0; i < 4; i++) {
        const submits = r.fake.submits;
        f = frame(r, scene);
        assert.equal(r.fake.submits, submits + 1, what);
        assert.deepEqual([f.ambient.length, f.writes, f.lit], [0, 0, 1], what);
      }
      assert.equal(r.errors.length, 1, `${what}: ${r.errors.join(' | ')}`);
      assert.match(r.errors[0], message, what);
      assert.equal(cube.reports, reports + 1);
      assert.deepEqual([...cube.data], [...data], what);
      // A change of envIntensity meanwhile does not remake the cube from a bad record either.
      scene.envIntensity = 0.7;
      f = frame(r, scene);
      assert.deepEqual([f.ambient.length, r.errors.length], [0, 1], what);
      scene.envIntensity = 1;
      // Corrected to what the cube holds: nothing needs making, nothing more is reported.
      undo();
      f = frame(r, scene);
      assert.deepEqual([f.ambient.length, f.lit, r.errors.length], [0, 1, 1], what);
    }
    // A bad record, then another bad one: each is reported once. Bad again after a recovery: reported again.
    r.errors.length = 0;
    scene.ambient.intensity = -1; frame(r, scene); frame(r, scene);
    scene.ambient.intensity = -2; frame(r, scene); frame(r, scene);
    assert.equal(r.errors.length, 2);
    scene.ambient.intensity = 1; frame(r, scene);
    scene.ambient.intensity = -2; frame(r, scene);
    assert.equal(r.errors.length, 3);
    // Recovery to new valid values remakes the cube on that frame.
    scene.ambient.intensity = 3;
    f = frame(r, scene);
    assert.deepEqual([f.ambient.length, f.writes, r.errors.length], [6, 1, 3]);
    // Under the engine's own loop: the bad write is reported once and the loop keeps running.
    r.errors.length = 0;
    scene.ambient.direction.fill(0);
    let frames = 0;
    r.engine.start(scene, r.camera, undefined, () => { frames++; });
    for (let i = 0; i < 5; i++) assert.doesNotThrow(() => r.fake.stepFrame((now += 16.7)));
    assert.equal(frames, 5);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /scene\.ambient\.direction/);
    scene.ambient.direction.set(held);
    r.fake.stepFrame((now += 16.7));
    r.engine.stop();
    assert.deepEqual([frames, r.errors.length], [6, 1]);
    assert.equal(r.engine.stats.gpuErrors, 0, 'a record report is not a GPU error');
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('without onError, a bad record is reported once on the console', async () => {
  const fake = installFakeWebGpu();
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => { logged.push(a); };
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(CONTENT);
    scene.ambient.intensity = -1;
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, (now += 16.7));
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][1]), /scene\.ambient\.intensity/);
    engine.destroy();
  } finally {
    console.error = error;
    fake.restore();
  }
});

test('teardown: the cube and its uniform are the scene\'s (12 288 + 48 B), released to the byte; the irradiance cube is the engine\'s', async () => {
  const r = await rig();
  try {
    const live = (label: string): number => [...r.fake.live].filter((x) => x.label === label).length;
    assert.equal(live('environment irradiance'), 1);
    const before = [r.engine.stats.bufferBytes, r.engine.stats.textureBytes, r.engine.stats.targetBytes];
    const scene = await r.engine.createScene({ ...CONTENT, lights: [] });
    const cube = scene.internal.ambientCube, owned = scene.internal.mem.owned;
    assert.deepEqual(owned.get(cube.texture as never), { bytes: AMBIENT_SIZE * AMBIENT_SIZE * 6 * 8, counter: 1 });
    assert.equal(AMBIENT_SIZE * AMBIENT_SIZE * 6 * 8, 12288);
    assert.deepEqual(owned.get(cube.uniform as never), { bytes: 48, counter: 0 });
    assert.equal(live('ambient'), 2);
    for (let i = 0; i < 3; i++) frame(r, scene);
    scene.ambient.intensity = 2;
    frame(r, scene);
    // The frames allocated render targets (the engine's); the scene's bytes go back exactly.
    const targets = r.engine.stats.targetBytes;
    scene.destroy();
    assert.equal(live('ambient'), 0);
    assert.deepEqual([r.engine.stats.bufferBytes, r.engine.stats.textureBytes, r.engine.stats.targetBytes], [before[0], before[1], targets]);
    r.engine.destroy();
    assert.equal(live('environment irradiance'), 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('no allocation per frame: the check of an unchanged scene, a frame that makes the cube, a bad record already reported', () => {
  const { cube, device } = standaloneCube();
  const a = createAmbient({ intensity: 1 });
  // An encoder and a pass that allocate nothing themselves, so only the engine's code is measured.
  const pass = { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
  const encoder = { beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
  const engineSide = { pipeline: {}, layout: {}, sampler: {} } as unknown as AmbientPass;
  const steady = (n: number): void => { for (let i = 0; i < n; i++) { prepareAmbient(device, cube, a, 0.5, 0, noReport); if (cube.dirty) encodeAmbient(engineSide, cube, encoder); } };
  const changing = (n: number): void => {
    for (let i = 0; i < n; i++) {
      a.intensity = 1 + (i & 1);
      prepareAmbient(device, cube, a, 0.5, 0, noReport);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  };
  // A record left bad (a NaN intensity): reported once, then checked every frame without allocating.
  const bad = createAmbient({ intensity: 1 });
  bad.intensity = NaN;
  let reports = 0;
  const count = (): void => { reports++; };
  const held = (n: number): void => {
    for (let i = 0; i < n; i++) {
      prepareAmbient(device, cube, bad, 0.5, 0, count);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  };
  for (const [name, run] of [['steady', steady], ['remade every frame', changing], ['bad record held', held]] as const) {
    run(20000);
    gc(); gc();
    const before = process.memoryUsage().heapUsed, frames = 200000;
    run(frames);
    const perFrame = (process.memoryUsage().heapUsed - before) / frames;
    assert.ok(perFrame < 4, `${name}: the heap grew ${perFrame.toFixed(2)} B per frame`);
  }
  assert.ok(cube.builds >= 220000);
  assert.equal(reports, 1);
});
