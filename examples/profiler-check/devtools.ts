// Checks zorzajs/devtools against a live engine and measures what collection costs on a CPU-bound stress scene.
// ?backend=webgl2, ?timers=0, ?overlay=1 (leave the overlay open), ?overhead=0 (checks only).
import { createEngine } from '../../src/index.ts';
import { buildMesh, sphere } from '../../src/asset/geometry.ts';
import { attach, createTrace, exportTrace, openOverlay, readTrace, statistics } from '../../src/devtools/index.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const timestamps = params.get('timers') !== '0';
const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
/** Moving instances: enough that transforms, culling and the draw list dominate the CPU frame. */
const MOVERS = 4000;
const PAIRS = 10, BLOCK = 60;

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round = (v: number): number => Math.round(v * 1000) / 1000;

async function run() {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { tier: 'medium', backend, timestamps, onError: fail });
  const camera = engine.createCamera({ position: [0, 14, 30], target: [0, 0, 0] });
  const shape = sphere(0.25, 8, 6);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'orb', positions: shape.positions, normals: shape.normals, indices: shape.indices })],
    materials: [{ name: 'jade', metallic: 0.3, roughness: 0.4, color: [0.09, 0.62, 0.44] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
  }, { dynamicCapacity: MOVERS });
  const movers = Array.from({ length: MOVERS }, (_, i) =>
    scene.add('orb', { position: [(i % 80 - 40) * 0.6, 0, (Math.floor(i / 80) - 25) * 0.6] }));
  const update = (_dt: number, time: number) => {
    for (let i = 0; i < movers.length; i++) movers[i].position.y = Math.sin(time * 2 + i * 0.1);
  };
  const frames = async (count: number) => { for (let i = 0; i < count; i++) engine.frame(scene, camera, await raf(), update); };
  await frames(60);

  const trace = createTrace();
  const original = engine.frame;
  const attachment = attach(engine, trace);
  const span = trace.span('wave');
  span.end();
  for (let i = 0; i < 90; i++) {
    const now = await raf();
    trace.span('wave');
    engine.frame(scene, camera, now, update);
    span.end();
  }
  engine.cut();
  await frames(2);
  const rows = trace.frames();
  const gpu = rows.filter(r => r.gpuMs !== null);
  // Both backends time a single camera where they can: WebGL 2 needs its disjoint-timer extension.
  const expectGpu = timestamps && engine.stats.timestampQuery;
  check('every draw has a row with an interval and caller time', rows.length === 92
    && rows.slice(1).every(r => r.intervalMs! > 0 && r.callerMs! >= 0 && r.cpuMs.total > 0 && r.drawCalls > 0), { rows: rows.length });
  check('GPU time is attributed to earlier frames, or missing', expectGpu
    ? gpu.length > 40 && gpu.every(r => r.gpuMs! > 0 && r.arrivedOn! > r.frame)
    : gpu.length === 0, { expected: expectGpu, samples: gpu.length, dropped: trace.counters.dropped });
  check('cut and application span are recorded', rows[90].marks.includes('cut') && rows.slice(1, 90).every(r => r.spans.wave !== undefined),
    { marks: rows[90].marks.join(' ') });
  const file = readTrace(exportTrace(trace));
  check('the exported trace reads back', file.frames.length === 92 && file.meta.backend === engine.backend
    && file.meta.adapter !== null && file.samples.gpu === gpu.length, { gpu: file.samples.gpu });
  const overlay = await openOverlay(trace, { spikeMs: Infinity });
  overlay.pause(90);
  check('the overlay shows the selected frame', overlay.element.textContent!.includes('selected') && overlay.element.isConnected, {});
  const tracks = overlay.element.querySelector('canvas')!;
  const pixels = tracks.getContext('2d')!.getImageData(0, 0, tracks.width, tracks.height).data;
  let painted = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) painted++;
  // With Chrome's Vulkan switches on Linux a 2D canvas can read back empty; a plain rectangle tells the two apart.
  const control = document.createElement('canvas').getContext('2d')!;
  control.fillRect(0, 0, 4, 4);
  const readable = control.getImageData(0, 0, 1, 1).data[3] > 0;
  check('the overlay draws its tracks', !readable || painted > 500, { painted, readable });
  overlay.destroy();
  overlay.destroy();
  check('destroying the overlay removes it', !overlay.element.isConnected && !trace.paused, {});
  attachment.detach();
  attachment.detach();
  check('detaching twice restores the engine', engine.frame === original, {});
  harness.stats.backend = engine.backend;
  harness.stats.crossOriginIsolated = crossOriginIsolated;
  harness.stats.summary = statistics(rows);

  if (params.get('overhead') !== '0') await overhead();

  if (params.get('overlay') === '1') {
    const shown = createTrace();
    attach(engine, shown);
    for (let i = 0; i < 150; i++) {
      const now = await raf();
      if (i === 120) { const until = performance.now() + 40; while (performance.now() < until); }
      engine.frame(scene, camera, now, update);
    }
    const panel = await openOverlay(shown, { spikeMs: Infinity });
    panel.pause(120);
  }
  harness.stats.checks = checks;
  document.getElementById('status')!.textContent = engine.backend + '  ·  ' + gpu.length + ' GPU samples';
  document.getElementById('report')!.textContent = JSON.stringify(harness.stats.overhead ?? {}, null, 2);
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();

  /**
   * Blocks of frames with collection off (A) and on (B), in the order ABBA, and the same with collection off in both
   * for the noise (A/A). A block's value is the mean time of engine.frame without its slowest twentieth; a mean, since
   * a page without cross-origin isolation reads the clock in 0.1 ms steps.
   */
  async function overhead() {
    const block = async (on: boolean): Promise<number> => {
      const collecting = on ? attach(engine, createTrace()) : null;
      const times: number[] = [];
      for (let i = 0; i < BLOCK; i++) {
        const now = await raf();
        const t0 = performance.now();
        engine.frame(scene, camera, now, update);
        times.push(performance.now() - t0);
      }
      collecting?.detach();
      times.sort((a, b) => a - b);
      const kept = times.slice(0, Math.floor(BLOCK * 0.95));
      return kept.reduce((a, b) => a + b, 0) / kept.length;
    };
    const series = async (on: boolean) => {
      const a: number[] = [], b: number[] = [], delta: number[] = [];
      for (let pair = 0; pair < PAIRS; pair++) {
        const first = pair % 2 === 1;
        const x = await block(first && on), y = await block(!first && on);
        const off = first ? y : x, other = first ? x : y;
        a.push(off);
        b.push(other);
        delta.push((other - off) / off * 100);
      }
      return { offMs: round(median(a)), onMs: round(median(b)), deltaPercent: round(median(delta)), minPercent: round(Math.min(...delta)), maxPercent: round(Math.max(...delta)) };
    };
    await frames(120);
    const aa = await series(false), ab = await series(true);
    // The cost of recording alone, without the frame around it.
    const probe = createTrace(), input = probe.input, stats = engine.stats, n = 100_000;
    const held = stats.frame;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      stats.frame = held + i + 1;
      input[0] = i * 16.7;
      input[1] = 1;
      input[2] = NaN;
      probe.commit(stats, 0);
    }
    const recordUs = (performance.now() - t0) / n * 1000;
    stats.frame = held;
    harness.stats.overhead = {
      movers: MOVERS, pairs: PAIRS, framesPerBlock: BLOCK, offAndOff: aa, offAndCollecting: ab,
      recordMicroseconds: round(recordUs), recordPercentOfFrame: round(recordUs / 1000 / ab.offMs * 100),
    };
  }
}
void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
