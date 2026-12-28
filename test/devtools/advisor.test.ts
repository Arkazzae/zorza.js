// The performance advisor over fake hosts: a simulated clock with seeded noise stands in for the engine, so that the
// planted costs, and therefore the expected answers, are known without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adviceText, analyzeScene, createTrace, engineSwitches, readAdvice, type Advice, type AdvisorHost, type AdvisorOptions, type AdvisorRun,
  type AdvisorSwitch, type TraceFrame, type TraceStats,
} from '../../src/devtools/index.ts';
import type { MemorySnapshot } from '../../src/gpu/memory-inspector.ts';

/** mulberry32: a small seeded generator, so that every run of the suite sees the same noise. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = a + 0x6d2b79f5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const normal = (next: () => number): number => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
/** performance.now() without cross-origin isolation is coarse to 0.1 ms. */
const coarse = (v: number): number => Math.max(0.1, Math.round(v * 10) / 10);

const PHASES = { update: 0, frame: 0, transforms: 0, cull: 0, sort: 0, drawList: 0, encode: 0, render: 0, total: 0, shadow: 0, cluster: 0, lifecycle: 0, particles: 0 };
const PASSES = { main: null, output: null, shadow: null, bloom: null, dof: null, depth: null, glass: null, ambient: null };

interface Model {
  /** CPU ms of the frame before noise. */
  cpu?: number;
  update?: (frame: number) => number;
  /** GPU ms of the main pass; null: no timers. */
  gpu?: number | null;
  /** GPU ms of the shadow pass while shadows are on, and the frames that refresh them. */
  shadow?: (frame: number) => number;
  seed?: number;
  /** Per-run load factor, per-frame jitter, and the share of frames that stall. */
  runNoise?: number;
  frameNoise?: number;
  stalls?: number;
  drift?: number;
  frames?: number;
}

class Scene {
  runs = 0;
  shadows = true;
  scale = 1;
  applied: string[] = [];
  readonly model: Model;
  private readonly next: () => number;

  constructor(model: Model = {}) {
    this.model = model;
    this.next = random(model.seed ?? 1);
  }

  run = async (): Promise<AdvisorRun> => {
    const { cpu = 4, gpu = 8, update = () => 0, shadow, runNoise = 0.02, frameNoise = 0.05, stalls = 0.01, drift = 0, frames = 40 } = this.model;
    const next = this.next, load = (1 + runNoise * normal(next)) * (1 + drift * this.runs++);
    const rows: TraceFrame[] = [], counters = [];
    for (let i = 0; i < frames; i++) {
      const jitter = (): number => load * (1 + frameNoise * normal(next)) * (next() < stalls ? 3 : 1);
      const shadowMs = this.shadows && shadow ? shadow(i) : 0;
      const u = update(i), total = coarse(cpu * jitter() + u);
      const main = gpu === null ? null : coarse(gpu * this.scale * jitter());
      const span = main === null ? null : coarse(main + shadowMs);
      rows.push({
        run: 1, frame: i + 1, view: 0, now: i * 16, intervalMs: i === 0 ? null : 16, callerMs: null,
        cpuMs: { ...PHASES, update: u, shadow: this.shadows && shadow ? 0.2 : 0, total },
        gpuMs: span, gpuBeginMs: null, gpuEndMs: null,
        gpuPassMs: { ...PASSES, main, shadow: main !== null && shadowMs > 0 ? coarse(shadowMs) : null },
        arrivedOn: null, marks: [], spans: {}, skippedBefore: 0, warmup: false, drawCalls: 10, triangles: 100,
      });
      counters.push({ frame: i + 1, shadowViewsUpdated: shadowMs > 0 ? 4 : 0, shadowStaticRenders: shadowMs > 0 ? 4 : 0, uploadBytes: 64 });
    }
    return { rows, counters };
  };

