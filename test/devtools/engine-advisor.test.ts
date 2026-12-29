// engineRun and engineSwitches on a real engine over the fakes: what a run keeps of a track drawn with views, what the
// switches do in a game that uses dynamic resolution, and how the advisor prices a frame of several views.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeScene, engineRun, engineSwitches, type AdvisorRun, type AdvisorSwitch, type TraceFrame,
} from '../../src/devtools/index.ts';
import type { SceneContent } from '../../src/engine.ts';
import { material, mesh } from '../render/teardown-scene.ts';
import { BACKENDS, rig, type Rig } from './rig.ts';

const content: SceneContent = {
  meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [{ mesh: 0 }],
  lights: [{ name: 'sun', kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 2, castShadows: true }],
};

const next = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 0));
const counted = (run: AdvisorRun): number => new Set(run.rows.filter(r => !r.warmup).map(r => r.frame)).size;

/** A game that uses dynamic resolution and has settled below full size: its controller starts from the last scale. */
async function settled(r: Rig): Promise<{ draw(): void; scale: number; scene: Awaited<ReturnType<Rig['engine']['createScene']>> }> {
  const scene = await r.engine.createScene(content);
  const draw = (): void => r.engine.frame(scene, r.camera, r.now());
  r.engine.post.dynamicResolution = false;
  r.engine.post.renderScale = 0.8;
  draw();
  r.engine.post.dynamicResolution = true;
  r.engine.post.renderScale = 1;
  // Frames at the target time, so the controller holds where it is.
  r.engine.post.targetGpuMs = 16;
  for (let i = 0; i < 4; i++) draw();
  const scale = r.engine.stats.renderScale;
  assert.ok(scale > 0.6 && scale < 0.95, `the controller draws at ${scale}`);
  return { draw, scale, scene };
}

