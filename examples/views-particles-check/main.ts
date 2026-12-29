// GPU check of particles in camera views (src/fx/particle-system.ts, src/render/views-webgpu.ts): the particles move
// once a frame and each view culls, sorts and draws them for its own camera. Every comparison is to the bit, against
// the same camera drawn alone (a list of one view) for the same number of steps (fixedDt, so both reach the same simulation time). The
// scene has additive sparks, soft sorted dust cut by a box and the floor, a volumeFade mist in a volume, and an
// emitter parented to a cube. The cases:
//   side by side    two cameras on the two halves of the canvas, each equal to a single-camera engine of that size;
//   blind first     the first view looks away from every emitter, the second still sees them as alone;
//   texture         a view into a texture shown on a monitor: the same whether or not a canvas view was drawn before;
//   mixed           Engine.frame and Engine.frameViews taking turns: each call is one step;
//   parent's mask   a view whose mask leaves out the emitter's parent still draws the particles: an emitter has bits
//                   of its own;
//   emitter masks   two views with different masks over two emitters of a sorted kind and two of an unsorted one, each
//                   equal to the same scene with the hidden emitters removed; a mask changed with setMask, and an
//                   emitter's visibility, for 60 steps and back: the same picture and spawns as never hidden.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/views-particles-check/index.html [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Emitter, type Engine, type ParticleKindDesc, type Scene, type SceneContent, type ViewList } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 240, HALF = W / 2, STEPS = 40, TARGET = 128;
const WORLD = 1, MONITOR = 4, HIDDEN = 8, LEFT = 16, RIGHT = 32;
/**
 * To the bit, but for WebGL 2's volume-faded particles: there a list of one view already differs from Engine.frame by
 * 1 in two or three pixels, so such a difference passes.
 */
const same = (d: { pixels: number; maxDiff: number }): boolean => d.pixels === 0 || (BACKEND === 'webgl2' && d.maxDiff <= 1 && d.pixels <= 8);

const cube = box(1, 1, 1);
const monitorMesh = buildMesh({
  name: 'monitor', positions: [-1, -0.75, 0, 1, -0.75, 0, 1, 0.75, 0, -1, 0.75, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 2,
});

const content = {
  meshes: [
    buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] }),
    buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices, material: 1 }),
    monitorMesh,
  ],
  textures: [{ name: 'map', usage: 'color', target: { width: TARGET, height: TARGET } }],
  materials: [
    { name: 'ground', color: [0.25, 0.25, 0.25], roughness: 0.9 },
    { name: 'box', color: [0.2, 0.3, 0.5], roughness: 0.5 },
    { name: 'monitor', unlit: true, colorTexture: 0 },
  ],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0.5, 0] }],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
} as unknown as SceneContent;

interface Options { readonly particles?: boolean; readonly soft?: boolean; readonly fade?: boolean }

function kinds(o: Options): ParticleKindDesc[] {
  const soft = o.soft === false ? {} : { soft: 0.5 };
  return [
    { name: 'sparks', capacity: 400, rate: 200, life: [0.6, 1.2], shape: { kind: 'sphere', radius: 0.15 }, speed: [1, 2.5], spread: 1,
      gravity: [0, -6, 0], size: 0.07, color: [3, 1.6, 0.4, 1], blend: 'additive' },
    { name: 'dust', capacity: 120, rate: 90, life: [1, 2], shape: { kind: 'disc', radius: 1.2 }, speed: [0.1, 0.3], spread: 0.5,
      size: 0.7, color: [0.8, 0.7, 0.5, 0.35], blend: 'premultiplied', sort: true, ...soft },
    { name: 'mist', capacity: 60, rate: 40, life: 2, shape: { kind: 'box', size: [1.5, 0.5, 1.5] }, speed: 0.1, size: 0.5,
      color: [0.2, 0.9, 0.4, 0.5], blend: 'premultiplied', volumeFade: o.fade !== false },
    { name: 'trail', capacity: 80, rate: 60, life: 1, shape: { kind: 'sphere', radius: 0.2 }, speed: 0.4, size: 0.15,
      color: [2, 0.3, 2, 1], blend: 'additive' },
  ] as ParticleKindDesc[];
}

