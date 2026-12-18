// The time-to-first-picture probe (bench/first-picture/probe.ts) in a fake page: which submit counts as the first
// canvas frame, when its GPU work is done, the WebGL 2 default framebuffer, the capture rules, and the readers of
// what it records.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { checkProblems, pairTable, softwareRenderer, type Sample } from '../../bench/first-picture/run.ts';
import { classify, hasContent, matchShare, median, probeScript, scriptRounds, type ProbeOptions } from '../../bench/first-picture/probe.ts';

const OPTIONS: ProbeOptions = { noWebGpu: false, shootAt: 'none', delayPipelineMs: 0 };

/** A page with fake WebGPU and WebGL 2 entry points, the probe injected first. */
function page(options: Partial<ProbeOptions> = {}) {
  let clock = 0;
  const listeners: Record<string, (() => void)[]> = {};
  const shots: string[] = [];
  const work: (() => void)[] = [];
  class Navigator {}
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => ({}) });
  class GPU { requestAdapter() { return Promise.resolve(new GPUAdapter()); } }
  class GPUAdapter { requestDevice() { return Promise.resolve(new GPUDevice()); } }
  class GPUDevice { queue = new GPUQueue(); createShaderModule() { clock += 5; return {}; } createRenderPipelineAsync() { return Promise.resolve({}); } }
  class GPUQueue {
    submit() { clock += 1; }
    onSubmittedWorkDone() { return new Promise<void>(go => work.push(() => { clock += 3; go(); })); }
  }
  class GPUCanvasContext { getCurrentTexture() { return {}; } }
  class HTMLCanvasElement { getContext() { return new WebGL2RenderingContext(); } }
  class WebGL2RenderingContext {
    signalled = false;
    bindFramebuffer() {} drawArrays() {} clear() {} flush() {} deleteSync() {}
    fenceSync() { return {}; }
    clientWaitSync() { return this.signalled ? 0x911a : 0x911b; }
  }
  const timers: (() => void)[] = [];
  const window: Record<string, unknown> = {
    performance: { now: () => clock }, Navigator, navigator: new Navigator(), GPU, GPUAdapter, GPUDevice, GPUQueue, GPUCanvasContext,
    HTMLCanvasElement, WebGL2RenderingContext, PerformanceObserver: class { observe() { throw new Error('none'); } },
    document: { addEventListener: (type: string, f: () => void) => { (listeners[type] ??= []).push(f); } },
    addEventListener: (type: string, f: () => void) => { (listeners[type] ??= []).push(f); },
    requestAnimationFrame: () => 1, createImageBitmap: () => Promise.resolve({}),
    setTimeout: (f: () => void) => { timers.push(f); return 0; }, queueMicrotask,
    __fpShoot: (rule: string) => { shots.push(rule); },
  };
  window.globalThis = window;
  runInNewContext(probeScript({ ...OPTIONS, ...options }), window);
  return {
    window, shots, fp: window.__fp as any,
    tick: (ms: number) => { clock += ms; },
    fire: (type: string) => { for (const f of listeners[type] ?? []) f(); },
    gpuWork: () => { for (const f of work.splice(0)) f(); },
    timers: () => { for (const f of timers.splice(0)) f(); },
  };
}

test('the first canvas frame is the first submit after a canvas texture, done when its work is', async () => {
  const p = page();
  const W = p.window as any;
  const queue = new W.GPUQueue(), context = new W.GPUCanvasContext();
  p.tick(10);
  queue.submit([]); // uploads, before the canvas is asked for its texture
  assert.equal(p.fp.t.firstSubmit, 11, 'when the submit returned');
  assert.equal(p.fp.t.frameSubmit, undefined);
  p.tick(10);
  context.getCurrentTexture();
  queue.submit([]);
  assert.equal(p.fp.t.frameSubmit, 22);
  assert.equal(p.fp.t.frameGpuDone, undefined);
  p.gpuWork();
  await new Promise(go => setImmediate(go));
  assert.equal(p.fp.t.frameGpuDone, 25);
  assert.equal(p.fp.frames.length, 1);
});