  /** A switch of the fake scene. */
  toggle(id: string, kind: AdvisorSwitch['kind'], key: 'shadows' | 'scale', value: boolean | number): AdvisorSwitch {
    return {
      id, kind, change: `${key} = ${value}`,
      apply: () => {
        const before = this[key];
        (this as unknown as Record<string, unknown>)[key] = value;
        this.applied.push(`+${id}`);
        return () => { (this as unknown as Record<string, unknown>)[key] = before; this.applied.push(`-${id}`); };
      },
    };
  }

  /** A switch that changes nothing, as a probe of something that is not the cause. */
  idle(id: string, kind: AdvisorSwitch['kind']): AdvisorSwitch {
    return { id, kind, change: 'nothing', apply: () => () => {} };
  }

  host(switches: AdvisorSwitch[] = [this.toggle('shadows-off', 'shadows', 'shadows', false)]): AdvisorHost {
    return { run: this.run, switches };
  }
}

const finding = (advice: Advice, id: string) => advice.findings.find(f => f.id === id)!;
const confirmed = (advice: Advice) => advice.findings.filter(f => f.status === 'confirmed').map(f => f.id);

test('a costly shadow refresh is confirmed with its pass and frames, and the other probes are not', async () => {
  // Frames 8, 16, 24, … refresh the shadows: 14 ms on top of 8 ms of main pass, over a 16 ms budget.
  const scene = new Scene({ shadow: i => (i % 4 === 3 ? 14 : 0) });
  const advice = await analyzeScene(scene.host([
    scene.toggle('resolution', 'resolution', 'scale', 0.95), scene.toggle('shadows-off', 'shadows', 'shadows', false),
    scene.idle('batching', 'batching'),
  ]), { budgetMs: 16 });
  assert.equal(advice.status, 'analyzed');
  assert.deepEqual(confirmed(advice)[0], 'shadows-off');
  const found = finding(advice, 'shadows-off');
  // The planted cost: the p95 frame has 8 + 14 ms with shadows and about 8 ms without.
  assert.ok(found.saving!.medianMs > 11 && found.saving!.medianMs < 17, `saving ${found.saving!.medianMs}`);
  assert.ok(found.saving!.lowMs <= found.saving!.medianMs && found.saving!.medianMs <= found.saving!.highMs);
  assert.equal(found.saving!.pairs, 10);
  assert.equal(found.rounds.length, 2);
  assert.equal(found.pass!.name, 'shadow');
  assert.ok(found.frames.length > 0 && found.frames.every(f => f % 4 === 0), 'the trial is about the refresh frames');
  assert.ok(advice.affected.every(f => f.frame % 4 === 0), 'the refresh frames are the affected ones');
  const refresh = advice.candidates.find(c => c.source === 'shadow-refresh')!;
  assert.ok(refresh.frames.every(f => f % 4 === 0) && refresh.frames.length > 0);
  assert.equal(finding(advice, 'batching').status, 'unchanged');
  // Shadows come first, whatever order the host listed them in.
  assert.deepEqual(advice.findings.map(f => f.id).sort(), ['batching', 'resolution', 'shadows-off']);
  assert.equal(scene.applied[0], '+shadows-off');
  assert.equal(scene.shadows, true);
  assert.equal(scene.scale, 1);
  assert.match(found.reproduce, /apply 'shadows-off'.*5 pairs.*p95 of the work cost/);
  assert.ok(!('total' in advice), 'savings are never added');
});