async function sceneFor(engine: Engine, o: Options): Promise<{ scene: Scene; emitters: Emitter[] }> {
  const size = { width: 8, height: 8, depth: 8 };
  const scene = await engine.createScene(content, {
    mergeStatics: false,
    particles: o.particles === false ? undefined : kinds(o),
    volumes: [{ size, position: [-1.6, 0.8, 0], halfSize: [0.9, 0.8, 0.9], density: new Uint8Array(512).fill(200),
      medium: { scattering: [0, 0, 0], extinction: 0.8, emission: [0.15, 0.02, 0.02] } }],
  });
  const rider = scene.add('box', { position: [1.8, 0.4, 0.8], scale: 0.4, visibility: HIDDEN });
  const emitters = o.particles === false ? [] : [
    scene.addEmitter('sparks', { position: [0.9, 1.1, 0.2] }),
    scene.addEmitter('dust', { position: [0, 0.15, 0.6] }),
    scene.addEmitter('mist', { position: [-1.6, 0.8, 0] }),
    scene.addEmitter('trail', { parent: rider, position: [0, 1.2, 0] }),
    // A second emitter of a sorted kind and of an unsorted one, each for one side's mask.
    scene.addEmitter('dust', { position: [-0.8, 0.9, 1.2], visibility: LEFT }),
    scene.addEmitter('sparks', { position: [-0.4, 1.5, 0.8], visibility: LEFT }),
    scene.addEmitter('dust', { position: [1.2, 0.9, 1], visibility: RIGHT }),
    scene.addEmitter('sparks', { position: [0.4, 1.7, 1], visibility: RIGHT }),
  ];
  return { scene, emitters };
}

interface Rig { readonly engine: Engine; readonly canvas: HTMLCanvasElement; readonly scene: Scene; readonly emitters: Emitter[]; readonly cams: Record<'a' | 'b' | 'away', Camera> }

