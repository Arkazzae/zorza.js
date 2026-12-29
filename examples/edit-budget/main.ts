// Calibrating a scene edit's slice budget (RFC 22 E4, CommitOptions.budgetMs): on a fresh editable scene each time,
// one edit adds STATICS statics over a grid of chunks, committed with each budget in turn and with none (one slice),
// while requestAnimationFrame draws. For each it reports the frame intervals while the edit prepared (worst and p99),
// how long it took to publish, and the report's slices and longest slice. Checks, with a budget: a frame drawn for
// each slice, and frames that keep coming (the median interval near the one before the edit, and with 2 and 4 ms few
// long ones). The worst interval is reported and not checked: one hitch of a busy machine would fail it.
//   node tools/build.ts && node tools/shot.ts --page examples/edit-budget/index.html --frames 3 [--url-params backend=webgl2]

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type StaticInstanceDesc } from '../../src/index.ts';
import { lookAt } from '../../src/index.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const STATICS = Number(params.get('statics') ?? 6000);
const BUDGETS = [2, 4, 8, 0];

const quad = (name: string) => buildMesh({ name, positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile'), quad('slab'), quad('plate')];
const MATERIALS = [{ name: 'a' }, { name: 'b', color: [0.5, 0.6, 0.7] as [number, number, number] }];
/** STATICS statics over a 30 × 30 grid of 16 m chunks. */
const statics: StaticInstanceDesc[] = Array.from({ length: STATICS }, (_, k) => ({
  mesh: k % 3, position: [(k % 30) * 16 + (k % 7), 0, (Math.floor(k / 30) % 30) * 16 + (k % 5)], ...(k % 3 === 0 ? { materials: [1] } : {}),
}));

const raf = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
const at = (xs: number[], q: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))] ?? 0;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const results: Record<string, Record<string, number>> = {};
  for (const budget of BUDGETS) {
    const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high' });
    const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    const camera = engine.createCamera();
    lookAt(camera, 240, 120, 520, 240, 0, 240);
    // A second of frames first, so the intervals measured are the edit's, not the start's.
    const idle: number[] = [];
    let before = await raf();
    for (let k = 0; k < 60; k++) {
      const now = await raf();
      idle.push(now - before);
      before = now;
      engine.frame(scene, camera, now);
    }
    const edit = scene.edit();
    edit.addStatics(statics);
    // The frame before the commit: the prepare starts in the commit's microtasks, so its first slice falls before the
    // next frame, whose interval must count it.
    let last = await raf();
    engine.frame(scene, camera, last);
    const t0 = performance.now();
    const done = edit.commit(budget > 0 ? { budgetMs: budget } : { budgetMs: 1e6 });
    let published = false;
    void done.then(() => { published = true; });
    const intervals: number[] = [];
    while (!published) {
      const now = await raf();
      intervals.push(now - last);
      last = now;
      engine.frame(scene, camera, now);
    }
    const report = await done;
    results[budget > 0 ? `${budget} ms` : 'none'] = {
      frames: intervals.length, idleMs: Math.round(at(idle, 0.5) * 10) / 10, medianMs: Math.round(at(intervals, 0.5) * 10) / 10,
      longFrames: intervals.filter((x) => x > 2.5 * at(idle, 0.5)).length,
      worstMs: Math.round(Math.max(...intervals) * 10) / 10, p99Ms: Math.round(at(intervals, 0.99) * 10) / 10,
      publishMs: Math.round(performance.now() - t0), slices: report.slices, longestSliceMs: Math.round(report.longestSliceMs * 10) / 10,
    };
    engine.destroy();
  }
  harness.stats.results = results;
  harness.stats.backend = BACKEND;
  console.log(JSON.stringify(results));
  // WebGL 2 prepares in one slice (statics spawn when the edit publishes), so there is no budget to hold it to.
  for (const budget of BACKEND === 'webgpu' ? BUDGETS.filter((b) => b > 0) : []) {
    const r = results[`${budget} ms`];
    check(`${budget} ms: a frame was drawn for each slice`, r.frames >= r.slices - 1, r);
    check(`${budget} ms: the median frame interval while the edit prepared stayed near the idle one`, r.medianMs <= 2 * r.idleMs, r);
    // 8 ms and a frame's own work do not fit 16.7 ms on a busy machine: its long intervals are reported only.
    if (budget < 8) check(`${budget} ms: few frame intervals while the edit prepared were long`, r.longFrames <= Math.max(3, r.frames / 5), r);
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
