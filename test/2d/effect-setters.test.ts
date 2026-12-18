// Colour-map ranges and hook parameters animate through setters that write the uniform words a sprite already draws
// with: both backends validate at the call, keep the record, its buffer and its bind group, and allocate nothing, which
// the sampling heap profiler checks against the binding-replacement route as its control.
import { strict as assert } from 'node:assert';
import { Session } from 'node:inspector/promises';
import { test, type TestContext } from 'node:test';
import { getHeapCodeStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createEngine2D, type Engine2D } from '../../src/2d/engine.ts';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import type { ColorMap2D } from '../../src/2d/color-map.ts';
import type { Scene2D } from '../../src/2d/scene.ts';
import type { HookParams2D } from '../../src/2d/sprite-hook-record.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { sampledSites } from '../support/sampled-sites.ts';

const spriteHooks = [{
  name: 'water',
  params: { phase: 'f32', dark: 'vec3f' },
  wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(i.params.dark * fract(i.uv.x + i.params.phase), 1.0); }',
}] as const;

interface Rig {
  readonly scene: Scene2D;
  readonly range: ColorMap2D;
  readonly index: ColorMap2D;
  readonly mapped: Sprite2D;
  readonly shared: Sprite2D;
  readonly indexed: Sprite2D;
  readonly hooked: Sprite2D;
  readonly replaced: Sprite2D;
  /** The params object of a hooked sprite that was removed since. */
  readonly removedParams: HookParams2D;
}

async function fill(engine: Engine2D): Promise<Rig> {
  const scene = engine.createScene({ colorMaps: ['r32float', 'r8'] });
  const data = engine.createTexture({ width: 2, height: 2, format: 'r32float' });
  const bytes = engine.createTexture({ width: 2, height: 2, format: 'r8' });
  const palette = engine.createTexture({ width: 4, height: 2 });
  const range = createColorMap({ mode: 'range', palette, min: 0, max: 1, row: 1 }), index = createColorMap({ mode: 'index', palette });
  const mapped = scene.addSprite({ texture: data, colorMap: range });
  const shared = scene.addSprite({ texture: data, colorMap: range });
  const indexed = scene.addSprite({ texture: bytes, colorMap: index });
  const hooked = scene.addSprite({ texture: palette, hook: { name: 'water', params: { phase: 0.25, dark: [0, 0, 1] } } });
  const replaced = scene.addSprite({ texture: palette, hook: { name: 'water' } });
  const removed = scene.addSprite({ texture: palette, hook: { name: 'water' } }), removedParams = removed.params;
  removed.remove();
  await scene.ready;
  return { scene, range, index, mapped, shared, indexed, hooked, replaced, removedParams };
}

function checkValidation({ range, index, mapped, hooked, removedParams }: Rig): void {
  assert.throws(() => index.setRange(0, 1), /bounds apply to range mode only/);
  for (const [min, max] of [[1, 1], [2, 1], [NaN, 1], [0, Infinity], [0, 1e39], ['0', 1]] as const) {
    assert.throws(() => range.setRange(min as number, max), /invalid range/);
  }
  assert.throws(() => { mapped.params.phase = 1; }, /expected a sprite drawn through a hook/);
  // The params object holds the declared names only and refuses new ones (strict mode: a TypeError naming the name).
  assert.throws(() => { hooked.params.depth = 1; }, (e: unknown) => e instanceof TypeError && /depth/.test(e.message));
  assert.ok(!('depth' in hooked.params));
  assert.ok(hooked.params.depth === undefined);
  assert.throws(() => { hooked.params.phase = [1, 2]; }, /invalid parameter 'phase'/);
  assert.throws(() => { hooked.params.dark = [1, 2]; }, /invalid parameter 'dark'/);
  assert.throws(() => { hooked.params.dark = [1, 2, 3, 4]; }, /invalid parameter 'dark'/);
  assert.throws(() => { hooked.params.dark = [1, NaN, 3]; }, /invalid parameter 'dark'/);
  assert.throws(() => { hooked.params.phase = Infinity; }, /invalid parameter 'phase'/);
  assert.throws(() => { removedParams.phase = 1; }, /removed/);
}

// Arguments stay small integers: a double passed to a call that the caller's tier does not inline is boxed by that
// caller, which is outside what the setters allocate. The vector is one array made here and mutated per frame, so
// the loop makes no arrays.
const dark = [0, 0, 1];

function animate(range: ColorMap2D, params: HookParams2D, frame: number): void {
  const step = frame & 63;
  range.setRange(step, step + 8);
  params.phase = step;
  dark[1] = step;
  params.dark = dark;
}

