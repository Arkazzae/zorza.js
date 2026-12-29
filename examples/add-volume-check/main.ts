// zorzajs/volumes on both backends: a volume added to a running scene. Every picture after an add is compared, byte for
// byte, with a fresh engine that loaded the same boxes: with and without MSAA, over targets whose depth nothing had read,
// behind glass and volumeFade in a scene that reserved them, through volumeFade with a surfaceFrame hook, and beside a box that has already been moved.
// And scene edits that place, replace and remove glass and volumeFade statics in a scene with a box, against a fresh build.
//   node tools/build.ts && node tools/shot.ts --page examples/add-volume-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type EngineOptions, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;
type Pixels = Uint8ClampedArray;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });
function content(readers = false): SceneContent {
  return {
    meshes: [geometry('floor', box(20, 0.2, 14)), geometry('wall', box(2, 3, 0.4)), geometry('pane', box(2, 2, 0.1))],
    materials: [
      { name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 },
      // Only the reader scene has them: a material that could read a volume changes how one is marched.
      ...(readers ? [
        { name: 'glass', roughness: 0.05, glass: { transmission: 0.9 } },
        { name: 'veil', color: [0, 0, 0.8], alpha: 0.6, alphaMode: 'blend', unlit: true, volumeFade: true },
      ] as const : []),
    ],
    lights: [{ kind: 'point', position: [0, 3, -1], range: 9, intensity: 14 }],
    statics: [
      { mesh: 0, materials: [0], position: [0, -0.1, 0] }, { mesh: 1, materials: [0], position: [0, 1.5, 0.5] },
      ...(readers ? [{ mesh: 2, materials: [1], position: [-2.4, 1.2, 2.5] }, { mesh: 2, materials: [2], position: [2.4, 1.2, 2.5] }] : []),
    ],
  };
}

const density = new Uint8Array(64).fill(255), size = { width: 4, height: 4, depth: 4 };
const FOG = {
  name: 'fog', size, density, position: [0, 1.4, 0], halfSize: [7, 1.4, 4], glass: true,
  medium: { scattering: [1, 1, 1], extinction: 0.15 }, localLights: true,
} as const;
const SMOKE = {
  name: 'smoke', size, density, position: [-2.5, 1, 3], halfSize: [1.2, 1, 1],
  medium: { scattering: [0.9, 0.2, 0.1], extinction: 0.9 }, localLights: true,
} as const;