test('a CPU update spike names its frame and phase, through a real trace', async () => {
  const trace = createTrace({ capacity: 40 });
  const stats = (frame: number, update: number): TraceStats => ({
    frame, tier: 'high', width: 64, height: 64, renderScale: 1, renderWidth: 64, renderHeight: 64, drawCalls: 3, triangles: 9,
    pipelines: 1, lateCompiles: 0, textureBytes: 0, bufferBytes: 0, sceneBuildMs: 0, timestampQuery: false, gpuSamples: 0,
    cpuMs: { ...PHASES, update, total: 2 + update }, gpuMs: { main: 0, output: 0, total: 0, shadow: 0, bloom: 0, dof: 0, depth: 0, glass: 0, ambient: 0 },
    taa: { historyFrames: 0, jitterX: 0, jitterY: 0 },
  });
  for (let i = 0; i < 40; i++) trace.record(i * 16, stats(100 + i, i === 17 ? 30 : 0.5));
  const advice = await analyzeScene({ trace: { rows: trace.frames() } }, { budgetMs: 16 });
  assert.equal(advice.status, 'candidates-only');
  assert.deepEqual(advice.affected.map(f => [f.frame, f.costMs]), [[117, 32]]);
  const spike = advice.candidates.find(c => c.source === 'cpu' && c.name === 'update')!;
  assert.deepEqual([spike.over, spike.ordinary, spike.frames], [30, 0.5, [117]]);
  assert.equal(advice.gpu, 'unavailable');
  assert.ok(advice.notes.some(n => n.includes('GPU attribution is unavailable')));
  assert.ok(advice.notes.some(n => n.includes('compare the candidates by hand')));
  assert.equal(advice.candidates.filter(c => c.source === 'gpu').length, 0);
});

test('a stall that cost the frame its GPU sample is still over budget', async () => {
  const run = await new Scene().run();
  const rows = run.rows.map(r => (r.frame === 9 ? { ...r, gpuMs: null, cpuMs: { ...r.cpuMs, update: 60, total: 64 } } : r));
  const advice = await analyzeScene({ trace: { rows } }, { budgetMs: 40 });
  assert.deepEqual(advice.affected.map(f => [f.frame, f.costMs]), [[9, 64]]);
});

/** A fake ledger: a load makes resources, a release drops them, except what `keep` holds on to. */
function memory(keep: (cycle: number) => boolean) {
  let id = 0, cycles = 0;
  const held: MemorySnapshot['resources'][number][] = [];
  const resource = (label: string, owner: string): MemorySnapshot['resources'][number] => ({
    id: ++id, owner, group: 'textures', counter: 'texture', kind: 'texture', label, format: 'rgba8unorm', width: 512, height: 512,
    depthOrLayers: 1, mips: 1, samples: 1, bytes: 1048576, ownerFrame: null, lastUsedFrame: null,
  });
  held.push(resource('environment', 'engine'));
  return {
    cycle: async () => {
      cycles++;
      if (keep(cycles)) held.push(resource('portrait', `scene ${cycles}`));
    },
    snapshot: (): MemorySnapshot => ({
      trackedBytes: held.length * 1048576, peakBytes: 0, counters: { bufferBytes: 0, textureBytes: 0, targetBytes: 0 }, deviceBytes: null,
      owners: [], resources: [...held],
    }),
  };
}

test('a retained resource is named with its owners; a cache that fills once is not confirmed', async () => {
  const quiet = new Scene({ cpu: 4, gpu: 4 });
  const leaky = await analyzeScene({ ...quiet.host(), memory: memory(() => true) }, { budgetMs: 33 });
  assert.equal(leaky.status, 'within-budget');
  assert.equal(leaky.findings.length, 0);
  assert.deepEqual(leaky.retained!.map(r => [r.label, r.status, r.owners, r.added]), [
    ['portrait', 'confirmed', ['scene 2', 'scene 3'], [1, 1]],
  ]);
  const once = await analyzeScene({ ...quiet.host(), memory: memory(cycle => cycle === 2) }, { budgetMs: 33 });
  assert.deepEqual(once.retained!.map(r => r.status), ['once']);
  const clean = await analyzeScene({ ...quiet.host(), memory: memory(() => false) }, { budgetMs: 33 });
  assert.deepEqual(clean.retained, []);
  assert.equal((await analyzeScene(quiet.host(), { budgetMs: 33 })).retained, null);
});