function replaceBinding(replaced: Sprite2D, frame: number): void {
  replaced.hook = { name: 'water', params: { phase: frame & 63, dark: [0, frame & 63, 1] } };
}

/**
 * Samples what 600 animated frames allocate once a short probe of the setter loop reads zero, at most three times
 * until one reads under the limit, then what 600 frames replacing a binding allocate instead; returns how many frames
 * the setters animated in all.
 */
async function sampledBytes(t: TestContext, { range, hooked, replaced }: Rig): Promise<number> {
  let animated = 0;
  // The params object is taken once, as a game keeps it; the loop writes its fields.
  const params = hooked.params;
  function animateFrames(frames: number): void {
    for (let frame = 0; frame < frames; frame++) animate(range, params, frame);
    animated += frames;
  }
  function replaceFrames(frames: number): void {
    for (let frame = 0; frame < frames; frame++) replaceBinding(replaced, frame);
  }
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const session = new Session();
  session.connect();
  try {
    type Profile = Awaited<ReturnType<typeof stopSampling>>;
    async function stopSampling() { return (await session.post('HeapProfiler.stopSampling')).profile; }
    async function sampled(run: () => void): Promise<Profile> {
      await session.post('HeapProfiler.startSampling', {
        samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
      });
      run();
      return stopSampling();
    }
    const bytes = (node: Profile['head']): number => node.selfSize + node.children.reduce((sum, child) => sum + bytes(child), 0);
    function attributed(node: Profile['head'], name: string): number {
      if (node.callFrame.functionName === name) return bytes(node);
      return node.children.reduce((sum, child) => sum + attributed(child, name), 0);
    }
    // On failure, the allocating frames under the setter loop name the culprit.
    let sites = '';
    // Only TurboFan code of the setters allocates nothing: the interpreter, Sparkplug and Maglev box the range's
    // doubles, 14 to 26 B a call. TurboFan compiles on a background thread, and a probe that reads zero shows only that
    // the code running then does not allocate: a window can still start with a compile pending or running, or on code
    // deoptimised since (the second test starts on setters the first one's objects deoptimised). Below TurboFan the
    // window is charged per call; a compile that finishes during it is installed at the main thread's next interrupt
    // check, and the profiler charges its code objects, several kB once, to whichever frame took the check, an empty
    // setter included. A real allocation recurs on every call of every window, so a window over the limit is measured
    // again after another warm-up, three windows at most. Sampling every 64 B keeps a window's reading close to what it
    // allocated, so only an allocation within that noise of the limit can read under it once.
    const frames = 600, calls = frames * 3, attempts = 3;
    let observed = Infinity;
    for (let attempt = 1; attempt <= attempts && observed >= calls * 2; attempt++) {
      // The warm-up yields until a short probe of the setter loop reads zero: a loaded machine only takes more rounds.
      for (let round = 0; round < 40; round++) {
        animateFrames(1_250);
        await new Promise(resolve => setTimeout(resolve, 2));
        if (attributed((await sampled(() => animateFrames(200))).head, 'animateFrames') === 0) break;
      }
      gc();
      const code = getHeapCodeStatistics().code_and_metadata_size;
      const profile = await sampled(() => animateFrames(frames));
      const codeChange = getHeapCodeStatistics().code_and_metadata_size - code;
      observed = attributed(profile.head, 'animateFrames');
      t.diagnostic(`setters: ${observed} sampled B over ${calls} calls (attempt ${attempt} of ${attempts}, code ${codeChange < 0 ? '' : '+'}${codeChange} B meanwhile)`);
      sites = sampledSites(profile, frame => frame.functionName === 'animateFrames');
      if (observed) t.diagnostic(`setters allocated${sites}`);
    }
    const control = attributed((await sampled(() => {
      replaceFrames(frames);
      gc();
    })).head, 'replaceFrames');
    t.diagnostic(`binding replacement: ${control} B`);
    assert.ok(control > 64 * 1024, 'the probe must see what replacing a binding allocates');
    assert.ok(observed < calls * 2, `setters must stay below 2 sampled bytes per call${sites}`);
    return animated;
  } finally {
    session.disconnect();
  }
}

