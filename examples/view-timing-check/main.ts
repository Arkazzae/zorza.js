// A view list timed on a real card (plan 0.9.0, P0-2): two camera views side by side, recorded by the devtools trace
// (attach), one row per view. The wide view draws a grid of boxes under many lights, the narrow one the same from
// above with an upscaled temporal history. Checked: two rows a frame in order, the marks of a view's cut and of the
// engine's, GPU time in the rows where the backend has timer queries, the wide view costing more than the narrow one,
// and an exported trace that reads back. The page shows one line per view with its median and 95th percentile.
//   node tools/build.ts && node tools/shot.ts --page examples/view-timing-check/index.html --frames 3 [--url-params backend=webgl2]

import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { attach, createTrace, exportTrace, readTrace, statistics } from '../../src/devtools/index.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 1600, H = 900, NARROW = 320, FRAMES = 150, CUT = 100;
const fix = (v: number | null): number => (v === null ? -1 : +v.toFixed(3));

function content(): SceneContent {
  const g = boxGeometry(0.6, 0.6, 0.6);
  const statics: { mesh: number; position: number[]; visibility?: number }[] = [];
  for (let x = 0; x < 20; x++) for (let z = 0; z < 20; z++) statics.push({ mesh: 0, position: [x - 10, 0.3, -z] });
  // Blended sheets over the whole of the wide view, left out of the narrow one by its mask: fill the wide view alone
  // pays for, so that the two rows differ by far more than a timer's noise.
  const sheet = buildMesh({
    name: 'sheet', positions: [-8, -5, 0, 8, -5, 0, 8, 5, 0, -8, 5, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3], material: 1,
  });
  for (let i = 0; i < 60; i++) statics.push({ mesh: 1, position: [0, 1.5, 1 + i * 0.02], visibility: 1 });
  return {
    meshes: [buildMesh({ name: 'box', positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material: 0 }), sheet],
    materials: [{ name: 'stone', color: [0.6, 0.6, 0.65], roughness: 0.5 }, { name: 'haze', color: [0.5, 0.6, 0.8], alpha: 0.02, alphaMode: 'blend' }],
    statics,
    lights: [
      { kind: 'directional', direction: [-0.4, -1, -0.6], color: [1, 1, 1], intensity: 2 },
      ...Array.from({ length: 64 }, (_, i) => ({ kind: 'point', position: [(i % 8) * 2.5 - 9, 1.4, -(i >> 3) * 2.5], color: [0.5, 0.4, 0.3], intensity: 2, range: 6 })),
    ],
  } as unknown as SceneContent;
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  canvas.style.width = '800px';
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  harness.stats.backend = engine.backend;
  const scene = await engine.createScene(content());
  const wide = engine.createCamera(), above = engine.createCamera();
  lookAt(wide, 0, 3, 5, 0, 0, -6);
  lookAt(above, 0, 14, -8, 0, 0, -10);
  const views = await engine.prepareViews(scene, [
    { camera: wide, rect: { x: 0, y: 0, width: W - NARROW, height: H } },
    { camera: above, rect: { x: W - NARROW, y: 0, width: NARROW, height: H / 2 }, temporalScale: 1, mask: 2 },
  ]);
  const trace = createTrace({ capacity: FRAMES * 2 });
  const attachment = attach(engine, trace);
  let cutFrame = 0;
  for (let f = 1; f <= FRAMES; f++) {
    await new Promise(requestAnimationFrame);
    if (f === CUT) { views.cut(1); cutFrame = engine.stats.frame + 1; }
    if (f === CUT + 10) { engine.cut(); }
    engine.frameViews(scene, views, f * (1000 / 60));
  }
  // GPU times come back a few frames late, so the last rows have none yet.
  const rows = trace.frames();
  const timers = views.gpu(0) !== null;
  attachment.detach();
  harness.stats.timers = timers;

  check('backend', engine.backend === BACKEND, { backend: engine.backend });
  const inOrder = rows.length === FRAMES * 2 && rows.every((r, i) => r.view === i % 2 && r.frame === rows[i - (i % 2)].frame);
  check('two rows a frame, one for each view', inOrder, { rows: rows.length });
  const marked = rows.filter((r) => r.marks.includes('historyReset'));
  check("a view's cut marks its row", marked.some((r) => r.view === 1 && r.frame === cutFrame), { marked: marked.map((r) => `${r.frame}:${r.view}`).join(' ').slice(0, 200), cutFrame });
  check("the engine's cut marks a row", rows.some((r) => r.marks.includes('cut')), {});

  const table: Record<string, Record<string, number>> = {};
  harness.stats.table = table;
  for (const view of [0, 1]) {
    const mine = rows.filter((r) => r.view === view), s = statistics(mine);
    table[`view ${view}`] = { rows: mine.length, timed: s.gpu.count, gpuP50: fix(s.gpu.p50), gpuP95: fix(s.gpu.p95), drawCalls: mine[mine.length - 1].drawCalls };
    const line = document.createElement('pre');
    line.textContent = `view ${view}: ${JSON.stringify(table[`view ${view}`])}`;
    document.body.append(line);
  }
  if (timers) {
    const [a, b] = [table['view 0'], table['view 1']];
    // A WebGL 2 timer query measures one frame at a time, so not every frame is timed there.
    check('rows have their GPU time', a.timed > FRAMES * 0.3 && b.timed > FRAMES * 0.3, { wide: a.timed, narrow: b.timed });
    check('the wide view costs more than the narrow one', a.gpuP50 > b.gpuP50 && b.gpuP50 > 0, { wide: a.gpuP50, narrow: b.gpuP50 });
  } else check('without timer queries no row claims a time', rows.every((r) => r.gpuMs === null), {});

  const file = readTrace(exportTrace(trace));
  check('the trace reads back', file.frames.length >= rows.length, { frames: file.frames.length, instrumentation: file.instrumentation.join(' ') });
  check('no errors', engine.stats.gpuErrors === 0 && reports.length === 0, { reports: reports.join('; ').slice(0, 300) });
}

try {
  await main();
} catch (error) {
  check('the page ran', false, { error: error instanceof Error ? `${error.message} ${error.stack?.slice(0, 400)}` : String(error) });
}
finishChecks();
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
