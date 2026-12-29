// Reflection probes beside what else draws a scene, on the fake devices. Each case attaches the probes, draws, and
// checks that every draw of a scene mesh is compiled with the probes and, on WebGPU, has a group 0 matching its
// pipeline's. A combination that does not compose is refused by name. The fakes draw nothing: the picture is
// examples/reflection-probes-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere } from '../../src/asset/geometry.ts';
import { buildClusterMesh } from '../../src/cluster-lod/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { contactLighting, wetSurface } from '../../src/materials/interior.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { ambientOcclusion } from '../../src/screen-effects/index.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const face = () => ({ width: 4, height: 4, data: new Uint8Array(64).fill(128) });
const room = (engine: Engine) => engine.createEnvironment({ faces: [face(), face(), face(), face(), face(), face()] }, { size: 32 });
const content = (material: object = {}, more: Partial<SceneContent> = {}): SceneContent => ({
  meshes: [quad], textures: [], materials: [{ name: 'wall', ...material }], lights: [], statics: [{ mesh: 0 }], ...more,
});

/** What the forward draws of the frames after `judge` was set were: how many, which had a group 0 unlike their pipeline's. */
interface Draws { judge: boolean; checked: number; groups: string[]; stock: string[] }

function guard(device: GPUDevice): Draws {
  const draws: Draws = { judge: false, checked: 0, groups: [], stock: [] };
  const key = (entries: Iterable<{ binding: number }>): string => [...entries].map((e) => e.binding).sort((a, b) => a - b).join();
  const layouts = new WeakMap<object, string>(), pipelineLayouts = new WeakMap<object, string>(), groups = new WeakMap<object, string>();
  const modules = new WeakMap<object, string>(), pipelines = new WeakMap<object, [string, string, string]>();
  const wrap = <T extends (...args: never[]) => unknown>(object: object, name: string, make: (real: T) => T): void => {
    const host = object as unknown as Record<string, T>;
    if (host[name] !== undefined) host[name] = make(host[name].bind(object) as T);
  };
  type Any = (...args: any[]) => any;
  wrap<Any>(device, 'createShaderModule', (real) => (d) => { const made = real(d); modules.set(made, d.code); return made; });
  wrap<Any>(device, 'createBindGroupLayout', (real) => (d) => { const made = real(d); layouts.set(made, key(d.entries)); return made; });
  wrap<Any>(device, 'createPipelineLayout', (real) => (d) => { const made = real(d); pipelineLayouts.set(made, layouts.get([...d.bindGroupLayouts][0] as object) ?? ''); return made; });
  wrap<Any>(device, 'createBindGroup', (real) => (d) => { const made = real(d); groups.set(made, layouts.get(d.layout) ?? ''); return made; });
  const note = (made: object, d: GPURenderPipelineDescriptor): object => {
    pipelines.set(made, [pipelineLayouts.get(d.layout as object) ?? '', String(d.label), d.fragment ? modules.get(d.fragment.module) ?? '' : '']);
    return made;
  };
  wrap<Any>(device, 'createRenderPipelineAsync', (real) => async (d) => note(await real(d), d));
  wrap<Any>(device, 'createRenderPipeline', (real) => (d) => note(real(d), d));
  // A bundle's draws are judged in the passes that execute it, so one kept from before the probes is caught.
  interface Seen { groups: string[]; stock: string[]; checked: number }
  const bundles = new WeakMap<object, Seen>();
  const add = (into: Seen, from: Seen): void => { into.checked += from.checked; into.groups.push(...from.groups); into.stock.push(...from.stock); };
  const encoder = (made: any, into: () => Seen | null): any => {
    let pipeline: object | undefined, group: object | undefined;
    wrap<Any>(made, 'setPipeline', (real) => (p) => { pipeline = p; return real(p); });
    wrap<Any>(made, 'setBindGroup', (real) => (i, g, o) => { if (i === 0) group = g; return o === undefined ? real(i, g) : real(i, g, o); });
    for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
      wrap<Any>(made, name, (real) => (...args) => {
        const [want, label, code] = pipelines.get(pipeline!) ?? ['', '', ''], has = groups.get(group!) ?? '', seen = into();
        if (seen !== null && label.includes('forward') && code.includes('textureSampleLevel(envCube')) {
          seen.checked++;
          if (want !== has) seen.groups.push(`${label}: pipeline [${want}] group [${has}]`);
          if (!code.includes('roomRadiance(')) seen.stock.push(label);
        }
        return real(...args);
      });
    }
    return made;
  };
  wrap<Any>(device, 'createRenderBundleEncoder', (real) => (d) => {
    const own: Seen = { groups: [], stock: [], checked: 0 };
    const made = encoder(real(d), () => own);
    wrap<Any>(made, 'finish', (finish) => (f) => { const bundle = finish(f); bundles.set(bundle, own); return bundle; });
    return made;
  });
  wrap<Any>(device, 'createCommandEncoder', (real) => (d) => {
    const made = real(d);
    wrap<Any>(made, 'beginRenderPass', (begin) => (p) => {
      const pass = encoder(begin(p), () => (draws.judge ? draws : null));
      wrap<Any>(pass, 'executeBundles', (execute) => (list) => {
        if (draws.judge) for (const bundle of list) { const own = bundles.get(bundle); if (own) add(draws, own); }
        return execute(list);
      });
      return pass;
    });
    return made;
  });
  return draws;
}

