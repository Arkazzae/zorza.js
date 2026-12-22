// The shader inspector and frame replay on a real device, on both backends. A scene prepared at load passes the
// coverage rule with every variant traced to its material; a material that its declaration lacks is reported with the
// difference. A capture replays to the same pictures on a fresh engine, a changed colour differs, and a changed scene
// hash is refused.
import { createEngine, lookAt } from '../../src/index.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createCapture, inspectShaders, readCanvas, replayCapture, type ReplayMeta } from '../../src/devtools/index.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 160, H = 90, FRAMES = 40, WARMUP = 30;
const META: ReplayMeta = { scene: 'boxes', sceneHash: '1', backend, width: W, height: H };

const MATERIALS = {
  flat: { unlit: true, color: [1, 0.3, 0.2] as [number, number, number] },
  lit: { color: [0.3, 0.8, 0.4] as [number, number, number], roughness: 0.4 },
};

const shape = box(1, 1, 1);
const mesh = buildMesh({ name: 'box', positions: shape.positions, indices: shape.indices, normals: shape.normals });
const statics = Array.from({ length: 6 }, (_, i) => ({ mesh: 0, position: [(i % 3) * 2 - 2, i < 3 ? -1 : 1, 0] as [number, number, number], materials: [i % 2] }));

async function open(flat: [number, number, number] = MATERIALS.flat.color) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { renderScale: 1 });
  const scene = await engine.createScene({ meshes: [mesh], materials: [{ ...MATERIALS.flat, color: flat }, MATERIALS.lit], statics });
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.05 });
  const draw = (index: number): void => {
    lookAt(camera, Math.sin(index / 20) * 5, 2, Math.cos(index / 20) * 5, 0, 0, 0);
    engine.frame(scene, camera, index * 16);
  };
  return { canvas, engine, scene, camera, draw, close: () => { engine.destroy(); canvas.remove(); } };
}

const next = () => new Promise(resolve => requestAnimationFrame(resolve));

async function inspect(): Promise<void> {
  const inspector = inspectShaders();
  inspector.declare('level', { materials: MATERIALS });
  const run = await inspector.load('level', { materials: MATERIALS }, () => open());
  inspector.attach(run.engine);
  for (let i = 0; i < 5; i++) { run.draw(i); await next(); }
  const first = inspector.report();
  check('coverage of a scene prepared at load', first.coverage.status === 'pass', { reasons: first.coverage.reasons.join('; '), events: first.events.length });
  const forward = first.variants.filter(v => v.event.traits.category === 'forward');
  check('every forward variant traced to a material', forward.length > 0 && forward.every(v => v.materials.length > 0), {
    forward: forward.length, unexpected: first.unexpected.map(u => `${u.reason} ${u.event.key} ${u.nearest?.differences.join()}`).join('; '),
  });
  check('both materials answered', first.unprepared.length === 0, { unprepared: first.unprepared.join() });
  check('a variant was seen in use', first.variants.some(v => v.event.firstUse !== null), {});

  const declared = { wall: MATERIALS.flat };
  const second = await inspector.load('second', { materials: declared }, () => run.engine.createScene({
    meshes: [mesh], materials: [{ ...MATERIALS.flat, alphaMode: 'mask' }], statics: [{ mesh: 0, position: [0, 0, 0] }],
  }));
  run.engine.frame(second, run.camera, 100);
  const odd = inspector.report().unexpected.filter(u => u.reason === 'not-declared');
  check('an undeclared variant names its nearest material and the difference', odd.length > 0
    && odd.every(u => u.nearest !== null && u.nearest.differences.some(d => d.includes('mask'))), {
    found: odd.map(u => `${u.event.loads.join()} ${u.nearest?.material} ${u.nearest?.differences.join()}`).join('; '),
  });
  check('no GPU errors while inspected', run.engine.stats.gpuErrors === 0, { errors: run.engine.stats.gpuErrors });
  inspector.stop();
  run.close();
}

async function replay(): Promise<void> {
  const recording = await open();
  const capture = createCapture({ meta: META, warmupFrames: WARMUP });
  let lit = 0;
  for (let i = 0; i < FRAMES; i++) {
    recording.draw(i);
    capture.frame(i * 16, recording.camera.viewProj);
    if (i === WARMUP + 2 || i === FRAMES - 1) {
      const image = readCanvas(recording.canvas);
      for (let p = 0; p < image.data.length; p += 4) if (image.data[p] > 100) lit++;
      capture.checkpoint(image);
    }
    await next();
  }
  recording.close();
  const file = capture.finish();
  check('the captured pictures show the boxes', lit > 100, { lit });

  const run = async (meta: ReplayMeta, color?: [number, number, number]) => {
    let fresh: Awaited<ReturnType<typeof open>> | null = null;
    const result = await replayCapture(file, {
      meta,
      reset: async () => { fresh = await open(color); },
      frame: async (_recorded, index) => { await next(); fresh!.draw(index); return { revision: 0 }; },
      image: () => readCanvas(fresh!.canvas),
    });
    (fresh as Awaited<ReturnType<typeof open>> | null)?.close();
    return result;
  };
  const same = await run(META);
  check('replay on a fresh engine matches', same.status === 'match' && same.checkpoints.length === 2, { status: same.status, reasons: same.reasons.join('; ') });
  const changed = await run(META, [0.2, 0.3, 1]);
  check('a changed colour differs', changed.status === 'different', { status: changed.status, reasons: changed.reasons.join('; ') });
  const other = await run({ ...META, sceneHash: '2' });
  check('another scene hash is refused', other.status === 'refused' && other.checkpoints.length === 0, { status: other.status, reasons: other.reasons.join('; ') });
}

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  await inspect();
  await replay();
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