test('synchronous calls are timed and counted, and the capture rules call the binding once', () => {
  const p = page({ shootAt: 'submit' });
  const W = p.window as any;
  const device = new W.GPUDevice();
  device.createShaderModule({});
  device.createShaderModule({});
  assert.deepEqual(JSON.parse(JSON.stringify(p.fp.sync.createShaderModule)), { ms: 10, count: 2 });
  p.fire('DOMContentLoaded');
  assert.deepEqual(p.shots, []);
  new W.GPUCanvasContext().getCurrentTexture();
  device.queue.submit([]);
  new W.GPUCanvasContext().getCurrentTexture();
  device.queue.submit([]);
  assert.deepEqual(p.shots, ['submit']);
  const dcl = page({ shootAt: 'dcl' });
  dcl.fire('DOMContentLoaded');
  assert.deepEqual(dcl.shots, ['dcl']);
  assert.equal(dcl.fp.t.domContentLoaded, 0);
});

test('WebGL 2: a draw into the default framebuffer is a canvas frame, one into a framebuffer is not', async () => {
  const p = page();
  const W = p.window as any;
  const gl = new W.HTMLCanvasElement().getContext('webgl2');
  assert.equal(p.fp.t.webgl2Context, 0);
  gl.bindFramebuffer(0x8d40, {});
  gl.drawArrays(4, 0, 3);
  await Promise.resolve();
  assert.equal(p.fp.t.frameSubmit, undefined);
  gl.bindFramebuffer(0x8d40, null);
  p.tick(7);
  gl.drawArrays(4, 0, 3);
  gl.drawArrays(4, 0, 3);
  await Promise.resolve();
  assert.equal(p.fp.t.frameSubmit, 7);
  assert.equal(p.fp.frames.length, 1, 'one fence for the draws of one task');
  p.timers();
  assert.equal(p.fp.t.frameGpuDone, undefined, 'not signalled yet');
  gl.signalled = true;
  p.tick(2);
  p.timers();
  assert.equal(p.fp.t.frameGpuDone, 9);
});

test('noWebGpu removes navigator.gpu, as in a browser without WebGPU', () => {
  assert.equal('gpu' in (page().window.navigator as object), true);
  assert.equal('gpu' in (page({ noWebGpu: true }).window.navigator as object), false);
});

test('script rounds: a fetch that starts after one of the round arrived opens the next round', () => {
  const r = (name: string, startTime: number, responseEnd: number) => ({ name: `http://h/${name}`, initiatorType: 'script', startTime, responseEnd, transferSize: 1 });
  const rounds = scriptRounds([
    r('entry.js', 5, 10), r('shared.js', 6, 11),
    r('backend.js', 12, 20), r('gpu.js', 12.5, 19),
    r('scene.js', 21, 30),
    { name: 'http://h/level.bin', initiatorType: 'fetch', startTime: 13, responseEnd: 14, transferSize: 1 },
  ]);
  assert.deepEqual(rounds.map(round => round.map(x => x.name.slice(9))), [['entry.js', 'shared.js'], ['backend.js', 'gpu.js'], ['scene.js']]);
});

test('content: a canvas still showing the page background is blank, a cleared or drawn one is not', () => {
  const picture = (fill: [number, number, number], spot?: [number, number, number]) => {
    const rgb = new Uint8Array(20 * 10 * 3);
    for (let i = 0; i < 200; i++) rgb.set(fill, i * 3);
    if (spot) for (let i = 0; i < 4; i++) rgb.set(spot, (i * 20 + 2) * 3);
    return { width: 20, height: 10, rgb };
  };
  const region = { x: 0, y: 0, width: 20, height: 10 };
  const background: [number, number, number] = [16, 25, 39];
  assert.equal(hasContent(picture(background), region, background), false);
  assert.equal(hasContent(picture([18, 27, 41]), region, background), false, 'within the tolerance');
  assert.equal(hasContent(picture([26, 85, 121]), region, background), true, 'a clear to another colour');
  assert.equal(hasContent(picture(background, [255, 255, 255]), region, background), true, '4 of 200 pixels');
  assert.equal(hasContent(picture(background, [255, 255, 255]), { x: 10, y: 0, width: 10, height: 10 }, background), false, 'outside the region');
  const settled = picture([26, 85, 121], [255, 255, 255]);
  assert.equal(matchShare(picture([26, 85, 121]), settled, region), 196 / 200);
  assert.equal(classify(picture([26, 85, 121]), settled, region, background), 'picture');
  assert.equal(classify(picture(background), settled, region, background), 'blank');
  assert.equal(classify(picture([0, 0, 0]), settled, region, background), 'other', 'an opaque canvas not drawn yet');
  assert.equal(median([3, null, 1, 2, undefined]), 2);
  assert.equal(median([]), null);
});

