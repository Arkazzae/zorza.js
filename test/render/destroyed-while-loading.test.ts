// A scene destroyed while an entry loads: the call says so in one plain message that names it, and nothing it had made
// stays. The wait before the destroy is varied, so that it lands during the code's load, a compile or after both.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createCompute } from '../../src/compute/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, type Engine, type Scene, type SceneOptions } from '../../src/engine.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { createExposureMeter, createFilmCurve } from '../../src/render/tone.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createWaters } from '../../src/water/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

type Backend = 'webgpu' | 'webgl2';

interface Entry {
  /** An entry that loads nothing on the other backend. */
  readonly only?: Backend;
  readonly options?: SceneOptions;
  readonly load: (scene: Scene, engine: Engine) => Promise<unknown>;
}

const ENTRIES: Record<string, Entry> = {
  createOutline: { load: (s) => createOutline(s) },
  createBackground: { load: (s) => createBackground(s, { sky: { width: 8, height: 4, data: new Uint8Array(128).fill(60) } }) },
  createExposureMeter: { load: (s) => createExposureMeter(s) },
  createFilmCurve: {
    load: (s) => createFilmCurve(s, { wgsl: 'fn film(color: vec3f, p: FilmParams) -> vec3f { return max(color, vec3f(p.black)); }', params: { black: 'f32' }, values: { black: 0.02 } }),
  },
  createUpscaler: { only: 'webgpu', load: (s) => createUpscaler(s) },
  createOcclusionCulling: { only: 'webgpu', load: (s) => createOcclusionCulling(s) },
  createPassTimes: { load: (s) => createPassTimes(s) },
  createFirstPersonLayer: { load: (s) => createFirstPersonLayer(s, { visibility: 2, fovY: 1 }) },
  createDecals: { load: (s) => createDecals(s, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 }) },
  createReflectionProbes: { load: (s) => createReflectionProbes(s, { max: 2, size: 64 }) },
  createWaters: { load: (s) => createWaters(s, [{ bounds: [-1, -1, 1, 1] }]) },
  createCompute: {
    load: (s) => createCompute(s, {
      buffers: [{ name: 'dots', fields: { position: 'vec3f' }, count: 2 }],
      passes: [{ name: 'move', wgsl: 'fn compute(c: ComputeIn) {}', buffers: { dots: 'read-write' }, compat: 'skip' }],
    }),
  },
  addVolume: {
    options: { reserveVolumes: true },
    load: (s) => addVolume(s, {
      position: [0, 0, 0], halfSize: [3, 2, 2], size: { width: 2, height: 2, depth: 2 },
      medium: { scattering: [0.1, 0.1, 0.1], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
    }),
  },
  createGuides: { options: { lines: true }, load: (s) => s.createGuides() },
  prepareViews: { load: (s, engine) => engine.prepareViews(s, [{ camera: engine.createCamera() }]) },
};

const quad = buildMesh({ name: 'floor', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2] });

/** `ticks` macrotasks between the call and the destroy; -1 destroys before the call. */
async function destroyedAt(backend: Backend, call: string, entry: Entry, ticks: number): Promise<void> {
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float', 'OES_texture_float_linear', 'EXT_disjoint_timer_query_webgl2'] }) : null;
  const gpu = gl === null ? installFakeWebGpu({ slowPipelines: true }) : null;
  const errors: string[] = [];
  try {
    const engine = await createEngine(gl !== null ? new FakeCanvas(gl.gl, 64, 64).canvas : gpu!.canvas, {
      backend, tier: 'high', msaa: 1, onError: (message) => errors.push(message),
    });
    if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const scene = await engine.createScene({ meshes: [quad], materials: [{ name: 'f' }], statics: [{ mesh: 0 }] }, entry.options);
    if (ticks < 0) scene.destroy();
    let settled = false;
    const loading = (async () => entry.load(scene, engine))().then(
      () => { settled = true; return undefined; },
      (error: unknown) => { settled = true; return error; },
    );
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
    const inTime = ticks < 0 || !settled;
    scene.destroy();
    const error = await loading;
    if (inTime) {
      assert.ok(error instanceof EngineError, `${ticks}: ${error === undefined ? 'resolved on a destroyed scene' : String(error)}`);
      assert.match(error.message, new RegExp(`^${call}: .*destroyed`), `${ticks}`);
    }
    engine.destroy();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([...(gl ?? gpu!).live].map((object) => object.kind), [], `${ticks}: left`);
    assert.deepEqual((gl ?? gpu!).misuse, [], `${ticks}`);
    assert.deepEqual(errors, [], `${ticks}`);
  } finally {
    gpu?.restore();
  }
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [call, entry] of Object.entries(ENTRIES)) {
    if (entry.only !== undefined && entry.only !== backend) continue;
    test(`${backend}: ${call} says that its scene was destroyed, and leaves nothing`, async () => {
      for (const ticks of [-1, 0, 1, 2, 3, 6]) await destroyedAt(backend, call, entry, ticks);
    });
  }
}
