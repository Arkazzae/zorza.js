// Colour-map ranges and hook parameters animate through setters that write the uniform words a sprite already draws
// with: both backends validate at the call, keep the record, its buffer and its bind group, and allocate nothing, which
// the sampling heap profiler checks against the binding-replacement route as its control.
import { strict as assert } from 'node:assert';
import { checkEarlyFrames, checkExactHeap } from '../allocations/exact-heap.ts';
import { createEngine2D, type Engine2D } from '../../src/2d/engine.ts';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import type { ColorMap2D } from '../../src/2d/color-map.ts';
import type { Scene2D } from '../../src/2d/scene.ts';
import type { HookParams2D } from '../../src/2d/sprite-hook-record.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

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

async function checkSetters(backend: string, { range, hooked, replaced }: Rig) {
  let animated = 0, replacements = 0, last = 0;
  // Keep the params object as a game does. Count every write, including the observer and control frames.
  const params = hooked.params;
  await checkExactHeap(backend + ' range and hook setters', frames => {
    for (let frame = 0; frame < frames; frame++) animate(range, params, frame);
    animated += frames;
    last = (frames - 1) & 63;
  });

  // Replacing a binding instead of updating it must fail the same exact sampler. Run 600 replacements
  // per window as before, and accept only the byte-count assertion, never a setup or control failure.
  await assert.rejects(checkEarlyFrames(backend + ' binding replacement', () => {
    for (let frame = 0; frame < 600; frame++) replaceBinding(replaced, frame);
    replacements += 600;
  }), (error: unknown) => error instanceof assert.AssertionError && error.expected === 0 &&
    typeof error.actual === 'number' && error.actual > 64 * 1024 &&
    error.message.includes('binding replacement, early frames: sampled'));
  return { animated, replacements, last };
}

async function webgpu(): Promise<void> {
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
    const { animated, replacements, last } = await checkSetters('WebGPU', rig);
    assert.equal(fake.created.buffer - before.buffer, replacements, 'only the binding replacements made buffers');
    assert.equal(fake.created.bindGroup - before.bindGroup, replacements, 'and bind groups');
    assert.equal(writes.get(mapBuffer), 2 + animated, 'one write per range change');
    assert.equal(writes.get(hookBuffer), 3 + animated * 2, 'one write per parameter change');
    assert.deepEqual([...mapWords], [2, 1, last, 0.125]);
    assert.deepEqual([...hookWords], [last, 0, last, 1]);
    engine.render(scene, camera);
    assert.equal(fake.created.buffer - before.buffer, replacements);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
}

async function webgl2(): Promise<void> {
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
  const { last } = await checkSetters('WebGL 2', rig);
  assert.deepEqual([...mapWords], [2, 1, last, 0.125]);
  assert.deepEqual([...hookWords], [last, 0, last, 1]);
  engine.render(scene, camera);
  assert.equal(fake.named('linkProgram').length, linked);
  assert.equal(engine.stats.lateCompiles, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
}

if (process.argv[2] === 'webgpu') await webgpu();
else if (process.argv[2] === 'webgl2') await webgl2();
else throw new Error('Expected webgpu or webgl2');