/** The forward draws among the GL calls from `since` on, judged by the fragment text of the program in use. */
function glDraws(fake: FakeGl, since: number): Draws {
  const draws: Draws = { judge: true, checked: 0, groups: [], stock: [] };
  const texts = new Map<unknown, string>(), programs = new Map<unknown, string>();
  let program: unknown;
  fake.calls.forEach(([name, ...args], at) => {
    if (name === 'shaderSource') texts.set(args[0], args[1] as string);
    else if (name === 'attachShader') programs.set(args[0], (programs.get(args[0]) ?? '') + texts.get(args[1]));
    else if (name === 'useProgram') program = args[0];
    else if (at >= since && String(name).startsWith('draw') && String(name) !== 'drawBuffers') {
      const code = programs.get(program) ?? '';
      if (!code.includes('textureLod(envCube')) return;
      draws.checked++;
      if (!code.includes('roomRadiance(v_world')) draws.stock.push(`program ${draws.checked}`);
    }
  });
  return draws;
}

/** Commits an edit, drawing frames until it has taken. */
async function committed(engine: Engine, scene: Scene, camera: Camera, edit: ReturnType<Scene['edit']>): Promise<void> {
  let done = false, failed: unknown;
  edit.commit().then(() => { done = true; }, (error) => { done = true; failed = error; });
  // A time, not a number of frames: a loaded machine draws many before the modules of a first feature are read.
  for (let k = 0, until = performance.now() + 60_000; !done && performance.now() < until; k++) {
    await new Promise((r) => setTimeout(r, 0));
    engine.frame(scene, camera, k * 16);
  }
  assert.ok(done, 'the edit settled');
  if (failed !== undefined) throw failed;
}

interface Case {
  content?: SceneContent;
  options?: SceneOptions;
  msaa?: 1;
  /** What a backend refuses by name, and at which step. */
  refused?: Partial<Record<'webgpu' | 'webgl2', RegExp>>;
  /** Runs before the probes, and returns how to draw a frame. */
  before?: (engine: Engine, scene: Scene, camera: Camera) => Promise<((time: number) => void) | void>;
  after?: (engine: Engine, scene: Scene, camera: Camera) => Promise<((time: number) => void) | void>;
}

const hook = wetSurface('wet');
const lightmap = { width: 4, height: 4, layersPerAtlas: 1, atlasCount: 1, data: new Uint16Array(4 * 4 * 4).fill(0x3c00) };