test('WebGPU 2D range and hook setters write the bound uniform buffers in place and allocate nothing', async t => {
  const fake = installFakeWebGpu({ timestamps: false });
  try {
    const engine = await createEngine2D(fake.canvas, { backend: 'webgpu', spriteHooks });
    const queue = fake.device()!.queue;
    const write = queue.writeBuffer.bind(queue);
    // The last words and the write count of each colour-map and hook buffer; known keys allocate nothing.
    const words = new Map<GPUBuffer, Float32Array>(), writes = new Map<GPUBuffer, number>();
    queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: Float32Array) => {
      if (buffer.label === '2d colour map' || buffer.label === '2d sprite hook') {
        words.set(buffer, data);
        writes.set(buffer, (writes.get(buffer) ?? 0) + 1);
      }
      write(buffer, offset, data);
    }) as GPUQueue['writeBuffer'];
    const rig = await fill(engine);
    const { scene, hooked } = rig;
    const bound = (label: string, first: number): [GPUBuffer, Float32Array] =>
      [...words].find(([buffer, data]) => buffer.label === label && data[0] === first)!;
    const [mapBuffer, mapWords] = bound('2d colour map', 2), [hookBuffer, hookWords] = bound('2d sprite hook', 0.25);
    assert.deepEqual([...mapWords], [2, 1, 0, 1]);
    assert.deepEqual([...hookWords], [0.25, 0, 0, 1], 'phase, then dark packed into the rest of the block');
    const camera = engine.createCamera();
    engine.render(scene, camera);

    checkValidation(rig);
    assert.deepEqual([...mapWords], [2, 1, 0, 1], 'a failed call leaves the words alone');
    assert.deepEqual([...hookWords], [0.25, 0, 0, 1]);
    assert.equal(writes.get(mapBuffer), 1);
    assert.equal(writes.get(hookBuffer), 1);

    rig.range.setRange(-2, 6);
    assert.equal(writes.get(mapBuffer), 2, 'sprites sharing a map object and source share its buffer');
    assert.deepEqual([...mapWords], [2, 1, -2, 0.125]);
    hooked.params.phase = 0.5;
    hooked.params.dark = [0, 1, 1];
    assert.equal(writes.get(hookBuffer), 3);
    assert.equal(words.get(hookBuffer), hookWords);
    assert.deepEqual([...hookWords], [0.5, 0, 1, 1]);
    engine.render(scene, camera);
    engine.render(scene, camera);

    const before = { ...fake.created };
    const animated = await sampledBytes(t, rig);
    assert.equal(fake.created.buffer - before.buffer, 600, 'only the binding replacements made buffers');
    assert.equal(fake.created.bindGroup - before.bindGroup, 600, 'and bind groups');
    assert.equal(writes.get(mapBuffer), 2 + animated, 'one write per range change');
    assert.equal(writes.get(hookBuffer), 3 + animated * 2, 'one write per parameter change');
    assert.deepEqual([...mapWords], [2, 1, 599 & 63, 0.125]);
    assert.deepEqual([...hookWords], [599 & 63, 0, 599 & 63, 1]);
    engine.render(scene, camera);
    assert.equal(fake.created.buffer - before.buffer, 600);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('WebGL 2 2D range and hook setters reach the next draw\'s uniforms and allocate nothing', async t => {
  const fake = createFakeGl();
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine2D(canvas.canvas, { backend: 'webgl2', spriteHooks });
  const rig = await fill(engine);
  const { scene, hooked } = rig;
  const camera = engine.createCamera();
  engine.render(scene, camera);
  fake.calls.length = 0;
  engine.render(scene, camera);
  const uploads = fake.named('uniform4fv').map(call => call[2] as Float32Array);
  const mapWords = uploads.find(words => words[0] === 2)!, hookWords = uploads.find(words => words[0] === 0.25)!;
  assert.deepEqual([...mapWords], [2, 1, 0, 1]);
  assert.deepEqual([...hookWords], [0.25, 0, 0, 1]);

  checkValidation(rig);
  assert.deepEqual([...mapWords], [2, 1, 0, 1], 'a failed call leaves the words alone');
  assert.deepEqual([...hookWords], [0.25, 0, 0, 1]);

  rig.range.setRange(-2, 6);
  hooked.params.dark = [0, 1, 1];
  fake.calls.length = 0;
  engine.render(scene, camera);
  const next = fake.named('uniform4fv').map(call => call[2] as Float32Array);
  assert.ok(next.includes(mapWords) && next.includes(hookWords), 'each draw uploads the record it already holds');
  assert.deepEqual([...mapWords], [2, 1, -2, 0.125]);
  assert.deepEqual([...hookWords], [0.25, 0, 1, 1]);

  const linked = fake.named('linkProgram').length;
  await sampledBytes(t, rig);
  engine.render(scene, camera);
  assert.equal(fake.named('linkProgram').length, linked);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
