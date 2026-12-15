// GPU check of a mesh placed as a mirrored static that SceneOptions.stretch does not list, beside the game's own
// instances of it. Those are plain instances on both backends: a negative or per-axis scale on one is refused, and
// they draw counter-clockwise. On WebGL 2, which draws its statics as instances, a plain instance that takes the slot
// of a mirrored static an edit removed must draw unmirrored. The panels are one-sided quads facing the camera, culled
// behind, unlit on a near-black background, so a panel drawn with the wrong winding is missing from its place.
// The cases, on a 384 × 128 canvas at tier medium, from one engine:
//   refusals         spawn with scale −1, setTransform with scale −1 and setScale (−1, 1, 1) on an instance of the
//                    panel throw an EngineError, and spawn nothing;
//   drawn            a plain static at x = −3, a mirrored one (scale (−1, 1, 1)) at 0 and an instance at 3: all three
//                    panels shown;
//   reuse, default   an editable scene: the mirrored static removed by an edit, then an instance spawned at 0 (on
//   reuse, static    WebGL 2 it takes the static's slot): the panel at 0 shown; with SceneOptions.stretch absent and
//                    'static';
//   errors           no GL or GPU error and nothing reported, read after 100 ms, a draw, 100 ms and a draw.
// ?backend=webgl2 runs every case on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/mirror-static-check/index.html --frames 3 [--url-params backend=webgl2]

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type Camera, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { check, checks, finishChecks, harness, meanLuma, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 384, H = 128, FRAMES = 4;
/** Where the panels stand, and the canvas column each is drawn around (the camera looks down −z from z = 4). */
const XS = [-3, 0, 3] as const;
/** A panel shows above this mean luma over the middle of its place; the background stays far below it. */
const SHOWN = 40;

const panel = buildMesh({
  name: 'panel', positions: [-0.8, -0.8, 0, 0.8, -0.8, 0, 0.8, 0.8, 0, -0.8, 0.8, 0], indices: [0, 1, 2, 0, 2, 3],
});

/** A plain static at −3 and a mirrored one at 0, in group 1 so an edit can remove it. */
function content(): SceneContent {
  return {
    meshes: [panel], textures: [], lights: [],
    materials: [{ name: 'white', unlit: true, baseColorFactor: [1, 1, 1, 1], doubleSided: false }],
    statics: [{ mesh: 0, position: [XS[0], 0, 0] }, { mesh: 0, position: [XS[1], 0, 0], scale: [-1, 1, 1], group: 1 }],
  } as unknown as SceneContent;
}

interface Run { engine: Engine; canvas: HTMLCanvasElement; camera: Camera; f: number }

function draw(run: Run, scene: Scene): void {
  run.engine.frame(scene, run.camera, run.f++ * 1000 / 60);
}

/** Pixels a world unit spans at the panels' depth. */
const PPU = H / 2 / (4 * Math.tan(0.5));

/** Draws FRAMES frames and returns the mean luma over the middle of each place. */
function shown(run: Run, scene: Scene): number[] {
  for (let k = 0; k < FRAMES; k++) draw(run, scene);
  const px = readCanvas(run.canvas), r = 0.5 * PPU;
  return XS.map((x) => Math.round(meanLuma(px, W, W / 2 + x * PPU - r, H / 2 - r, W / 2 + x * PPU + r, H / 2 + r)));
}

/** Whether `f` throws an EngineError (anything else thrown is a failure of its own). */
function refused(f: () => unknown): boolean {
  try { f(); return false; } catch (e) { if (e instanceof EngineError) return true; throw e; }
}

async function publish(run: Run, scene: Scene, edit: ReturnType<Scene['edit']>): Promise<void> {
  const done = edit.commit();
  let settled = false;
  void done.then(() => { settled = true; }, () => { settled = true; });
  for (let k = 0; k < 240 && !settled; k++) { draw(run, scene); await new Promise((r) => setTimeout(r, 0)); }
  await done;
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const said: string[] = [];
  const engine = await createEngine(canvas, {
    backend: BACKEND, tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, onError: (message: string) => { said.push(message); },
  } as Parameters<typeof createEngine>[1]);
  try {
    if (engine.backend !== BACKEND) throw new Error(`mirror-static-check: the engine started ${engine.backend}, not ${BACKEND}`);
    engine.post.dither = 0;
    const camera = engine.createCamera({ fovY: 1, position: [0, 0, 4], target: [0, 0, 0] });
    const run: Run = { engine, canvas, camera, f: 0 };
    let scene = await engine.createScene(content());
    const h = scene.spawn('panel', { position: [XS[2], 0, 0] }), alive = scene.instancesAlive;
    const refusedBy = {
      spawn: refused(() => scene.spawn('panel', { position: [XS[2], 2, 0], scale: -1 })),
      setTransform: refused(() => scene.setTransform(h, { scale: -1 })),
      setScale: refused(() => scene.setScale(h, -1, 1, 1)),
    };
    check('refusals', refusedBy.spawn && refusedBy.setTransform && refusedBy.setScale && scene.instancesAlive === alive, { ...refusedBy, spawned: scene.instancesAlive - alive });
    const drawn = shown(run, scene);
    check('drawn', drawn.every((l) => l > SHOWN), { left: drawn[0], mirrored: drawn[1], instance: drawn[2] });
    for (const stretch of [undefined, 'static'] as const) {
      scene.destroy();
      scene = await engine.createScene(content(), { editable: true, stretch } as SceneOptions);
      const before = shown(run, scene);
      const edit = scene.edit();
      edit.removeStatics(1);
      await publish(run, scene, edit);
      const gone = shown(run, scene);
      scene.spawn('panel', { position: [XS[1], 0, 0] });
      const after = shown(run, scene);
      check(`reuse, ${stretch ?? 'default'}`, before[1] > SHOWN && gone[1] < SHOWN && after[0] > SHOWN && after[1] > SHOWN,
        { before: before[1], removed: gone[1], respawned: after[1], left: after[0] });
    }
    // Errors arrive late: wait, draw, wait, draw, then read them.
    await new Promise((done) => setTimeout(done, 100));
    draw(run, scene);
    await new Promise((done) => setTimeout(done, 100));
    draw(run, scene);
    const gl = BACKEND === 'webgl2' ? canvas.getContext('webgl2') : null;
    let glErrors = 0;
    if (gl !== null) for (let e = gl.getError(); e !== gl.NO_ERROR && glErrors < 64; e = gl.getError()) glErrors++;
    check('errors', glErrors === 0 && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0 && said.length === 0, {
      glErrors, gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles, reported: said.slice(0, 3).join(' | ').slice(0, 200),
    });
    scene.destroy();
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

harness.stats.backend = BACKEND;
main().catch((e: unknown) => check('ran', false, { error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) })).finally(() => {
  harness.stats.checks = checks.map((c) => ({ name: c.name, pass: c.pass, ...c.measured }));
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