const CASES: Record<string, Case> = {
  'first-person layer': { after: async (_e, scene) => { await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 }); } },
  'first-person layer made before': { before: async (_e, scene) => { await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 }); } },
  'view with clip': {
    content: {
      meshes: [quad], textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 32 } }], lights: [],
      materials: [{ name: 'wall' }, { name: 'screen', colorTexture: 0 }], statics: [{ mesh: 0 }, { mesh: 0, materials: [1], position: [3, 0, 0], visibility: 2 }], 
    },
    after: async (engine, scene, camera) => {
      const eye = engine.createCamera();
      lookAt(eye, 0, 0, 4, 0, 0, 0);
      const views = await engine.prepareViews(scene, [{ camera: eye, destination: 0, mask: 1, clip: [0, 0, 1, 0.5] }, { camera, mask: 1 }]);
      return (time) => engine.frameViews(scene, views, time);
    },
  },
  'view into a texture': {
    content: {
      meshes: [quad], textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 32 } }], lights: [],
      materials: [{ name: 'wall' }, { name: 'screen', colorTexture: 0 }], statics: [{ mesh: 0 }, { mesh: 0, materials: [1], position: [3, 0, 0], visibility: 2 }], 
    },
    after: async (engine, scene, camera) => {
      const other = engine.createCamera();
      lookAt(other, 0, 0, 4, 0, 0, 0);
      const views = await engine.prepareViews(scene, [{ camera: other, destination: 0, mask: 1 }, { camera }]);
      return (time) => engine.frameViews(scene, views, time);
    },
  },
  // The upscaler draws with msaa 1 only.
  'upscaler made after': { msaa: 1, after: async (_e, scene) => { await createUpscaler(scene); } },
  'upscaler made before': {
    msaa: 1, before: async (_e, scene) => { await createUpscaler(scene); }, refused: { webgpu: /before createUpscaler/ },
  },
  'ambientOcclusion alone': { options: { screen: ambientOcclusion() }, refused: { webgl2: /not drawn on WebGL 2/ } },
  'contact lighting': { options: { screen: contactLighting(), screenParams: { contact: [4, 1, 0.5, 0.1] } } },
  'lightmaps': { content: content({}, { lightmaps: lightmap, statics: [{ mesh: 0, lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } }] } as never) },
  'hook that sets o.reflection': { content: content({ hook: 'wet' }), options: { hooks: [hook] } },
  'clear coat': { content: content({ clearcoat: { strength: 1 } }) },
  'anisotropy': { content: content({ anisotropy: { strength: 0.5 } }) },
  'alpha hash': { content: content({ alphaMode: 'mask', alphaHash: true }) },
  'cluster meshes': {
    content: content({}, { meshes: [{ ...buildClusterMesh({ ...sphere(1, 32, 24), name: 'ball' } as never) } as never] }),
  },
  'scene.edit adding a first coat': {
    options: { editable: true },
    after: async (_e, scene, _camera) => {
      const edit = scene.edit();
      const at = edit.addMaterials([{ name: 'lacquer', clearcoat: { strength: 1 } }]);
      edit.addStatics([{ mesh: 0, materials: [at], position: [2, 0, 0] }]);
      return committed(_e, scene, _camera, edit);
    },
  },
  'scene.edit adding a mesh and a static, as a streamed level does': {
    options: { editable: true },
    after: async (_e, scene, _camera) => {
      const edit = scene.edit();
      const mesh = edit.addMeshes([{ ...quad, name: 'tile' }]);
      edit.addStatics([{ mesh, position: [2, 0, 0] }]);
      return committed(_e, scene, _camera, edit);
    },
  },
  'decals': { after: async (_e, scene) => { await createDecals(scene, { materials: [{ name: 'soot' }], textureSize: 4 }); } },
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [name, one] of Object.entries(CASES)) {
    const refused = one.refused?.[backend];
    test(`${backend}: ${name}${refused ? ', refused by name' : ''}`, async () => {
      const gpu = backend === 'webgpu' ? installFakeWebGpu({ width: 640, height: 480 }) : null;
      const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas;
      const warn = console.warn;
      console.warn = () => {};
      let engine: Engine | null = null;
      try {
        engine = await createEngine(canvas, { backend, tier: 'high', msaa: one.msaa });
        const device = engine, seen = gpu ? guard(gpu.device()!) : null;
        const camera = device.createCamera();
        lookAt(camera, 0, 0, 5, 0, 0, 0);
        const run = async (): Promise<void> => {
          const scene = await device.createScene(one.content ?? content(), one.options);
          let draw = await one.before?.(device, scene, camera) ?? undefined;
          const probes = await createReflectionProbes(scene, { max: 2, size: 64 });
          probes.add({ position: [0, 0, 0], size: [8, 8, 8], fade: 1, environment: await room(device) });
          draw = await one.after?.(device, scene, camera) ?? draw;
          if (seen) seen.judge = true;
          const since = gl?.calls.length ?? 0;
          for (let f = 1; f < 5; f++) {
            if (draw) draw(f * 16); else device.frame(scene, camera, f * 16);
          }
          const draws = seen ?? glDraws(gl!, since);
          assert.ok(draws.checked > 0, 'a scene mesh was drawn');
          assert.deepEqual(draws.groups, [], 'draws with a group 0 unlike their pipeline\'s');
          assert.deepEqual(draws.stock, [], 'draws without the probes');
          assert.equal(device.stats.gpuErrors, 0);
          assert.equal(device.stats.lateCompiles, 0);
        };
        if (refused) await assert.rejects(run(), refused);
        else await run();
        assert.deepEqual((gpu ?? gl)!.misuse, []);
      } finally {
        engine?.destroy();
        gpu?.restore();
        console.warn = warn;
      }
    });
  }
}