test('a clean control confirms nothing over 300 seeds of noise with stalls and drift', async () => {
  // Three probes that change nothing, against a budget every frame misses, so that every trial runs.
  let trials = 0, false_ = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const scene = new Scene({ seed, runNoise: 0.04, frameNoise: 0.1, stalls: 0.04, drift: 0.001, frames: 32, cpu: 6, gpu: 8 });
    const advice = await analyzeScene(
      scene.host([scene.idle('a', 'gi'), scene.idle('b', 'batching'), scene.idle('c', 'culling')]), { budgetMs: 1 });
    trials += advice.findings.length;
    false_ += confirmed(advice).length;
  }
  console.log(`false confirmations: ${false_} of ${trials} trials`);
  assert.equal(trials, 900);
  // docs/reference/api/devtools.md states these settings, the count and this bound.
  assert.ok(false_ <= 4, `${false_} of ${trials}`);
});

test('with timers disabled CPU evidence stays, GPU trials are skipped and nothing is zero', async () => {
  const scene = new Scene({ gpu: null, update: i => (i % 10 === 5 ? 20 : 0) });
  const advice = await analyzeScene(scene.host([
    scene.toggle('resolution', 'resolution', 'scale', 0.5), scene.idle('animation', 'animation'),
  ]), { budgetMs: 16 });
  assert.equal(advice.gpu, 'unavailable');
  assert.match(advice.skipped.find(k => k.id === 'resolution')!.reason, /GPU time, which is not measured/);
  assert.equal(finding(advice, 'animation').pass, null);
  assert.ok(advice.candidates.some(c => c.source === 'cpu' && c.name === 'update'));
});

test('unsupported and missing switches are skipped with a reason', async () => {
  const scene = new Scene();
  const off: AdvisorSwitch = { ...scene.idle('gi', 'gi'), unavailable: () => 'the scene has no GI' };
  const advice = await analyzeScene(scene.host([scene.idle('shadows-off', 'shadows'), off]), { budgetMs: 1 });
  const reasons = Object.fromEntries(advice.skipped.map(k => [k.id, k.reason]));
  assert.equal(reasons['shadows-off'], 'the trace shows no shadow work');
  assert.equal(reasons.gi, 'the scene has no GI');
  assert.equal(reasons.batching, 'the host offers no switch of this kind');
  assert.equal(advice.findings.length, 0);
});

test('a run that fails under a switch is reported and restored; a cancel restores and rejects', async () => {
  const scene = new Scene({ shadow: () => 4 });
  const broken: AdvisorHost = {
    switches: [scene.toggle('shadows-off', 'shadows', 'shadows', false)],
    run: async () => {
      if (!scene.shadows) throw new Error('device lost');
      return scene.run();
    },
  };
  const advice = await analyzeScene(broken, { budgetMs: 1 });
  assert.equal(finding(advice, 'shadows-off').status, 'failed');
  assert.equal(finding(advice, 'shadows-off').detail, 'device lost');
  assert.equal(scene.shadows, true);

  const cancel = new AbortController();
  const host: AdvisorHost = {
    switches: broken.switches,
    run: async () => {
      if (!scene.shadows) cancel.abort(new Error('stop'));
      return scene.run();
    },
  };
  await assert.rejects(analyzeScene(host, { budgetMs: 1, signal: cancel.signal }), /stop/);
  assert.equal(scene.shadows, true);
  assert.equal(scene.applied.at(-1), '-shadows-off');

  const stuck: AdvisorSwitch = { ...scene.idle('gi', 'gi'), apply: () => () => { throw new Error('gone'); } };
  await assert.rejects(analyzeScene(scene.host([stuck]), { budgetMs: 1 }), /switch 'gi' could not be restored: gone/);
});

test('quality differences come from replays that are not timed', async () => {
  const scene = new Scene({ shadow: () => 4 });
  let timedRuns = 0;
  const advice = await analyzeScene({
    switches: [scene.toggle('shadows-off', 'shadows', 'shadows', false)],
    run: async () => { timedRuns++; return scene.run(); },
    // Two pixels; without shadows one of them is 40 lighter in every channel.
    image: async () => ({ width: 2, height: 1, data: new Uint8Array([10, 10, 10, 255, scene.shadows ? 100 : 140, scene.shadows ? 100 : 140, scene.shadows ? 100 : 140, 255]) }),
  }, { budgetMs: 1 });
  assert.deepEqual(finding(advice, 'shadows-off').quality, { meanAbs: 20, maxAbs: 40, changed: 0.5 });
  assert.equal(scene.shadows, true);
  // 1 start, 10 of the A/A, 10 per round: a picture adds none.
  assert.equal(timedRuns, 1 + 10 + 20);
});