async function rig(width: number, height: number, o: Options = {}): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  // Soft particles need the high tier.
  const engine = await createEngine(canvas, { tier: 'high', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  const a = engine.createCamera(), b = engine.createCamera(), away = engine.createCamera();
  lookAt(a, -2, 2, 5, 0, 0.6, 0);
  lookAt(b, 4, 1.5, 2.5, 0, 0.6, 0);
  // Far past every emitter's culling box, looking on away from them.
  lookAt(away, 0, 2, 40, 0, 2, 60);
  return { engine, canvas, ...await sceneFor(engine, o), cams: { a, b, away } };
}

function close(r: Rig): void {
  r.scene.destroy();
  r.engine.destroy();
  r.canvas.remove();
}

/**
 * `cam` drawn alone for `steps` steps on a canvas `width` × H: as a list of one view, so the only difference from the
 * list under test is the other views, or by Engine.frame.
 */
async function alone(width: number, cam: 'a' | 'b', o: Options = {}, steps = STEPS, by: 'list' | 'frame' = 'list'): Promise<{ pixels: Uint8ClampedArray; drawn: number; spawned: number }> {
  const r = await rig(width, H, o);
  const views = by === 'list' ? await r.engine.prepareViews(r.scene, [{ camera: r.cams[cam] }]) : null;
  let spawned = 0;
  for (let f = 0; f < steps; f++) {
    if (views !== null) r.engine.frameViews(r.scene, views, f * 16);
    else r.engine.frame(r.scene, r.cams[cam], f * 16);
    spawned += r.engine.stats.particles.spawned;
  }
  const out = { pixels: readCanvas(r.canvas), drawn: r.engine.stats.particles.drawn, spawned };
  views?.release();
  close(r);
  return out;
}

function sub(p: Uint8ClampedArray, x0: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(HALF * H * 4);
  for (let y = 0; y < H; y++) out.set(p.subarray((y * W + x0) * 4, (y * W + x0 + HALF) * 4), y * HALF * 4);
  return out;
}

const left = { x: 0, y: 0, width: HALF, height: H }, right = { x: HALF, y: 0, width: HALF, height: H };

function errors(engine: Engine): { late: number; gpu: number } {
  return { late: engine.stats.lateCompiles, gpu: engine.stats.gpuErrors };
}

const clean = (engine: Engine): boolean => engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0;

/** Draws `list` for STEPS steps and returns the canvas. */
function run(r: Rig, list: ViewList): { pixels: Uint8ClampedArray; spawned: number } {
  let spawned = 0;
  for (let f = 0; f < STEPS; f++) {
    r.engine.frameViews(r.scene, list, f * 16);
    spawned += r.engine.stats.particles.spawned;
  }
  return { pixels: readCanvas(r.canvas), spawned };
}

async function main(): Promise<void> {
  const refA = await alone(HALF, 'a'), refB = await alone(HALF, 'b');
  // What the comparisons must be able to see: the particles, the soft fading and the volume's fading.
  const bare = await alone(HALF, 'a', { particles: false });
  const hard = await alone(HALF, 'a', { soft: false });
  const unfaded = await alone(HALF, 'a', { fade: false });
  const seen = { particles: diffImages(refA.pixels, bare.pixels, HALF).pixels, soft: diffImages(refA.pixels, hard.pixels, HALF).pixels, fade: diffImages(refA.pixels, unfaded.pixels, HALF).pixels };
  check('the reference shows particles, soft fading and volume fading', seen.particles > 500 && seen.soft > 20 && seen.fade > 20, seen);

  {
    const r = await rig(W, H);
    check('backend', r.engine.backend === BACKEND, { backend: r.engine.backend, asked: BACKEND });
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.a, rect: left }, { camera: r.cams.b, rect: right }]);
    const got = run(r, views);
    const a = diffImages(sub(got.pixels, 0), refA.pixels, HALF), b = diffImages(sub(got.pixels, HALF), refB.pixels, HALF);
    check('side by side A', same(a) && clean(r.engine), { ...a, ...errors(r.engine) });
    check('side by side B', same(b), { ...b });
    const s = r.engine.stats.particles;
    check('one step a frame, draws of both views', got.spawned === refA.spawned && s.drawn === refA.drawn + refB.drawn,
      { spawned: got.spawned, alone: refA.spawned, drawn: s.drawn, aloneA: refA.drawn, aloneB: refB.drawn });
    views.release();
    close(r);
  }
  {
    const r = await rig(W, H);
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.away, rect: left }, { camera: r.cams.a, rect: right }]);
    const got = run(r, views);
    const d = diffImages(sub(got.pixels, HALF), refA.pixels, HALF);
    check('a first view that draws no particles', same(d) && got.spawned === refA.spawned && r.engine.stats.particles.drawn === refA.drawn && clean(r.engine),
      { ...d, drawn: r.engine.stats.particles.drawn, alone: refA.drawn, ...errors(r.engine) });
    views.release();
    close(r);
  }
  {
    // The monitor view on the right, with and without a canvas view of the same scene drawn before the texture's.
    const show = async (before: boolean, o: Options = {}): Promise<{ pixels: Uint8ClampedArray; ok: boolean }> => {
      const r = await rig(W, H, o);
      r.scene.add('monitor', { position: [-0.9, 1.9, 1.5], visibility: MONITOR });
      const views = await r.engine.prepareViews(r.scene, [
        ...(before ? [{ camera: r.cams.a, rect: left, mask: WORLD | HIDDEN }] : []),
        { camera: r.cams.b, destination: 0, mask: WORLD | HIDDEN },
        { camera: r.cams.a, rect: right },
      ]);
      const got = run(r, views);
      const out = { pixels: sub(got.pixels, HALF), ok: clean(r.engine) };
      views.release();
      close(r);
      return out;
    };
    const after = await show(true), first = await show(false), none = await show(false, { particles: false });
    const d = diffImages(after.pixels, first.pixels, HALF), shown = diffImages(first.pixels, none.pixels, HALF).pixels;
    check('a view into a texture', same(d) && shown > 500 && after.ok && first.ok, { ...d, shown });
  }
  {
    const r = await rig(W, H);
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.b }]);
    for (let f = 0; f < STEPS; f++) {
      if (f % 2 === 0) r.engine.frameViews(r.scene, views, f * 16);
      else r.engine.frame(r.scene, r.cams.a, f * 16);
    }
    const canvas = readCanvas(r.canvas);
    const want = await alone(W, 'a', {}, STEPS, 'frame');
    const d = diffImages(canvas, want.pixels, W);
    check('frame and frameViews taking turns', same(d) && clean(r.engine), { ...d, ...errors(r.engine) });
    r.engine.frameViews(r.scene, views, STEPS * 16);
    const next = diffImages(readCanvas(r.canvas), (await alone(W, 'b', {}, STEPS + 1)).pixels, W);
    check('a list after them', same(next), { ...next });
    views.release();
    close(r);
  }
  {
    // The rider cube is left out of the view; its emitter has bits of its own.
    const shot = async (o: Options): Promise<Uint8ClampedArray> => {
      const r = await rig(W, H, o);
      const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.b, mask: WORLD }]);
      const got = run(r, views);
      views.release();
      close(r);
      return got.pixels;
    };
    const d = diffImages(await shot({}), await shot({ particles: false }), W);
    check('a parent\'s mask is not the emitter\'s', d.pixels > 500, { ...d });
  }
  {
    // Each side admits one of the two emitters of the sorted and of the unsorted kind.
    const masks = [WORLD | LEFT, WORLD | RIGHT];
    const without = async (cam: 'a' | 'b', mask: number): Promise<Uint8ClampedArray> => {
      const r = await rig(HALF, H);
      for (const e of r.emitters) if ((e.visibility & mask) === 0) e.remove({ now: true });
      const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams[cam], mask }]);
      const got = run(r, views);
      views.release();
      close(r);
      return got.pixels;
    };
    const wantA = await without('a', masks[0]), wantB = await without('b', masks[1]);
    const r = await rig(W, H);
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.a, rect: left, mask: masks[0] }, { camera: r.cams.b, rect: right, mask: masks[1] }]);
    const got = run(r, views);
    const a = diffImages(sub(got.pixels, 0), wantA, HALF), b = diffImages(sub(got.pixels, HALF), wantB, HALF);
    const hidden = diffImages(wantA, refA.pixels, HALF).pixels;
    check('emitter masks, one view each', same(a) && same(b) && hidden > 200 && got.spawned === refA.spawned && clean(r.engine),
      { a: a.pixels, b: b.pixels, hidden, spawned: got.spawned, alone: refA.spawned, ...errors(r.engine) });
    views.release();
    close(r);
  }
  {
    // Hidden for 60 steps and shown again, by the view's mask and by the emitter's own bits.
    const shot = async (hide: ((r: Rig, list: ViewList) => () => void) | null): Promise<{ pixels: Uint8ClampedArray; spawned: string }> => {
      const r = await rig(W, H);
      const views = await r.engine.prepareViews(r.scene, [{ camera: r.cams.a }]);
      const spawned: number[] = [];
      let show: (() => void) | undefined;
      for (let f = 0; f < 100; f++) {
        if (f === 20) show = hide?.(r, views);
        if (f === 80) show?.();
        r.engine.frameViews(r.scene, views, f * 16);
        spawned.push(r.engine.stats.particles.spawned);
      }
      const out = { pixels: readCanvas(r.canvas), spawned: spawned.join() };
      views.release();
      close(r);
      return out;
    };
    const never = await shot(null);
    const byMask = await shot((_, list) => { list.setMask(0, WORLD | HIDDEN); return () => list.setMask(0, 0xffffffff); });
    const byBits = await shot((r) => {
      const was = r.emitters.map((e) => e.visibility);
      for (const e of r.emitters) e.visibility = MONITOR << 8;
      return () => r.emitters.forEach((e, i) => { e.visibility = was[i]; });
    });
    for (const [name, got] of [['setMask away and back', byMask], ['emitter.visibility away and back', byBits]] as const) {
      const d = diffImages(got.pixels, never.pixels, W);
      check(name, same(d) && got.spawned === never.spawned, { ...d, sameSpawns: got.spawned === never.spawned });
    }
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