for (const backend of BACKENDS) {
  test(`${backend}: engineRun keeps every counted frame of a track drawn with five views`, () => rig(backend, async (r) => {
    const scene = await r.engine.createScene(content);
    const views = await r.engine.prepareViews(scene, Array.from({ length: 5 }, (_, i) => ({
      camera: r.camera, rect: { x: i * 12, y: 0, width: 12, height: 48 },
    })));
    let track = 0;
    const run = engineRun(r.engine, {
      reset: () => { track = 0; }, next,
      frame: (i) => r.engine.frameViews(scene, views, r.now(), () => { track = i; }),
    });
    const result = await run();
    assert.equal(track, 119);
    assert.equal(counted(result), 90);
    assert.equal(result.rows.filter(row => !row.warmup).length, 90 * 5);
    assert.equal(result.counters!.length, 90);
  }));

  test(`${backend}: engineRun refuses a track whose frames take more rows than it holds`, () => rig(backend, async (r) => {
    const scene = await r.engine.createScene(content);
    const run = engineRun(r.engine, {
      reset: () => {}, next, frames: 30, warmup: 0,
      frame: () => { for (let i = 0; i < 33; i++) r.engine.frame(scene, r.camera, r.now()); },
    });
    await assert.rejects(run(), /lost frames of the track/);
    // The engine is as it was, and can be traced again.
    await engineRun(r.engine, { reset: () => {}, next, frames: 30, warmup: 0, frame: () => r.engine.frame(scene, r.camera, r.now()) })();
  }));

  test(`${backend}: under dynamic resolution a run and every switch are compared at the scale the game draws`, () => rig(backend, async (r) => {
    const { draw, scale, scene } = await settled(r);
    const post = r.engine.post;
    const scales = new Set<number>();
    const run = engineRun(r.engine, { reset: () => {}, next, frames: 30, warmup: 0, frame: () => { draw(); scales.add(r.engine.stats.renderScale); } });
    const result = await run();
    assert.deepEqual([...scales], [scale], 'the original is timed at the drawn scale, not at post.renderScale');
    assert.match(result.notes!.join(), /dynamic resolution was on/);
    assert.deepEqual([post.dynamicResolution, post.renderScale], [true, 1]);

    const switches = await engineSwitches(r.engine, { scene });
    const resolution = switches.find(s => s.id === 'resolution')!;
    const lower = Math.max(r.engine.knobs.minRenderScale, scale * 0.7);
    assert.match(resolution.change, /dynamicResolution = false and engine\.post\.renderScale = /);
    const restore = await resolution.apply();
    assert.equal(post.dynamicResolution, false);
    draw();
    assert.ok(Math.abs(r.engine.stats.renderScale - lower) < 0.02, `drawn at ${r.engine.stats.renderScale}, wanted ${lower}`);
    // A run under the switch times the lowered scale, not the held one.
    scales.clear();
    const variant = await run();
    assert.ok([...scales].every(s => s < scale), `the variant was timed at ${[...scales]}`);
    assert.equal(variant.notes!.length, 0);
    await restore();
    assert.deepEqual([post.dynamicResolution, post.renderScale], [true, 1]);

    // The original's picture: the drawn scale with the controller off, as the variant's.
    const back = await resolution.baseline!();
    assert.deepEqual([post.dynamicResolution, post.renderScale], [false, scale]);
    await back();
    assert.deepEqual([post.dynamicResolution, post.renderScale], [true, 1]);

    const taa = switches.find(s => s.id === 'taa-off')!;
    r.engine.post.taa = true;
    {
      const off = await taa.apply();
      assert.deepEqual([post.taa, post.dynamicResolution, post.renderScale], [false, false, scale]);
      await off();
      assert.deepEqual([post.taa, post.dynamicResolution, post.renderScale], [true, true, 1]);
    }
  }, { timestamps: false }));

  test(`${backend}: without dynamic resolution a switch leaves the resolution alone`, () => rig(backend, async (r) => {
    const scene = await r.engine.createScene(content);
    r.engine.post.bloom = 0.1;
    const switches = await engineSwitches(r.engine, { scene });
    const by = (id: string): AdvisorSwitch => switches.find(s => s.id === id)!;
    assert.equal(by('resolution').change, "engine.post.renderScale times 0.7, not below the tier's bound");
    assert.equal(by('resolution').baseline, undefined);
    const draw = (): void => r.engine.frame(scene, r.camera, r.now());
    draw();
    const usable = switches.filter(s => (s.unavailable?.() ?? null) === null);
    assert.ok(usable.some(s => s.id === 'shadows-off') && usable.some(s => s.id === 'bloom-off') && usable.some(s => s.id === 'resolution'));
    const state = (): unknown[] => [r.engine.post.bloom, r.engine.post.renderScale, r.engine.post.dynamicResolution, r.engine.post.taa];
    const before = state();
    for (const sw of usable) {
      const restore = await sw.apply();
      draw();
      if (sw.id === 'shadows-off') assert.equal(r.engine.stats.shadowViewsUpdated, 0);
      await restore();
      draw();
      assert.deepEqual(state(), before, sw.id);
    }
    assert.equal(r.engine.stats.lateCompiles, 0);
  }));
}

test('webgpu: an analysis of a real engine leaves a game with dynamic resolution as it was, and its advice says so', () => rig('webgpu', async (r) => {
  const { draw, scale, scene } = await settled(r);
  const run = engineRun(r.engine, { reset: () => {}, next, frames: 30, warmup: 0, frame: draw });
  const pictured: [boolean, number][] = [];
  const switches = (await engineSwitches(r.engine, { scene })).filter(s => s.id === 'resolution');
  const advice = await analyzeScene({
    run, switches,
    image: async () => {
      pictured.push([r.engine.post.dynamicResolution, r.engine.post.renderScale]);
      return { width: 1, height: 1, data: new Uint8Array(4) };
    },
  }, { budgetMs: 0.000001, metric: 'interval' });
  assert.deepEqual([r.engine.post.dynamicResolution, r.engine.post.renderScale], [true, 1]);
  assert.ok(advice.notes.some(n => n.includes('dynamic resolution was on')));
  assert.match(advice.findings[0].change, /dynamicResolution = false/);
  // The original at the drawn scale, then the variant below it, both with the controller off.
  assert.deepEqual(pictured.map(p => p[0]), [false, false]);
  assert.equal(pictured[0][1], scale);
  assert.ok(pictured[1][1] < scale);
}, { timestamps: false }));

