// A screen pass's input 'beforeVolumes' on both backends. A pass that shows it is compared, byte for byte, with the same
// scene drawn with the box's extinction, emission and lights at zero and no pass: with and without MSAA, with glass in
// the scene (which shares the picture), in a scene without a box, and across addVolume.
//   node tools/build.ts && node tools/shot.ts --page examples/before-volumes-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type EngineOptions, type SceneContent, type SceneOptions, type VolumeDesc } from '../../src/engine.ts';
import type { ScreenPassDesc } from '../../src/render/hook-core.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });
const content = (glass: boolean): SceneContent => ({
  meshes: [geometry('floor', box(20, 0.2, 14)), geometry('wall', box(2, 3, 0.4)), geometry('pane', box(2, 2, 0.1))],
  materials: [
    { name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 },
    ...(glass ? [{ name: 'glass', roughness: 0.05, glass: { transmission: 0.9 } } as const] : []),
  ],
  lights: [{ kind: 'point', position: [0, 3, 1], range: 9, intensity: 14 }],
  statics: [
    { mesh: 0, materials: [0], position: [0, -0.1, 0] }, { mesh: 1, materials: [0], position: [0, 1.5, 0.5] },
    ...(glass ? [{ mesh: 2, materials: [1], position: [-2.4, 1.2, 2.5] }] : []),
  ],
});

const FOG: VolumeDesc = {
  name: 'fog', size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), position: [0, 1.4, 0], halfSize: [7, 1.4, 4],
  medium: { scattering: [1, 1, 1], extinction: 0.15, emission: [0.05, 0.05, 0.05] }, localLights: true, glass: true,
};
const CLEAR: VolumeDesc = { ...FOG, medium: { scattering: [0, 0, 0], extinction: 0 }, localLights: false };
const SHOW: ScreenPassDesc[] = [{ name: 'show', inputs: { air: 'beforeVolumes' }, hook: {
  name: 'show-before', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return airAt(c.uv).rgb; }',
} }];

async function main(): Promise<void> {
  const session = async (options: EngineOptions, c: SceneContent, sceneOptions: SceneOptions) => {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine: Engine = await createEngine(canvas, { ...options, backend, fixedDt: 1 / 60 });
    Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false, depthOfField: false });
    const camera = engine.createCamera({ position: [0, 4, 9], target: [0, 1, 0], fovY: 0.8 });
    const scene = await engine.createScene(c, { ambient: { intensity: 0.1 }, ...sceneOptions });
    let now = 0, errors = 0;
    const draw = (): Uint8ClampedArray => {
      engine.frame(scene, camera, now += 1000 / 60);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    return {
      engine, scene, camera, draw, picture: () => { draw(); return draw(); }, errors: () => errors,
      stats: () => ({ targetBytes: engine.stats.targetBytes, opaque: engine.stats.opaqueColorBytes }),
      close: () => { scene.destroy(); engine.destroy(); canvas.remove(); },
    };
  };
  const loaded = async (options: EngineOptions, c: SceneContent, sceneOptions: SceneOptions) => {
    const s = await session(options, c, sceneOptions);
    const pixels = s.picture(), stats = s.stats(), errors = s.errors();
    s.close();
    return { pixels, stats, errors };
  };
  const differs = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => diffImages(a, b, W).pixels;

  for (const msaa of [1, 4] as const) {
    const options: EngineOptions = { tier: 'high', ...(msaa === 1 ? { msaa } : {}) };
    for (const glass of [false, true]) {
      const name = `MSAA ${msaa}${glass ? ', glass' : ''}`;
      // The reference has no pane: the pictures before the volumes hold no glass.
      const clear = await loaded(options, content(false), { volumes: [CLEAR] });
      const foggy = await loaded(options, content(false), { volumes: [FOG] });
      const shown = await loaded(options, content(glass), { volumes: [FOG], screen: SHOW });
      check(`${name}: the input is the picture without the medium`, differs(shown.pixels, clear.pixels) === 0 && differs(foggy.pixels, clear.pixels) > 1000 && shown.errors + clear.errors === 0,
        { pixels: differs(shown.pixels, clear.pixels), medium: differs(foggy.pixels, clear.pixels), errors: shown.errors + clear.errors, ...shown.stats });
    }
    const s = await session(options, content(false), { screen: SHOW });
    const plain = s.picture(), clear = await loaded(options, content(false), { volumes: [CLEAR] });
    await addVolume(s.scene, FOG);
    const added = s.picture(), errors = s.errors();
    check(`MSAA ${msaa}: it means the same without a box and after addVolume`, differs(plain, clear.pixels) === 0 && differs(added, plain) === 0 && errors === 0,
      { plain: differs(plain, clear.pixels), added: differs(added, plain), errors });
    const before = s.stats();
    s.scene.destroy();
    const bare = await s.engine.createScene(content(false), {});
    s.engine.frame(bare, s.camera, 1000);
    const after = s.stats();
    check(`MSAA ${msaa}: the picture's target goes with the scene`, before.opaque > 0 && after.opaque === 0 && after.targetBytes <= before.targetBytes - before.opaque,
      { before: before.opaque, after: after.opaque, targets: `${before.targetBytes}>${after.targetBytes}` });
    bare.destroy();
    s.engine.destroy();
  }

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