test('bad options, switches and an open overlay are refused', async () => {
  const scene = new Scene();
  const go = (options: Partial<AdvisorOptions>, host: AdvisorHost = scene.host()) => analyzeScene(host, { budgetMs: 16, ...options });
  await assert.rejects(go({ budgetMs: 0 }), /budgetMs/);
  await assert.rejects(go({ pairs: 4 }), /pairs/);
  await assert.rejects(go({ metric: 'gpu' as never }), /metric/);
  await assert.rejects(go({ percentile: 90 as never }), /percentile/);
  await assert.rejects(go({}, {}), /run\(\) or a trace/);
  await assert.rejects(go({}, scene.host([scene.idle('x', 'gi'), scene.idle('x', 'gi')])), /its own id/);
  await assert.rejects(go({}, scene.host([scene.idle('x', 'sky' as never)])), /unknown kind/);
  await assert.rejects(go({}, { run: async () => ({ ...await scene.run(), instrumentation: ['overlay'] }) }), /overlay/);
});

test('the advice survives JSON and reads as text', async () => {
  const scene = new Scene({ shadow: i => (i % 4 === 3 ? 14 : 0) });
  const advice = await analyzeScene({ ...scene.host(), memory: memory(() => true) }, { budgetMs: 16 });
  const read = await readAdvice(JSON.stringify(advice));
  assert.deepEqual(read, JSON.parse(JSON.stringify(advice)));
  assert.equal(read.format, 'zorzajs.advice');
  await assert.rejects(readAdvice({ ...advice, version: 2 }), /version 2/);
  await assert.rejects(readAdvice('{'), /not JSON/);
  const text = await adviceText(read);
  assert.match(text, /1\. shadows-off \[shadows\]: confirmed, saved [\d.]+ ms/);
  assert.match(text, /confirmed: texture 'portrait' rgba8unorm, 1048576 bytes, held by scene 2, scene 3/);
  assert.match(text, /do not add up/);
});

test('the engine switches change what they name, put it back, and say why the others are missing', async () => {
  const post = { renderScale: 1, bloom: 0.04, depthOfField: false, autoExposure: false, taa: true, dynamicResolution: false };
  const engine = { post, knobs: { minRenderScale: 0.6, maxRenderScale: 1 } } as never;
  const lights = { sun: { index: 0, shadows: true }, lamp: { index: 1, shadows: false } };
  const wantsShadow = new Uint8Array([1, 0]);
  const scene = {
    internal: { lights: { wantsShadow, shadowView: new Int32Array([0, -1]) } },
    lights: Object.fromEntries(Object.entries(lights).map(([name, l]) => [name, {
      index: l.index, set: (f: { castShadows: boolean }) => { wantsShadow[l.index] = f.castShadows ? 1 : 0; },
    }])),
  } as never;
  const switches = await engineSwitches(engine, { scene });
  const by = (id: string) => switches.find(s => s.id === id)!;
  const restores = [];
  for (const sw of switches) if ((sw.unavailable?.() ?? null) === null) restores.push(await sw.apply());
  assert.deepEqual([post.renderScale, post.bloom, post.taa, [...wantsShadow]], [0.7, 0, false, [0, 0]]);
  for (const restore of restores.reverse()) await restore();
  assert.deepEqual([post.renderScale, post.bloom, post.taa, [...wantsShadow]], [1, 0.04, true, [1, 0]]);
  assert.equal(by('depth-of-field-off').unavailable!(), 'engine.post.depthOfField is off');
  for (const id of ['material', 'gi', 'batching', 'culling', 'animation']) assert.ok(by(id).unavailable!()!.length > 20, id);
  assert.equal((await engineSwitches(engine)).find(s => s.id === 'shadows-off')!.unavailable!(), 'give engineSwitches the scene to switch its shadows');
});