const PHASES = { update: 0, frame: 0, transforms: 0, cull: 0, sort: 0, drawList: 0, encode: 0, render: 0, total: 9, shadow: 0, cluster: 0, lifecycle: 0, particles: 0 };
const PASSES = { main: null, output: null, shadow: null, bloom: null, dof: null, depth: null, glass: null, ambient: null };

/** 40 frames of three views with the given [begin, end] spans; null ends: elapsed queries, which give a length only. */
function views(spans: readonly (readonly [number, number])[], clock: boolean): TraceFrame[] {
  return Array.from({ length: 40 }, (_, i) => spans.map(([begin, end], view): TraceFrame => ({
    run: 1, frame: i + 1, view, now: i * 16, intervalMs: 16, callerMs: null, cpuMs: PHASES, gpuMs: end - begin,
    gpuBeginMs: clock ? begin : null, gpuEndMs: clock ? end : null, gpuPassMs: PASSES, arrivedOn: null, marks: [], spans: {},
    skippedBefore: 0, warmup: false, drawCalls: 1, triangles: 1,
  }))).flat();
}

test('a frame of views costs their whole GPU span, not their longest view', async () => {
  const over = async (rows: TraceFrame[]) => {
    const advice = await analyzeScene({ trace: { rows } }, { budgetMs: 16 });
    return [advice.original.missed, advice.original.p95Ms];
  };
  // One clock, one view after the other: 11 to 40 ms.
  assert.deepEqual(await over(views([[11, 20], [21, 30], [31, 40]], true)), [40, 29]);
  // Views that overlap on a tile GPU are not added: 0 to 12 ms, within budget of 16.
  assert.deepEqual(await over(views([[0, 9], [2, 11], [3, 12]], true)), [0, 12]);
  // Elapsed queries cannot overlap, so they add: 9 + 9 + 9.
  assert.deepEqual(await over(views([[11, 20], [21, 30], [31, 40]], false)), [40, 27]);
  // A frame whose other views have no time yet counts only where what is measured is over budget already.
  const partial = views([[0, 9], [9, 18], [18, 27]], true).map(row => (row.frame === 1 && row.view === 2 ? { ...row, gpuMs: null, gpuBeginMs: null, gpuEndMs: null } : row));
  assert.equal((await analyzeScene({ trace: { rows: partial } }, { budgetMs: 16 })).original.missed, 40);
  assert.equal((await analyzeScene({ trace: { rows: partial } }, { budgetMs: 20 })).original.missed, 39);
});

test('a gi switch is credited with no pass: the ambient timer is of the ambient cube', async () => {
  const rows = views([[0, 30]], true).map(row => ({ ...row, gpuPassMs: { ...PASSES, ambient: 3 } }));
  const gi: AdvisorSwitch = { id: 'gi', kind: 'gi', change: 'nothing', apply: () => () => {} };
  const advice = await analyzeScene({ run: async () => ({ rows }), switches: [gi] }, { budgetMs: 16 });
  assert.equal(advice.findings[0].pass, null);
});

for (const backend of BACKENDS) {
  test(`${backend}: a switch list shown early goes by the scale drawn when it is used`, () => rig(backend, async (r) => {
    const scene = await r.engine.createScene(content);
    const post = r.engine.post;
    const draw = (): void => r.engine.frame(scene, r.camera, r.now());
    /** The controller settles at `scale`. */
    const settle = (scale: number): void => {
      post.dynamicResolution = false;
      post.renderScale = scale;
      draw();
      post.dynamicResolution = true;
      post.renderScale = 1;
      post.targetGpuMs = 16;
      for (let i = 0; i < 4; i++) draw();
    };
    settle(1);
    const resolution = (await engineSwitches(r.engine, { scene })).find(s => s.id === 'resolution')!;
    assert.equal(resolution.unavailable!(), null);
    assert.match(resolution.change, /times the 1 dynamic resolution was drawing/);
    settle(r.engine.knobs.minRenderScale);
    assert.match(resolution.unavailable!() ?? '', /lower bound/);
  }, { timestamps: false }));
}