async function main(): Promise<void> {
  const warnings: string[] = [];
  const warn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); warn(...args); };

  const session = async (options: EngineOptions, c: SceneContent, sceneOptions: SceneOptions = {}) => {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine: Engine = await createEngine(canvas, { ...options, backend, fixedDt: 1 / 60 });
    if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
    Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
    const camera = engine.createCamera({ position: [0, 4, 9], target: [0, 1, 0], fovY: 0.8 });
    const scene: Scene = await engine.createScene(c, { ambient: { intensity: 0.1 }, ...sceneOptions });
    let now = 0, errors = 0;
    const draw = (): Pixels => {
      engine.frame(scene, camera, now += 1000 / 60);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    /** The second frame from here. */
    const picture = (): Pixels => { draw(); return draw(); };
    const bytes = (): number[] => { draw(); return [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes]; };
    return { engine, scene, draw, picture, bytes, errors: () => errors, close: () => { scene.destroy(); engine.destroy(); canvas.remove(); } };
  };
  /** A fresh engine's picture and memory of a scene loaded as it is. */
  const loaded = async (options: EngineOptions, c: SceneContent, sceneOptions: SceneOptions = {}) => {
    const s = await session(options, c, sceneOptions);
    const pixels = s.picture(), bytes = s.bytes(), errors = s.errors();
    s.close();
    return { pixels, bytes, errors };
  };
  const differs = (a: Pixels, b: Pixels): number => diffImages(a, b, W).pixels;

  const configs: [string, EngineOptions][] = [
    ['low (no MSAA, no depth of field)', { tier: 'low' }],
    ['medium (MSAA 4, no depth of field)', { tier: 'medium' }],
    ['medium without MSAA', { tier: 'medium', msaa: 1 }],
    ['high (MSAA 4, depth of field)', { tier: 'high' }],
  ];
  for (const [name, options] of configs) {
    const s = await session(options, content());
    const plain = s.picture();
    const volume = await addVolume(s.scene, FOG);
    const first = s.draw(), second = s.draw(), errors = s.errors();
    const listed = s.scene.volumes.fog === volume && s.scene.volumes[0] === volume;
    s.close();
    const from = await loaded(options, content(), { volumes: [FOG] });
    check(`${name}: a volume added to a plain scene is the volume from the start`,
      differs(plain, from.pixels) > 1000 && differs(first, from.pixels) === 0 && differs(second, from.pixels) === 0 && errors + from.errors === 0 && listed,
      { volume: differs(plain, from.pixels), first: differs(first, from.pixels), second: differs(second, from.pixels), errors, listed });
  }

  const high: EngineOptions = { tier: 'high' };
  // Glass and volumeFade, with and without the reservation.
  const whole = await loaded(high, content(true), { volumes: [FOG] });
  const without = await loaded(high, content(true), { volumes: [{ ...FOG, glass: false }] });
  for (const reserveVolumes of [true, false]) {
    const s = await session(high, content(true), { reserveVolumes });
    const plain = s.picture();
    const emptyIsPlain = differs(plain, (await loaded(high, content(true))).pixels);
    const asked = warnings.length;
    await addVolume(s.scene, FOG);
    const after = s.picture(), errors = s.errors();
    const warned = warnings.slice(asked).filter(w => w.includes('reserveVolumes')).length;
    s.close();
    if (reserveVolumes) {
      check('reserved: glass and volumeFade receive the added volume', emptyIsPlain === 0 && differs(after, whole.pixels) === 0 && warned === 0 && errors === 0,
        { emptyIsPlain, pixels: differs(after, whole.pixels), glass: differs(whole.pixels, without.pixels), warned, errors });
    } else {
      check('not reserved: they do not, and one warning says so', differs(after, whole.pixels) > 100 && warned === 1 && errors === 0,
        { pixels: differs(after, whole.pixels), warned, errors });
    }
  }

  // A hook that reads the view edits the same text as volumeFade does (WebGL 2), and here changes nothing.
  const faded = (hook?: string): SceneContent => {
    const base = content(), pane = (material: number, x: number) => ({ mesh: 2, materials: [material], position: [x, 1.2, 2.5] });
    const veil = { alpha: 0.6, alphaMode: 'blend', volumeFade: true, ...(hook ? { hook } : {}) } as const;
    return {
      ...base,
      materials: [...base.materials!, { name: 'veil', color: [0, 0, 0.8], unlit: true, ...veil }, { name: 'litVeil', color: [0.8, 0.2, 0], ...veil }],
      statics: [...base.statics!, pane(1, -2.4), pane(2, 2.4)],
    };
  };
  const identity = { name: 'same', surfaceFrame: true, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
  const stock = await loaded(high, faded(), { volumes: [FOG] });
  const hooked = await loaded(high, faded('same'), { volumes: [FOG], hooks: [identity] });
  const clear = await loaded(high, faded(), { volumes: [{ ...FOG, medium: { ...FOG.medium, extinction: 0 } }] });
  check('volumeFade takes a surfaceFrame hook', differs(stock.pixels, clear.pixels) > 1000 && differs(stock.pixels, hooked.pixels) === 0 && stock.errors + hooked.errors === 0,
    { fade: differs(stock.pixels, clear.pixels), hooked: differs(stock.pixels, hooked.pixels), errors: stock.errors + hooked.errors });

  // Glass (material 1) and volumeFade (material 2) statics placed, replaced and removed by edits.
  const base = content(true), panes = (list: [material: number, x: number, group: number][]): SceneContent => ({
    ...base,
    statics: [...base.statics!.slice(0, 2), ...list.map(([material, x, group]) => ({ mesh: 2, materials: [material], position: [x, 1.2, 2.5], group }))],
  });
  const e = await session(high, panes([[1, -2.4, 1], [2, 2.4, 2]]), { volumes: [FOG], editable: true });
  e.picture();
  const commit = async (edit: ReturnType<Scene['edit']>): Promise<Pixels> => {
    let settled = false;
    const done = edit.commit().finally(() => { settled = true; });
    while (!settled) {
      await new Promise(requestAnimationFrame);
      e.draw();
    }
    await done;
    return e.picture();
  };
  const steps: [string, [number, number, number][], (edit: ReturnType<Scene['edit']>) => void][] = [
    ['placed', [[1, -2.4, 1], [2, 2.4, 2], [1, 0.6, 3], [2, -0.6, 4]], (edit) => {
      edit.addStatics([{ mesh: 2, materials: [1], position: [0.6, 1.2, 2.5], group: 3 }, { mesh: 2, materials: [2], position: [-0.6, 1.2, 2.5], group: 4 }]);
    }],
    ['replaced', [[2, 2.4, 2], [1, 0.6, 3], [2, -0.6, 4], [2, -3, 5]], (edit) => {
      edit.removeStatics(1);
      edit.addStatics([{ mesh: 2, materials: [2], position: [-3, 1.2, 2.5], group: 5 }]);
    }],
    ['removed', [[1, 0.6, 3]], (edit) => { edit.removeStatics(2); edit.removeStatics(4); edit.removeStatics(5); }],
  ];
  for (const [name, left, stage] of steps) {
    const edit = e.scene.edit();
    stage(edit);
    const after = await commit(edit);
    const fresh = await loaded(high, panes(left), { volumes: [FOG], editable: true });
    check(`glass and volumeFade statics ${name} by an edit draw as a fresh build`, differs(after, fresh.pixels) === 0 && e.errors() + fresh.errors === 0,
      { pixels: differs(after, fresh.pixels), errors: e.errors() + fresh.errors });
  }
  e.close();

  // A second box, beside one that has been moved; two calls at once; a refused one.
  const moved = [0.8, 1.4, 0];
  const both = await loaded(high, content(), { volumes: [{ ...FOG, position: moved }, SMOKE] });
  const s = await session(high, content(), { volumes: [FOG] });
  s.scene.volumes.fog.position.set(moved[0], moved[1], moved[2]);
  const one = s.picture();
  const refused: string[] = [];
  for (const bad of [{ ...SMOKE, halfSize: [0, 1, 1] }, { ...SMOKE, density: new Uint8Array(3) }]) {
    await addVolume(s.scene, bad).catch((error: Error) => { refused.push(error.message); });
  }
  check('a refused description changes nothing', refused.length === 2 && differs(s.picture(), one) === 0, { refused: refused.join(' | ') });
  const added = await addVolume(s.scene, SMOKE);
  const two = s.picture();
  check('a second box beside a moved one is both from the start', differs(two, both.pixels) === 0 && differs(one, two) > 200 && s.scene.volumes.smoke === added,
    { pixels: differs(two, both.pixels), added: differs(one, two) });
  const bytes = s.bytes();
  check('the pass it replaced is released', bytes.join() === both.bytes.join(), { after: bytes.join(), loaded: both.bytes.join() });
  s.close();

  const t = await session(high, content());
  const calls = [addVolume(t.scene, FOG), addVolume(t.scene, SMOKE)];
  t.draw();
  await Promise.all(calls);
  const twice = t.picture();
  const plainBoth = await loaded(high, content(), { volumes: [FOG, SMOKE] });
  check('two calls at once add two boxes', differs(twice, plainBoth.pixels) === 0 && t.errors() === 0, { pixels: differs(twice, plainBoth.pixels), errors: t.errors() });
  const late = addVolume(t.scene, { ...SMOKE, name: 'late' });
  t.scene.destroy();
  let gone = '';
  await late.catch((error: Error) => { gone = error.message; });
  check('a scene destroyed while a volume loads rejects the call', /destroyed/.test(gone), { gone });
  t.engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
