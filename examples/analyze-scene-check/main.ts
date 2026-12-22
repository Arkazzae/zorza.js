// The performance advisor on a real device, on both backends. Three planted faults and a clean control:
// a shadowed sun whose cascades are drawn again every frame (the refresh frames and the shadow trial), an update that
// stalls on one frame of the track (the frame and its phase), and a scene that a load leaves behind (its owner).
// `?timers=0` turns GPU timing off: CPU evidence has to stay and GPU attribution to be flagged.
import { createEngine, lookAt } from '../../src/index.ts';
import { sphere, plane } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { adviceText, analyzeScene, engineRun, engineSwitches, inspectMemory, readCanvas, type Advice, type AdvisorSwitch } from '../../src/devtools/index.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const query = new URLSearchParams(location.search);
const backend = query.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const timers = query.get('timers') !== '0';
const W = 640, H = 360, FRAMES = 48, WARMUP = 12, SPIKE = 30;

const ball = sphere(0.45, 64, 48);
const floor = plane({ width: 40, height: 40 });
const meshes = [ball, floor].map((g, i) => buildMesh({ name: i ? 'floor' : 'ball', positions: g.positions, indices: g.indices, normals: g.normals }));
const materials = { ball: { color: [0.7, 0.4, 0.2] as [number, number, number], roughness: 0.5 }, floor: { color: [0.5, 0.5, 0.55] as [number, number, number] } };
const content = (shadows: boolean) => ({
  meshes, materials,
  statics: [{ mesh: 1, position: [0, 0, 0] as [number, number, number], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] as [number, number, number, number], materials: [1] }],
  lights: { sun: { kind: 'directional' as const, direction: [0.4, -1, 0.3] as [number, number, number], intensity: 3, castShadows: shadows } },
});

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  // Before the engine, so that every scope is seen.
  const inspector = inspectMemory();
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'ultra', backend, fixedDt: 1 / 60, timestamps: timers });
  const scene = await engine.createScene(content(true), { dynamicCapacity: 600 });
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.1 });
  // 576 casters that move every frame: each cascade is drawn again, so the refresh is a real share of the frame.
  const casters = Array.from({ length: 576 }, (_, i) => scene.add(0, { position: [(i % 24) - 11.5, 0.5, Math.floor(i / 24) - 11.5], materials: [0] }));
  let spike = false, spikeFrame = 0;
  const update = (index: number) => () => {
    for (let i = 0; i < casters.length; i++) casters[i].position.y = 0.6 + 0.3 * Math.sin(index / 9 + i);
    if (spike && spikeFrame === 0 && index === SPIKE + WARMUP) {
      // The update runs before the engine counts its frame.
      spikeFrame = engine.stats.frame + 1;
      const until = performance.now() + 60;
      while (performance.now() < until);
    }
  };
  // A slow camera turn.
  const draw = (index: number): void => {
    const a = 0.6 + index / 200;
    lookAt(camera, Math.sin(a) * 18, 9, Math.cos(a) * 18, 0, 0, 0);
    engine.frame(scene, camera, index * 16, update(index));
  };
  const next = () => new Promise(resolve => requestAnimationFrame(resolve));
  const run = engineRun(engine, { reset: () => { engine.cut(); }, frame: draw, frames: FRAMES, warmup: WARMUP });
  const image = async () => {
    await next();
    draw(0);
    return readCanvas(canvas);
  };
  const idle = (id: string, kind: AdvisorSwitch['kind']): AdvisorSwitch => ({ id, kind, change: 'nothing', apply: () => () => {} });
  const summary = (name: string, advice: Advice) => {
    harness.stats[name] = {
      status: advice.status, gpu: advice.gpu, original: advice.original, noise: advice.noise,
      findings: advice.findings.map(f => ({ id: f.id, status: f.status, saving: f.saving, pass: f.pass, quality: f.quality, detail: f.detail })),
      candidates: advice.candidates.map(c => ({ source: c.source, name: c.name, over: c.over, ordinary: c.ordinary, frames: c.frames.slice(0, 5) })),
      skipped: advice.skipped.map(k => k.id), retained: advice.retained?.length ?? null,
    };
  };

  // 1. The costly shadow refresh. A budget below any frame, so that the trials run on every machine.
  const before = await image();
  const switches = (await engineSwitches(engine, { scene })).filter(s => s.id === 'shadows-off' || s.id === 'resolution');
  // The median: a shared machine stalls whole frames, and p95 of a sub-millisecond frame follows the stalls.
  const shadow = await analyzeScene({ run, image, switches }, { budgetMs: 0.05, percentile: 50 });
  summary('shadow', shadow);
  const after = await image();
  let differ = 0;
  for (let p = 0; p < before.data.length; p++) if (Math.abs(before.data[p] - after.data[p]) > 2) differ++;
  check('every setting is back after the trials', differ === 0 && engine.post.renderScale === 1 && !engine.post.dynamicResolution,
    { differ, renderScale: engine.post.renderScale });
  const refresh = shadow.candidates.find(c => c.source === 'shadow-refresh');
  check('the trace names the shadow refresh and its frames', refresh !== undefined && refresh.frames.length > 0, { name: refresh?.name ?? 'none', over: refresh?.over ?? 0 });
  const trial = shadow.findings.find(f => f.id === 'shadows-off');
  check('the shadow trial ran and measured a saving', trial?.saving != null, { status: trial?.status ?? 'missing', savedMs: trial?.saving?.medianMs ?? 0, detail: trial?.detail ?? '' });
  check('the shadow trial shows its quality difference', (trial?.quality?.changed ?? 0) > 0, { changed: trial?.quality?.changed ?? -1 });
  if (timers && engine.stats.timestampQuery && backend === 'webgpu') {
    check('the shadow pass is named where the GPU is timed', shadow.gpu === 'measured' && trial?.pass?.name === 'shadow', { gpu: shadow.gpu, passMs: trial?.pass?.originalMs ?? 0 });
  } else if (timers && engine.stats.timestampQuery) {
    // WebGL 2 times whole frames, so no pass is named.
    check('no pass is named where only the frame is timed', shadow.gpu === 'measured' && trial?.pass === null
      && shadow.notes.some(n => n.includes('whole frames only')), { gpu: shadow.gpu });
  } else {
    check('GPU attribution is flagged unavailable without timers', shadow.gpu === 'unavailable' && trial?.pass === null
      && shadow.skipped.some(k => k.id === 'resolution' && k.reason.includes('not measured')), { gpu: shadow.gpu });
  }
  harness.stats.text = await adviceText(shadow);

  // 2. The CPU update spike: one frame of the track stalls 60 ms.
  spike = true;
  const stalled = await run();
  spike = false;
  const spiked = await analyzeScene({ trace: stalled }, { budgetMs: 45 });
  summary('spike', spiked);
  const phase = spiked.candidates.find(c => c.source === 'cpu' && c.name === 'update');
  check('the update spike names its frame and phase', spiked.affected.length === 1 && spiked.affected[0].frame === spikeFrame && phase?.frames[0] === spikeFrame,
    { planted: spikeFrame, affected: spiked.affected.map(f => f.frame).join(), updateMs: phase?.over ?? 0 });

  // 3. A clean control: probes that change nothing, then a load that releases everything and one that does not.
  const clean = await analyzeScene(
    { run, switches: [idle('gi-probe', 'gi'), idle('batching-probe', 'batching'), idle('culling-probe', 'culling')] }, { budgetMs: 0.05, percentile: 50 });
  summary('clean', clean);
  check('a clean control confirms nothing', clean.findings.length === 3 && clean.findings.every(f => f.status !== 'confirmed'),
    { statuses: clean.findings.map(f => f.status).join() });

  const cycle = (release: boolean) => async () => {
    const loaded = await engine.createScene(content(false));
    if (release) loaded.destroy();
  };
  const within = { trace: stalled };
  const freed = await analyzeScene({ ...within, memory: { snapshot: () => inspector.snapshot(), cycle: cycle(true) } }, { budgetMs: 1000 });
  check('a released load retains nothing', freed.retained?.length === 0, { retained: freed.retained?.length ?? -1 });
  const leaked = await analyzeScene({ ...within, memory: { snapshot: () => inspector.snapshot(), cycle: cycle(false) } }, { budgetMs: 1000 });
  const held = leaked.retained?.filter(r => r.status === 'confirmed') ?? [];
  check('a retained load is named with its owner', held.length > 0 && held.every(r => r.owners.every(o => o.startsWith('scene'))),
    { resources: held.length, first: held.length ? `${held[0].label} of ${held[0].owners.join()}` : 'none' });
  harness.stats.retained = held.map(r => ({ label: r.label, bytes: r.bytes, owners: r.owners }));

  check('no GPU errors', engine.stats.gpuErrors === 0, { errors: engine.stats.gpuErrors });
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
