// The release checks of the developer tools (docs/development/devtools-release-checks.md) that no other test holds:
// a tool that was attached and taken away leaves the engine drawing exactly as one that never had it, nothing waits on
// the GPU, exported percentiles hold up against a count of their own, and no recorder enters a timed run.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  attach, createDiagnostics, createFrameDebugger, createTrace, engineRun, exportTrace, readTrace, statistics,
} from '../../src/devtools/index.ts';
import { findImports, parseSource } from '../../tools/typescript-source.ts';
import { BACKENDS, rig, type Rig } from './rig.ts';
import { createStats } from '../../src/render/stats.ts';
import type { SceneContent } from '../../src/engine.ts';
import { material, mesh } from '../render/teardown-scene.ts';

const content: SceneContent = { meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [{ mesh: 0 }] };

/** What ten frames ask of the GPU, as counts by name: of WebGPU objects and passes, or of WebGL calls. */
async function asked(r: Rig, draw: () => void): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const bump = (name: string, by = 1): void => { counts[name] = (counts[name] ?? 0) + by; };
  if (r.glCalls) {
    const calls = r.glCalls;
    const from = calls.length;
    for (let i = 0; i < 10; i++) { draw(); await r.step(); }
    for (const call of calls.slice(from)) bump(String(call[0]));
    return counts;
  }
  const fake = r.fake!, device = fake.device()!, encoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (desc) => {
    const made = encoder(desc);
    for (const name of ['beginRenderPass', 'beginComputePass', 'copyBufferToBuffer', 'copyTextureToBuffer'] as const) {
      const method = made[name].bind(made) as (...args: unknown[]) => unknown;
      (made as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { bump(name); return method(...args); };
    }
    return made;
  };
  const created = { ...fake.created }, submits = fake.submits;
  for (let i = 0; i < 10; i++) { draw(); await r.step(); }
  for (const [kind, total] of Object.entries(fake.created)) if (total !== (created[kind] ?? 0)) bump(`created ${kind}`, total - (created[kind] ?? 0));
  bump('submits', fake.submits - submits);
  device.createCommandEncoder = encoder;
  return counts;
}

/** What is done with tools: called before the scene is built, it returns what is done with them once it is drawn. */
type Use = (r: Rig) => (draw: () => void) => Promise<void>;

/** Ten frames' requests of an engine that has drawn for a while, with `use` between two warm-ups. */
async function drawing(backend: typeof BACKENDS[number], use: Use) {
  let out: { asked: Record<string, number>; live: number; methods: boolean } | null = null;
  await rig(backend, async (r) => {
    const { engine, camera } = r;
    const methods = [engine.frame, engine.frameViews, engine.start, engine.cut];
    const after = use(r);
    const scene = await engine.createScene(content);
    const draw = (): void => engine.frame(scene, camera, r.now());
    const warm = async (): Promise<void> => { for (let i = 0; i < 6; i++) { draw(); await r.step(); } };
    await warm();
    await after(draw);
    await warm();
    const requests = await asked(r, draw);
    out = {
      asked: requests, live: r.fake?.live.size ?? 0,
      methods: [engine.frame, engine.frameViews, engine.start, engine.cut].every((m, i) => m === methods[i]),
    };
    scene.destroy();
  });
  return out!;
}

for (const backend of BACKENDS) {
  test(`${backend}: after every tool was used and detached twice, frames ask the GPU for what they asked before`, async () => {
    const control = await drawing(backend, () => async () => {});
    const used = await drawing(backend, (r) => {
      const trace = attach(r.engine, createTrace()), frames = createFrameDebugger(r.engine), views = createDiagnostics(r.engine);
      return async (draw) => {
        const capture = frames.capture(draw);
        await r.step();
        assert.ok(capture.recording.passes.length > 0);
        const view = await views.open('overdraw'), image = view.next();
        draw();
        await r.step();
        assert.equal((await image).length, 1);
        view.close();
        for (const tool of [trace, frames, views]) { tool.detach(); tool.detach(); }
      };
    });
    assert.ok(Object.keys(control.asked).length > 0);
    assert.deepEqual(used.asked, control.asked);
    assert.equal(used.live, control.live, 'a resource of a tool was left behind');
    assert.ok(used.methods, 'a wrapper was left on the engine');
  });
}