test('the readiness check fails a blank or unfinished screenshot, another backend, a missing shot and an error', () => {
  const ok = { workload: 'scene', backend: 'webgpu', cache: 'cold' as const, engine: 'webgpu' as const, errors: [] as string[],
    shot: { rule: 'submit', requested: 400, taken: 450, shows: 'picture' as const } };
  assert.equal(checkProblems([]).length, 1);
  assert.deepEqual(checkProblems([ok]), []);
  assert.deepEqual(checkProblems([
    { ...ok, shot: { ...ok.shot, rule: 'dcl', requested: 20, shows: 'blank' as const } },
    { ...ok, shot: { ...ok.shot, shows: 'other' as const } },
    { ...ok, engine: 'webgl2' as const },
    { ...ok, shot: null },
    { ...ok, errors: ['boom'] },
  ]), [
    'scene on webgpu (cold): the screenshot asked for at 20 ms (rule dcl) shows only the page',
    'scene on webgpu (cold): the screenshot asked for at 400 ms (rule submit) shows no finished frame',
    'scene on webgpu (cold): the engine started webgl2',
    'scene on webgpu (cold): no screenshot was taken',
    'scene on webgpu (cold): boom',
  ]);
});

test('a load drawn by a CPU renderer is refused, one drawn by the GPU is not', () => {
  assert.equal(softwareRenderer({ webgl2: 'ANGLE (AMD, Vulkan 1.4.311 (AMD Radeon AI PRO R9700 (RADV GFX1201)), radv)', webgpu: 'amd rdna-4 ' }), null);
  assert.equal(softwareRenderer({ webgl2: 'ANGLE (AMD, Vulkan 1.4.311 (AMD Radeon AI PRO R9700 (RADV GFX1201)), radv)', webgpu: null }), null);
  assert.equal(softwareRenderer({ webgl2: null, webgpu: null }), null);
  assert.equal(softwareRenderer({ webgl2: 'ANGLE (Mesa, llvmpipe (LLVM 19.1.7 256 bits), OpenGL 4.5)', webgpu: null }), 'ANGLE (Mesa, llvmpipe (LLVM 19.1.7 256 bits), OpenGL 4.5)');
  assert.equal(softwareRenderer({ webgl2: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', webgpu: null }), 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)');
  assert.equal(softwareRenderer({ webgl2: 'Mesa softpipe', webgpu: null }), 'Mesa softpipe');
  assert.equal(softwareRenderer({ webgl2: null, webgpu: 'google swiftshader (fallback adapter)' }), 'google swiftshader (fallback adapter)');
});

test('a --base run pairs each load with the base\'s of the same sample: wins, medians and the saving', () => {
  const load = (tree: 'site' | 'base', sample: number, gpuDone: number, presented: number | null): Sample => ({
    workload: 'scene', backend: 'webgpu', mode: 'observe', cache: 'cold', latency: 0, tree, sample, engine: 'webgpu',
    t: { frameGpuDone: gpuDone }, presented, changed: null, shot: null, rounds: { count: 0, files: [], ends: [] }, resources: [], sync: {},
    async: {}, frames: [], pipelines: [], longTasks: [], screencast: [], renderer: { webgl2: null, webgpu: null }, errors: [],
  });
  const rows = pairTable([
    load('base', 0, 500, 520), load('site', 0, 200, 230),
    load('site', 1, 210, null), load('base', 1, 190, 300),
    load('base', 2, 520, 540), load('site', 2, 220, 240),
    load('base', 3, 999, 999),
    load('base', 4, 500, 510), { ...load('site', 4, 10, 11), engine: 'webgl2' },
    load('base', 5, 500, 510), { ...load('site', 5, 10, 11), errors: ['render failed'] },
  ]).split('\n');
  assert.equal(rows.length, 3);
  // Three pairs (sample 3 is incomplete, 4 fell back and 5 failed); GPU done: the site won 2 of 3, medians 500 and 210, saving 300; presented:
  // two pairs with both times.
  assert.equal(rows[2], '| scene | webgpu | observe | cold | 3 | 2/3 | 500 | 210 | 300 | 2/2 | 530 | 235 | 295 |');
});
