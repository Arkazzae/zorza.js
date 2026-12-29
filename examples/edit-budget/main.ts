// Calibrating a scene edit's slice budget (RFC 22 E4, CommitOptions.budgetMs): on a fresh editable scene each time,
// one edit adds STATICS statics over a grid of chunks, committed with each budget in turn and with none (one slice),
// while requestAnimationFrame draws. For each it reports the frame intervals while the edit prepared (median, long ones,
// worst, p99), how long it took to publish, and the report's slices and longest slice. It checks what holds on a busy
// machine: a frame drawn for each slice, more slices the smaller the budget, and the added statics published. The
// intervals are not checked: a shared GPU delays frames whatever the slices do. They are measured with the card to
// itself (6000 statics, 4 ms: median 16.7 ms, 4 of 28 intervals long).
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
    edit.addStatics(statics.map((s) => ({ ...s, group: 1 })));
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
    // Removing their group again says every one is there.
    const removal = scene.edit();
    removal.removeStatics(1);
    const { removedStatics } = await removal.commit({ budgetMs: 1e6 });
    check(`${budget > 0 ? `${budget} ms` : 'none'}: every added static was published`, edit.state === 'published' && removedStatics === STATICS, { removedStatics });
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
  // The report has no time for each slice, and the longest holds any pre-emption or long uncut step, so that the budget
  // is kept shows in the counts: the less a slice may take, the more of them the same work needs.
  let fewer = 1;
  for (const budget of BACKEND === 'webgpu' ? BUDGETS.filter((b) => b > 0).reverse() : []) {
    const r = results[`${budget} ms`];
    check(`${budget} ms: a frame was drawn for each slice`, r.frames >= r.slices - 1, r);
    check(`${budget} ms: more slices than with a larger budget`, r.slices > fewer, r);
    fewer = r.slices;
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