test('webgl2: a trace, a capture with attachments and a diagnostic view never wait for the GPU', () => rig('webgl2', async (r) => {
  const { engine, camera, gl } = r;
  const waits: string[] = [];
  const set = gl as unknown as Record<string, (...args: unknown[]) => unknown>;
  const frames = createFrameDebugger(engine, { attachments: true }), views = createDiagnostics(engine);
  const scene = await engine.createScene(content);
  const watch = (name: string, waiting: (args: unknown[]) => boolean): void => {
    const method = set[name];
    set[name] = (...args) => { if (waiting(args)) waits.push(name); return method(...args); };
  };
  watch('finish', () => true);
  // A read into client memory stalls the pipeline; into a pixel buffer (an offset) it does not.
  watch('readPixels', args => typeof args[6] !== 'number');
  watch('clientWaitSync', args => args[2] !== 0);
  const trace = attach(engine, createTrace());
  const capture = frames.capture(() => engine.frame(scene, camera, r.now()), { attachments: {} });
  const step = async (): Promise<void> => { engine.frame(scene, camera, r.now()); await r.step(); };
  for (let i = 0; i < 6; i++) await step();
  assert.ok((await capture.attachments).length > 0);
  const image = (await views.open('overdraw')).next();
  for (let i = 0; i < 6; i++) await step();
  assert.equal((await image).length, 1);
  trace.detach();
  views.detach();
  frames.detach();
  scene.destroy();
  assert.deepEqual(waits, []);
}));

test('the percentiles of an exported trace are those a count over its rows gives', () => {
  const trace = createTrace(), stats = createStats();
  let t = 0;
  // 101 intervals of 1 to 101 ms in a scrambled order.
  for (let i = 0; i < 101; i++) {
    const interval = (i * 37) % 101 + 1;
    stats.frame = i + 1;
    trace.record(t += interval, stats, 0, interval / 4, interval);
  }
  const file = readTrace(exportTrace(trace));
  /** The smallest value that at least `p` percent of the values do not exceed. */
  const counted = (values: number[], p: number): number =>
    Math.min(...values.filter(v => values.filter(w => w <= v).length * 100 >= values.length * p));
  const summary = statistics(file.frames);
  for (const [name, values] of [['interval', file.frames.map(f => f.intervalMs!)], ['caller', file.frames.map(f => f.callerMs!)]] as const) {
    assert.deepEqual([summary[name].p50, summary[name].p95, summary[name].p99, summary[name].worst],
      [counted(values, 50), counted(values, 95), counted(values, 99), Math.max(...values)], name);
  }
  assert.deepEqual([summary.interval.p50, summary.interval.p95, summary.interval.p99], [51, 96, 100]);
});

for (const backend of BACKENDS) {
  test(`${backend}: a timed run is refused while a frame debugger or diagnostics are attached`, () => rig(backend, async (r) => {
    const run = engineRun(r.engine, { reset: async () => {}, frame: () => {}, next: async () => {}, frames: 30, warmup: 0 });
    const frames = createFrameDebugger(r.engine), views = createDiagnostics(r.engine);
    await assert.rejects(run(), /detach the frame debugger and the diagnostics/);
    frames.detach();
    await assert.rejects(run(), /detach the frame debugger and the diagnostics/);
    views.detach();
    views.detach();
    assert.equal((await run()).rows.length, 0);
  }));
}

test('nothing that times a benchmark opens the overlay or records a frame', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const recorders = /devtools\/(ui|frame-|diag|replay|capture-)/;
  const sources = ['bench', 'tools/bench'].flatMap(dir => readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter(p => !p.startsWith(dir + '/.') && !p.includes('node_modules')));
  assert.ok(sources.length > 50);
  // The audit page attaches its tools in the mode that only counts; the mode that times loads none.
  for (const path of sources.filter(p => p !== 'bench/pipelines/page.ts')) {
    const text = readFileSync(join(root, path), 'utf8');
    for (const { specifier } of findImports(parseSource(text))) {
      const target = specifier.startsWith('.') ? relative(root, resolve(root, dirname(path), specifier)) : specifier;
      assert.doesNotMatch(target, recorders, `${path} imports ${specifier}`);
    }
    assert.doesNotMatch(text, /openOverlay|createFrameDebugger|createDiagnostics|createCapture/, path);
  }
});

test('the engine starts hold neither the memory inspector nor the view watch', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  for (const entry of ['src/index.ts', 'src/2d/index.ts']) {
    const seen = new Set<string>(), queue = [entry];
    while (queue.length > 0) {
      const path = queue.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      for (const i of findImports(parseSource(readFileSync(join(root, path), 'utf8')))) {
        if (i.typeOnly || i.form === 'dynamic' || !i.specifier.startsWith('.')) continue;
        queue.push(relative(root, resolve(root, dirname(path), i.specifier)));
      }
    }
    assert.ok(seen.size > 10, entry);
    assert.deepEqual([...seen].filter(p => /devtools\/|memory-inspector|view-watch/.test(p)), [], entry);
  }
});
