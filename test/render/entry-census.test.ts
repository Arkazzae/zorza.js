// Every GPU object an engine, a scene and each optional entry make is released: ten rounds of making one and letting it
// go leave as many alive as the first did, and engine.destroy() leaves none. Counted on the fake backends, which follow
// buffers, textures and query sets on WebGPU, and every object with a delete call on WebGL 2.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createCompute } from '../../src/compute/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, type Engine, type EngineOptions, type Environment, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { createReadback } from '../../src/readback/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { createCubeCapture } from '../../src/render/cube-capture.ts';
import { createExposureMeter, createFilmCurve } from '../../src/render/tone.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { ambientOcclusion, antialias, motionBlur, screenReflections } from '../../src/screen-effects/index.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

type Backend = 'webgpu' | 'webgl2';
/** Lets go of what was made; an entry without one goes with its scene. */
type Release = (() => void) | void;

interface Entry {
  readonly only?: Backend;
  readonly engine?: EngineOptions;
  readonly post?: boolean;
  /** A new environment for each scene, let go after it. */
  readonly lit?: boolean;
  /** The picture's size; a size asks for compression. */
  readonly compress?: number;
  readonly options?: () => SceneOptions;
  readonly make?: (scene: Scene, engine: Engine) => Release | Promise<Release>;
}

const quad = (name: string, material: number) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const content = (size: number | undefined): SceneContent => ({
  meshes: [quad('floor', 0), quad('pane', 1)],
  materials: [{ name: 'floor', colorTexture: 0 }, { name: 'pane', glass: { transmission: 0.8, thickness: 0.1 } }],
  textures: [{ name: 'colour', usage: 'color', compress: size !== undefined, image: { width: size ?? 4, height: size ?? 4, data: new Uint8Array((size ?? 4) ** 2 * 4).fill(128) } }],
  statics: [{ mesh: 0 }, { mesh: 1, position: [1, 0, 1] }],
  lights: [{ kind: 'directional', direction: [0.3, -1, -0.5], castShadows: true }, { kind: 'point', position: [0, 1, 2], range: 6, castShadows: true }],
});

const box = { position: [0, 0, 0] as [number, number, number], halfSize: [3, 2, 2] as [number, number, number] };
const fog = { ...box, size: { width: 2, height: 2, depth: 2 }, medium: { scattering: [0.1, 0.1, 0.1] as [number, number, number], extinction: 0.5 }, density: new Uint8Array(8).fill(200) };
const smoke = volumeHook({ name: 'smoke', wgsl: 'fn medium(c: MediumIn) -> Medium { return Medium(0.5, vec3f(1.0), vec3f(0.0)); }' });
const hooked = () => smoke.volume({ ...box, maxSteps: 8, stepLength: 0.2 });

const ENTRIES: Record<string, Entry> = {
  'a plain scene': {},
  'the post passes': { post: true },
  'compressed pictures': { only: 'webgl2', compress: 8 },
  // The encoder was started for a picture that keeps its texels, and was never asked to finish.
  'a picture too odd to compress': { only: 'webgl2', compress: 6 },
  'an exposure meter': { post: true, make: async (s) => (await createExposureMeter(s, { strength: 0.3 })).remove },
  'a film curve': {
    post: true,
    make: async (s) => (await createFilmCurve(s, {
      wgsl: 'fn film(color: vec3f, p: FilmParams) -> vec3f { return max(color, vec3f(p.black)); }',
      params: { black: 'f32' }, values: { black: 0.02 },
    })).remove,
  },
  'volumes': { options: () => ({ volumes: [fog] }) },
  'a volume hook': { options: () => ({ volumes: [hooked()] }) },
  'an added volume': { options: () => ({ reserveVolumes: true }), make: async (s) => { await addVolume(s, fog); } },
  'an added volume hook': { options: () => ({ reserveVolumes: true }), make: async (s) => { await addVolume(s, hooked()); } },
  'decals': {
    make: async (s) => {
      (await createDecals(s, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 }))
        .add({ material: 'soot', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
    },
  },
  'particles': {
    options: () => ({ particles: { plain: { capacity: 16, life: [1, 2], size: 0.2, rate: 0 }, lit: { capacity: 16, life: 1, size: 0.2, rate: 0, lit: true, sort: true, soft: 0.5, blend: 'premultiplied' } } }),
    make: (s) => {
      const a = s.addEmitter('plain', { position: [0, 0, 1] }), b = s.addEmitter('lit', { position: [0, 0, 1] });
      a.burst(4);
      b.burst(4);
      return () => { a.remove(); b.remove(); };
    },
  },
  'lines': { options: () => ({ lines: true }), make: (s) => s.createLines({ kind: 'segments', positions: [-1, 0, 1, 1, 0, 1], color: [1, 1, 1, 1], size: 3 }).remove },
  'a first-person layer': {
    make: async (s) => {
      s.add(0, { position: [0, 0, 1] });
      return (await createFirstPersonLayer(s, { visibility: 2, fovY: 1 })).remove;
    },
  },
  'an upscaler': { only: 'webgpu', engine: { msaa: 1 }, make: async (s) => (await createUpscaler(s)).remove },
  'occlusion culling': { make: async (s) => { const culling = await createOcclusionCulling(s); return () => culling.remove(); } },
  'pass times': { make: async (s) => (await createPassTimes(s)).remove },
  'a background': { make: async (s) => (await createBackground(s, { sky: { width: 8, height: 4, data: new Uint8Array(128).fill(60) } })).remove },
  'an environment': {
    make: async (_scene, engine) => {
      const environment = await engine.createEnvironment(panorama(), { size: 32 });
      return () => environment.destroy();
    },
  },
  // The scene holds it while it lives; engine.destroy() takes the one the game never let go.
  'a scene lit by an environment': { lit: true },
  'a cube capture': {
    make: async (s, engine) => {
      const capture = await createCubeCapture(engine, { size: 32, position: [0, 0, 1] });
      await capture.attach(s);
      capture.update(6);
      return () => capture.destroy();
    },
  },
  'an outline': {
    make: async (s) => {
      const outline = await createOutline(s);
      outline.createSet().add(s.add(0, { position: [0, 1, 0] }));
      return () => outline.destroy();
    },
  },
  'a readback': { make: (s, engine) => createReadback(engine, s).destroy },
  'a video texture': { make: (s, engine) => createVideoTexture(engine, s, 0, 'frames').destroy },
  'compute passes': {
    make: async (s) => (await createCompute(s, {
      buffers: [{ name: 'dots', fields: { position: 'vec3f' }, count: 2 }],
      passes: [{ name: 'move', wgsl: 'fn compute(c: ComputeIn) {}', buffers: { dots: 'read-write' }, compat: 'skip' }],
    })).remove,
  },
  'an irradiance grid': {
    options: () => ({
      irradianceGrid: {
        size: [2, 2, 2], bounds: { min: [-8, -4, -4], max: [8, 4, 4] },
        irradiance: new Float32Array(8 * 18).fill(0.25), visibility: new Float32Array(8 * 12).fill(1), maxRayDistance: 16,
      },
    }),
  },
  'ambient occlusion and reflections': { only: 'webgpu', options: () => ({ screen: [...ambientOcclusion(), ...screenReflections()] }) },
  'motion blur and antialiasing': { post: true, options: () => ({ screen: [...motionBlur(), ...antialias({ method: 'smaa' })] }) },
};

const panorama = () => ({ width: 8, height: 4, data: new Float32Array(96).fill(0.5) });

const census = (live: Iterable<{ readonly kind: string }>): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const object of live) counts[object.kind] = (counts[object.kind] ?? 0) + 1;
  return counts;
};
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 1));
};

