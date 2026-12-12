import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh, sphere } from '../../src/asset/geometry.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { display, metrics, percentiles, playback } from './profiler.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const timestamps = params.get('timers') !== '0';
const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

async function run() {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { tier: 'medium', backend, timestamps, onError: fail });
  const visibility = () => player.hide(document.hidden);
  let split = false;
  const camera = engine.createCamera(), side = engine.createCamera({ position: [2, 1, 4], target: [0, 0, 0] });
  const queue = await engine.prepareFrameQueue?.();
  const shape = sphere(0.52, 32, 24);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'orb', positions: shape.positions, normals: shape.normals, indices: shape.indices })],
    materials: [{ name: 'jade', metallicFactor: 0.35, roughnessFactor: 0.24, baseColorFactor: [0.09, 0.62, 0.44, 1] }],
    statics: Array.from({ length: 15 }, (_, i) => ({ mesh: 0, position: [(i % 5 - 2) * 1.16, Math.floor(i / 5) * 1.16 - 1.16, 0] })),
    lights: [{ kind: 'point', position: [2, 2, 2], color: [1, 0.8, 0.5], intensity: 30, range: 8 }],
  });
  const views = await engine.prepareViews(scene, [
    { camera, rect: { x: 0, y: 0, width: 240, height: 200 } },
    { camera: side, rect: { x: 240, y: 0, width: 240, height: 200 } },
  ]);
  let errors = 0, late = 0;
  const player = playback(queue, (elapsed, t) => {
    lookAt(camera, Math.sin(t * 0.002), 0.25, 4.7, 0, 0, 0);
    if (split) engine.frameViews(scene, views, elapsed);
    else engine.frame(scene, camera, elapsed);
    late += engine.stats.lateCompiles;
    errors += engine.stats.gpuErrors;
    return engine.stats;
  });
  const rows = player.profile.rows;
  const collect = async (count: number) => {
    let stalled = 0;
    while (rows.length < count) {
      const now = await raf();
      if (player.stopped) throw new Error('device lost during sampling');
      if (player.step(now, split ? null : 0)) stalled = 0;
      else if (!document.hidden && ++stalled > 180) throw new Error('frame queue did not become available');
    }
  };
  document.addEventListener('visibilitychange', visibility);
  visibility();
  try {
    harness.stats.backend = engine.backend;
    if (queue?.available) {
      // Saturate within one task. Aborting a wait never releases its slot early.
      const draw = () => engine.frame(scene, camera, 0);
      const abort = new AbortController();
      const a = queue.trySubmit(draw, abort.signal), b = queue.trySubmit(draw);
      abort.abort();
      const before = engine.stats.frame, blocked = queue.trySubmit(draw) === null;
      const peak = queue.pending;
      const [first, second] = await Promise.all([a, b]);
      while (queue.pending) await raf();
      check('two live fences apply back-pressure', peak === 2 && blocked && before === engine.stats.frame
        && first === 'cancelled' && second === 'complete', { peak, blocked, first: String(first), second: String(second) });
    } else harness.stats.fallback = 'no frame queue';
    await collect(4);
    const frame = engine.stats.frame, time = player.time;
    player.pause(true);
    const paused = !player.step(await raf());
    player.hide(true);
    player.pause(false);
    const hidden = !player.step(await raf());
    visibility();
    await collect(1);
    check('pause and visibility freeze both clocks', paused && hidden && engine.stats.frame === frame + 1
      && player.time === time && rows[0].intervalMs === null, { paused, hidden, frame, time, resumed: player.time });

    player.seek(750);
    engine.cut();
    await collect(1);
    check('seek starts a clean window', player.time === 750 && rows[0].intervalMs === null
      && rows[0].gpuMs === null, { playhead: player.time, readback: rows[0].readback });
    split = true;
    views.cut(0);
    player.reset();
    await collect(3);
    check('prepared views have no GPU sample', rows.every(r => r.view === null && r.gpuMs === null)
      && display(percentiles(rows, 'gpuMs').p50) === '—', { samples: rows.length, gpu: display(percentiles(rows, 'gpuMs').p50) });
    split = false;
    views.release();
    engine.cut();
    const beforeResize = engine.stats.frame;
    engine.resize(512, 216, 1);
    player.reset();
    await collect(2);
    check('resize excludes previous frames', engine.stats.width === 512 && rows[0].intervalMs === null
      && engine.stats.height === 216 && rows[0].frame === beforeResize + 1, { width: engine.stats.width, first: rows[0].frame });
    player.pace(24);
    await collect(3);
    check('pacing skips early callbacks', rows[0].intervalMs === null && rows.slice(1).every(r => r.intervalMs! >= 24),
      { gap: rows[1].intervalMs! });
    player.pace(0);
    await collect(40);
    const summary = Object.fromEntries(metrics.map(key => [key, percentiles(rows, key)]));
    const { gpuMs, intervalMs } = summary;
    const tagged = rows.filter(r => r.arrivedOn !== null);
    check('distinct source frames in this measurement window', tagged.every(r => r.view === 0 && r.arrivedOn! >= r.frame
      && rows.some(s => s.frame === r.arrivedOn && s.readback === 'fresh')) && gpuMs.count === tagged.length
      && rows.filter(r => r.readback === 'fresh').length === tagged.length, { tagged: tagged.length });
    check('timestamp availability matches the report', engine.stats.timestampQuery && timestamps ? gpuMs.count > 0 : gpuMs.count === 0,
      { timestampQuery: engine.stats.timestampQuery, count: gpuMs.count, median: display(gpuMs.p50) });
    check('frame intervals and separate CPU spans', intervalMs.count === rows.length - 1
      && rows.every(r => r.wallMs + 1e-5 >= r.cpuMs && r.cpuMs >= 0 && r.drawCalls > 0 && r.triangles > 0)
      && errors === 0 && late === 0, { count: intervalMs.count, errors, late });
    const snapshot = canvas.cloneNode() as HTMLCanvasElement;
    snapshot.getContext('2d')!.drawImage(canvas, 0, 0);
    canvas.replaceWith(snapshot);
    harness.stats.trace = rows;
    harness.stats.percentiles = summary;
    document.getElementById('status')!.textContent = engine.backend + '  ·  40 frames  ·  ' + tagged.length + ' GPU timestamps';
    const labels = { intervalMs: 'Interval', wallMs: 'Caller', cpuMs: 'Engine CPU', updateMs: 'Update', renderMs: 'Render', gpuMs: 'GPU span' };
    document.getElementById('report')!.textContent = ['Milliseconds      p50     p95     p99', ...metrics.map(key => {
      const sample = summary[key];
      return labels[key].padEnd(13) + [sample.p50, sample.p95, sample.p99].map(n => display(n).padStart(8)).join('');
    })].join('\n');
  } finally {
    document.removeEventListener('visibilitychange', visibility);
    engine.destroy();
  }
  check('teardown retires all pending work', !queue || (!queue.available && queue.pending === 0), { pending: queue?.pending ?? 0 });
  harness.stats.checks = checks;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
