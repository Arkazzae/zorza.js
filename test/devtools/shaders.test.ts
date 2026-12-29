import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../render/fakes.ts'; // the WebGPU usage constants
import { loadCoatText } from '../../shaders/forward.wgsl.ts';
import { inspectShaders, type ShaderDeclaration } from '../../src/devtools/index.ts';
import { differences, webgl2Traits, webgpuTraits, type DeclaredMaterial } from '../../src/devtools/shader-features.ts';
import { finishProgram, startProgram } from '../../src/gpu/gl.ts';
import { beginLoad, createPipelineCache, endLoad, freeze, renderPipeline, shaderChecks, shaderModule } from '../../src/gpu/pipeline-cache.ts';
import { createForwardPipelines, ensureForwardVariants } from '../../src/render/forward-pipelines.ts';
import { forwardVariantsFor } from '../../src/render/forward-variants.ts';
import { forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import { COAT_GLASS } from '../../src/render/coat-glass.ts';
import { alphaClass, glassMapsText, materialFeatures } from '../../src/render/materials.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';

/** A device that only answers what the pipeline cache asks of one. */
function device(): GPUDevice {
  return {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipelineAsync: async (d: { label: string }) => ({ label: d.label }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
  } as unknown as GPUDevice;
}

await loadCoatText();
// The code that counts the maps of glass loads as a scene with a pane loads it (material-options.ts).
glassMapsText.wgsl = COAT_GLASS;

const MESHES = [{ layout: 'static' }, { layout: 'skinned' }, { layout: 'static', vertexColors: true }] as unknown as MeshDesc[];
const MATERIALS: MaterialDesc[] = [
  { name: 'plain' },
  { name: 'brick', colorTexture: 0, normalTexture: 1, ormTexture: 2 },
  { name: 'sign', unlit: true, colorTexture: 0, emissiveTexture: 1 },
  { name: 'leaf', alphaMode: 'mask', doubleSided: true, colorTexture: 0 },
  { name: 'flame', alphaMode: 'additive', fog: false },
  { name: 'smoke', alphaMode: 'blend' },
  { name: 'wax', ior: 1.3, colorTexture: 0 },
  { name: 'car', clearcoat: { strength: 1 } },
  { name: 'pane', glass: { transmission: 1 } },
];
const LAMP: MaterialDesc = { name: 'lamp', emissiveTexture: 0, doubleSided: true };
const content = (materials: MaterialDesc[]) => ({ meshes: MESHES, materials });

/** An engine of the public surface the inspector uses. */
function fakeEngine(stats: { lateCompiles: number; pipelines: number }) {
  const engine = {
    destroyed: false, stats,
    frame(_scene: unknown, _camera: unknown, _now: number, update?: () => void) { update?.(); },
    frameViews() {},
    start() {},
  };
  return engine;
}

test('every forward variant of the WebGPU renderer is named and traced to the material that asks for it', async () => {
  const inspector = inspectShaders();
  try {
    const cache = createPipelineCache(device());
    const forward = createForwardPipelines(cache, 'rgba16float', 4);
    const declaration: ShaderDeclaration = { materials: MATERIALS, fog: 'hdr' };
    const variants = forwardVariantsFor(content(MATERIALS), forward, 'hdr');
    beginLoad(cache);
    await inspector.load('level', declaration, () => ensureForwardVariants(forward, variants));
    endLoad(cache);
    const report = inspector.report();
    const forwardOnes = report.variants.filter(v => v.event.traits.category === 'forward');
    assert.equal(forwardOnes.length, variants.size);
    assert.deepEqual(forwardOnes.filter(v => v.materials.length === 0).map(v => [v.event.key, v.nearest]), []);
    assert.deepEqual(report.unexpected, []);
    assert.deepEqual(report.unprepared, []);
    // Independently: what each material alone makes the engine compile is what the inspector gives it.
    const own = new Map<string, number>(MATERIALS.map(m => [`level/${m.name}`, forwardVariantsFor(content([m]), forward, 'hdr').size]));
    for (const [name, count] of own) {
      assert.equal(forwardOnes.filter(v => v.materials.includes(name)).length, count, name);
    }
    for (const v of forwardOnes) assert.deepEqual(v.event.loads, ['level']);
    const brick = forwardOnes.find(v => v.materials.includes('level/brick'))!;
    for (const name of ['base colour map', 'normal map', 'ORM map', 'fog', 'opaque']) {
      assert.ok(brick.event.traits.features.includes(name), `${brick.event.key} lacks ${name}`);
    }
    const flame = forwardOnes.find(v => v.materials.includes('level/flame'))!;
    assert.ok(flame.event.traits.features.includes('additive'));
    assert.ok(!flame.event.traits.features.includes('fog'));
    assert.deepEqual(forwardOnes.flatMap(v => v.event.traits.features).filter(n => /\bbit \d/.test(n)), [], 'every bit has a name');
    for (const e of report.events) assert.ok(e.buildMs !== null && e.buildMs >= 0 && !e.failed, e.key);
    // No engine was attached: no frame was seen, so nothing can be said to pass.
    assert.equal(report.coverage.status, 'incomplete');
  } finally {
    inspector.stop();
  }
});

test('a planted late compile and a planted unexpected variant are reported with their material', async () => {
  const stats = { lateCompiles: 0, pipelines: 0 };
  const engine = fakeEngine(stats);
  let time = 0;
  const inspector = inspectShaders({ clock: () => ++time });
  try {
    inspector.attach(engine as never);
    const cache = createPipelineCache(device());
    const forward = createForwardPipelines(cache, 'rgba16float', 4);
    const declared = [MATERIALS[1]];
    beginLoad(cache);
    await inspector.load('level', { materials: declared, fog: null }, () => ensureForwardVariants(forward, forwardVariantsFor(content(declared), forward)));
    endLoad(cache);
    engine.frame(null, null, 0);
    freeze(cache);
    stats.pipelines = cache.pipelineCount;
    assert.deepEqual(inspector.report().coverage, { status: 'pass', reasons: [] });

    // A spawn of a material nobody loaded, after the first frame.
    inspector.declare('spawns', { materials: [LAMP], fog: null });
    await ensureForwardVariants(forward, forwardVariantsFor(content([LAMP]), forward));
    stats.lateCompiles = cache.lateCreations;
    stats.pipelines = cache.pipelineCount;
    const report = inspector.report();
    const lampCount = forwardVariantsFor(content([LAMP]), forward).size;
    assert.equal(report.late.length, lampCount);
    for (const v of report.late) assert.deepEqual(v.materials, ['spawns/lamp']);
    assert.deepEqual(report.unexpected.map(u => u.reason), report.late.map(() => 'late'));
    assert.equal(report.coverage.status, 'fail');
    assert.match(report.coverage.reasons[0], /late compiles/);
    assert.equal(report.engineLateCompiles, cache.lateCreations);
  } finally {
    inspector.stop();
  }
});

test('a variant no declaration explains names the closest material and how it differs; an expected list finds new keys', async () => {
  const inspector = inspectShaders();
  try {
    const cache = createPipelineCache(device());
    const forward = createForwardPipelines(cache, 'rgba16float', 4);
    const stray: MaterialDesc = { name: 'brick', colorTexture: 0, normalTexture: 1, ormTexture: 2, alphaMode: 'mask' };
    beginLoad(cache);
    inspector.declare('level', { materials: { wall: MATERIALS[1] }, fog: null });
    await ensureForwardVariants(forward, forwardVariantsFor({ meshes: [MESHES[0]], materials: [stray] }, forward));
    endLoad(cache);
    const report = inspector.report();
    assert.equal(report.unexpected.length, 1);
    assert.equal(report.unexpected[0].reason, 'not-declared');
    assert.equal(report.unexpected[0].nearest!.material, 'level/wall');
    assert.deepEqual([...report.unexpected[0].nearest!.differences].sort(), ['+mask', '-opaque']);
    assert.deepEqual(report.unprepared, ['level/wall']);

    const again = inspector.report({ expected: report.keys.filter(k => !k.includes('.mask.')) });
    assert.deepEqual(again.unexpected.map(u => u.reason), ['not-expected']);
    assert.deepEqual(inspector.report({ expected: report.keys }).unexpected.map(u => u.reason), ['not-declared']);
  } finally {
    inspector.stop();
  }
});

test('stop takes every watch out, and one inspector runs at a time', async () => {
  const inspector = inspectShaders();
  assert.throws(() => inspectShaders(), /already running/);
  inspector.stop();
  inspector.stop();
  const cache = createPipelineCache(device());
  shaderModule(cache, 'late', '');
  await renderPipeline(cache, 'after', {} as GPURenderPipelineDescriptor);
  await shaderChecks(cache);
  assert.deepEqual(inspector.report().events, []);
  inspectShaders().stop();
});

test('WebGL 2 program labels decode to the features their number was made from', () => {
  for (const m of MATERIALS) {
    const material: DeclaredMaterial = { name: m.name!, declaration: 'level', desc: m, fog: 'hdr' };
    for (const skinned of [0, 1]) {
      const options = optionsOf(materialFeatures(m, 'hdr'), skinned, alphaClass(m), false);
      const traits = webgl2Traits(`forward ${forwardKey(options)}`);
      assert.deepEqual(differences(traits, material), [], `${m.name}: ${traits.features.join(' ')}`);
      assert.equal(traits.features.includes('skinned'), skinned === 1);
    }
  }
  const coat = webgl2Traits(`forward ${forwardKey(optionsOf(materialFeatures(MATERIALS[7]), 0, 0, true))} hook ripple`);
  assert.deepEqual([coat.hook, coat.features.includes('clear coat'), coat.features.includes('custom-environment')], ['ripple', true, true]);
  assert.deepEqual(webgl2Traits('shadow depth 5').features, ['skinned', 'mask']);
  assert.equal(webgl2Traits('taa resolve').category, 'taa');
  assert.equal(webgpuTraits('output.bgra8unorm').category, 'output');
  const names = (label: string) => differences(webgl2Traits(label), { name: 'x', declaration: 'd', desc: MATERIALS[1], fog: null });
  assert.deepEqual(names(`forward ${forwardKey(optionsOf(materialFeatures(MATERIALS[0]), 0, 0))}`).sort(),
    ['-ORM map', '-base colour map', '-normal map']);
});

/** A context that answers what startProgram and finishProgram ask. */
function fakeGl(): WebGL2RenderingContext {
  return new Proxy({}, {
    get(_target, name) {
      if (name === 'createShader' || name === 'createProgram') return () => ({});
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'isContextLost') return () => false;
      return typeof name === 'string' && /^[A-Z_]+$/.test(name) ? 1 : () => {};
    },
  }) as unknown as WebGL2RenderingContext;
}

test('WebGL 2: a program linked inside a frame is late, its first use is dated, and the prototypes are restored', () => {
  class Context { useProgram(_program: unknown): void {} drawArrays(): void {} }
  const previous = (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext;
  (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext = Context;
  const original = Context.prototype.useProgram;
  const inspector = inspectShaders();
  try {
    const gl = fakeGl(), context = new Context();
    const stats = { lateCompiles: 0, pipelines: 1 };
    const engine = fakeEngine(stats);
    inspector.attach(engine as never);
    const loaded = startProgram(gl, 'forward 32', 'v', 'f');
    const program = finishProgram(gl, loaded);
    // Binding samplers at load is not a use.
    context.useProgram(program);
    assert.equal(inspector.report().events[0].usedAtLoad, false);
    engine.frame(null, null, 0);
    engine.frame(null, null, 16, () => {
      context.useProgram(program);
      context.drawArrays();
      finishProgram(gl, startProgram(gl, 'forward 96', 'v', 'f'));
    });
    stats.lateCompiles = 1;
    stats.pipelines = 2;
    const report = inspector.report();
    assert.deepEqual(report.events.map(e => [e.key, e.late, e.afterFirstFrame, e.buildMs !== null]),
      [['forward 32', false, false, true], ['forward 96', true, true, true]]);
    assert.deepEqual(report.events[0].firstUse, { frame: 2, bundle: false });
    assert.equal(report.events[1].firstUse, null);
    assert.equal(report.coverage.status, 'fail');
  } finally {
    inspector.stop();
    assert.equal(Context.prototype.useProgram, original);
    (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext = previous;
  }
});

test('the coverage is incomplete when the engine built more than the inspector saw', () => {
  const inspector = inspectShaders();
  try {
    const engine = fakeEngine({ lateCompiles: 0, pipelines: 12 });
    inspector.attach(engine as never);
    engine.frame(null, null, 0);
    const { coverage } = inspector.report();
    assert.equal(coverage.status, 'incomplete');
    assert.match(coverage.reasons[0], /reports 12 pipelines, the inspector saw 0/);
  } finally {
    inspector.stop();
  }
});

/** The classes the inspector wraps, with nothing behind them. */
function fakeEncoders() {
  class Pass { setPipeline(_p: unknown): void {} draw(): void {} drawIndexed(): void {} executeBundles(_b: unknown[]): void {} }
  class Bundle { setPipeline(_p: unknown): void {} draw(): void {} drawIndexed(): void {} finish(): object { return {}; } }
  class Context { useProgram(_p: unknown): void {} drawArrays(): void {} drawElementsInstanced(): void {} }
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ['GPURenderPassEncoder', 'GPURenderBundleEncoder', 'WebGL2RenderingContext'] as const;
  const previous = names.map(n => globals[n]);
  [Pass, Bundle, Context].forEach((c, i) => { globals[names[i]] = c; });
  return { Pass, Bundle, Context, restore: () => names.forEach((n, i) => { globals[n] = previous[i]; }) };
}

test('a bundle that is only recorded is no use; executing it is, and the frame is dated', async () => {
  const fakes = fakeEncoders();
  const inspector = inspectShaders();
  try {
    const engine = fakeEngine({ lateCompiles: 0, pipelines: 0 });
    inspector.attach(engine as never);
    const cache = createPipelineCache(device());
    const [drawn, kept, set] = await Promise.all(['drawn', 'kept', 'set']
      .map(key => renderPipeline(cache, key, {} as GPURenderPipelineDescriptor)));
    const record = (pipeline: unknown): object => {
      const encoder = new fakes.Bundle();
      encoder.setPipeline(pipeline);
      encoder.drawIndexed();
      return encoder.finish();
    };
    const executed = record(drawn);
    record(kept);
    const use = (key: string) => inspector.report().events.find(e => e.key === key)!.firstUse;
    assert.deepEqual([use('drawn'), use('kept')], [null, null]);
    engine.frame(null, null, 0, () => {
      const pass = new fakes.Pass();
      pass.executeBundles([executed]);
      // Set and never drawn with.
      pass.setPipeline(set);
    });
    assert.deepEqual([use('drawn'), use('kept'), use('set')], [{ frame: 1, bundle: true }, null, null]);
  } finally {
    inspector.stop();
    fakes.restore();
  }
});

test('a draw of a load is its own kind of use, on both backends', async () => {
  const fakes = fakeEncoders();
  const inspector = inspectShaders();
  try {
    const engine = fakeEngine({ lateCompiles: 0, pipelines: 0 });
    inspector.attach(engine as never);
    const cache = createPipelineCache(device());
    const mipmap = await renderPipeline(cache, 'mipmap', {} as GPURenderPipelineDescriptor);
    const pass = new fakes.Pass();
    pass.setPipeline(mipmap);
    pass.draw();
    const gl = fakeGl(), context = new fakes.Context();
    const bake = finishProgram(gl, startProgram(gl, 'environment cube', 'v', 'f'));
    context.useProgram(bake);
    context.drawArrays();
    const unused = finishProgram(gl, startProgram(gl, 'forward 32', 'v', 'f'));
    context.useProgram(unused);
    engine.frame(null, null, 0);
    assert.deepEqual(inspector.report().events.map(e => [e.key, e.usedAtLoad, e.firstUse]),
      [['mipmap', true, null], ['environment cube', true, null], ['forward 32', false, null]]);
  } finally {
    inspector.stop();
    fakes.restore();
  }
});

test('the report lists what no draw used, and what the builds before the first frame took', async () => {
  const fakes = fakeEncoders();
  let time = 0;
  const inspector = inspectShaders({ clock: () => time });
  try {
    const engine = fakeEngine({ lateCompiles: 0, pipelines: 0 });
    inspector.attach(engine as never);
    const gl = fakeGl(), context = new fakes.Context();
    const build = (key: string, from: number, to: number) => {
      time = from;
      const started = startProgram(gl, key, 'v', 'f');
      return () => { time = to; return finishProgram(gl, started); };
    };
    // Two that overlap (10 to 40) and one apart (50 to 55): 35 milliseconds of building, not the sum of 50.
    const first = build('forward 0', 10, 30), second = build('forward 32', 20, 40);
    const program = first();
    second();
    const third = build('output', 50, 55)();
    time = 60;
    context.useProgram(third);
    context.drawArrays();
    engine.frame(null, null, 0, () => { context.useProgram(program); context.drawArrays(); });
    build('forward 96', 100, 130)();
    const report = inspector.report();
    assert.deepEqual(report.unused.map(v => v.event.key), ['forward 32', 'forward 96']);
    assert.deepEqual(report.loadBuilds, { count: 3, ms: 35 });
  } finally {
    inspector.stop();
    fakes.restore();
  }
});