async function rounds(backend: Backend, entry: Entry, inOneScene: boolean): Promise<void> {
  const gl = backend === 'webgl2'
    ? createFakeGl({ extensions: ['EXT_color_buffer_float', 'OES_texture_float_linear', 'WEBGL_compressed_texture_etc', 'EXT_texture_compression_bptc', 'EXT_disjoint_timer_query_webgl2'] })
    : null;
  const gpu = gl === null ? installFakeWebGpu({ width: 128, height: 64, timestamps: true }) : null;
  const live = () => census((gl ?? gpu!).live);
  const errors: string[] = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    const engine = await createEngine(gl !== null ? new FakeCanvas(gl.gl, 128, 64).canvas : gpu!.canvas, {
      backend, tier: 'high', fixedDt: 1 / 60, onError: (message) => errors.push(message), ...entry.engine,
    });
    if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    if (entry.post) Object.assign(engine.post, { taa: true, bloom: 0.5, depthOfField: true, autoExposure: true });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 6, 0, 0, 0);
    let time = 0;
    const frames = async (scene: Scene): Promise<void> => {
      for (let i = 0; i < 3; i++) { engine.frame(scene, camera, time += 16); await settle(); }
    };
    const load = (environment?: Environment) => engine.createScene(content(entry.compress), { ...entry.options?.(), environment, keepMergedSources: true });
    let first: Record<string, number> | undefined;
    const round = (): void => {
      if (first === undefined) first = live();
      else assert.deepEqual(live(), first);
    };
    if (inOneScene) {
      const scene = await load();
      await frames(scene);
      for (let k = 0; k < 10; k++) {
        const release = await entry.make!(scene, engine);
        await frames(scene);
        if (!release) break;
        release();
        await frames(scene);
        round();
      }
    } else {
      for (let k = 0; k < 10; k++) {
        const environment = entry.lit ? await engine.createEnvironment(panorama(), { size: 32 }) : undefined;
        const scene = await load(environment);
        const release = await entry.make?.(scene, engine);
        await frames(scene);
        release?.();
        scene.destroy();
        environment?.destroy();
        await settle();
        round();
      }
    }
    engine.destroy();
    await settle();
    assert.deepEqual(live(), {});
    assert.deepEqual(errors, []);
  } finally {
    console.warn = warn;
    gpu?.restore();
  }
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [name, entry] of Object.entries(ENTRIES)) {
    if (entry.only !== undefined && entry.only !== backend) continue;
    test(`${backend}: ${name} goes with its scene`, () => rounds(backend, entry, false));
    if (entry.make !== undefined) test(`${backend}: ${name} goes when removed`, () => rounds(backend, entry, true));
  }
}

test('webgl2: a scene links the outline programs once, and destroying it with an outline alive releases them', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 128, 64).canvas, { backend: 'webgl2', tier: 'high' });
  const scene = await engine.createScene(content(undefined), { keepMergedSources: true });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  const added = scene.add(0, { position: [0, 1, 0] });
  const made = () => ['Program', 'Shader', 'VertexArray'].map((kind) => gl.created[kind]);
  let time = 0;
  let first: number[] | undefined;
  for (let k = 0; k < 10; k++) {
    // Two callers at once get one outline.
    const [outline, again] = await Promise.all([createOutline(scene), createOutline(scene)]);
    assert.equal(again, outline);
    outline.createSet().add(added);
    engine.frame(scene, camera, time += 16);
    await settle();
    if (first === undefined) first = made();
    else assert.deepEqual(made(), first, `round ${k + 1} made more`);
    if (k < 9) outline.destroy();
  }
  scene.destroy();
  engine.destroy();
  await settle();
  assert.deepEqual(census(gl.live), {});
  assert.deepEqual(gl.misuse, []);
});
