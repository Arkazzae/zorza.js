// zorzajs/readback (src/readback) over fakes: when the copy
// is made, row padding and row order, channel order and float formats, the pooled buffers, the limit, cancellation and
// destruction while a read waits. examples/readback-check holds the GPU side.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { createReadback, type Readback } from '../../src/readback/index.ts';
import { createTargets, depthTargetDesc } from '../../src/render/targets.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { decodeFloats } from '../../src/readback/decode.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import type { ReadbackOptions, ReadbackResult } from '../../src/readback/types.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2] });
/** The view target is texture 1: its index in the content is not its place among the targets. */
const content = (): SceneContent => ({
  textures: [
    { name: 'plain', usage: 'color', image: { width: 1, height: 1, data: new Uint8Array(4) } },
    { name: 'eye', usage: 'color', target: { width: 5, height: 3 } },
  ],
  meshes: [quad], materials: [{ name: 'm', unlit: true }], statics: [{ mesh: 0 }], lights: [],
});

/** Byte `c` of the pixel (x, y) of the picture the fakes hold. */
const byte = (x: number, y: number, c: number): number => x * 30 + y * 7 + c;

test('float formats decode as their definitions say', () => {
  // binary16: 1, −2, 0.5 and the smallest subnormal, 2^−24.
  const half = new Uint16Array([0x3c00, 0xc000, 0x3800, 0x0001]);
  assert.deepEqual([...decodeFloats(new Uint8Array(half.buffer), 'rgba16float')], [1, -2, 0.5, 2 ** -24]);
  // rg11b10ufloat: red 1.0 is exponent 15 (15 << 6), green 0.5 is 14 << 6, blue 3.0 is exponent 16 with mantissa 16 of 32.
  const packed = new Uint32Array([(15 << 6) | ((14 << 6) << 11) | (((16 << 5) | 16) * 2 ** 22)]);
  assert.deepEqual([...decodeFloats(new Uint8Array(packed.buffer), 'rg11b10ufloat')], [1, 0.5, 3, 1]);
});

/** An engine over the WebGPU fake whose canvas textures are bgra8 and whose read buffers hold the picture. */
async function webgpu(width = 7, tier: 'low' | 'medium' | 'high' = 'medium', height = 3, msaa?: 1) {
  const fake = installFakeWebGpu({ width, height });
  const context = fake.canvas.getContext('webgpu') as unknown as {
    getCurrentTexture(): object; configure(c: GPUCanvasConfiguration): void;
  };
  const current = context.getCurrentTexture.bind(context), configure = context.configure.bind(context);
  context.getCurrentTexture = () => Object.assign(current(), { width, height, format: 'bgra8unorm' });
  const usages: (number | undefined)[] = [];
  context.configure = (c) => { usages.push(c.usage); configure(c); };
  const engine = await createEngine(fake.canvas, { tier, msaa, fixedDt: 1 / 60 });
  const device = fake.device() as unknown as {
    createBuffer(d: { label?: string; size: number }): { getMappedRange(): ArrayBuffer; size: number };
    createTexture(d: { usage: number }): object;
    createCommandEncoder(d?: { label?: string }): { copyTextureToBuffer(...a: unknown[]): void };
  };
  const buffers: number[] = [], sources: number[] = [];
  const copies: { origin: number[]; size: number[]; stride: number; aspect: string; format: string }[] = [];
  let strides = 256;
  const createBuffer = device.createBuffer.bind(device);
  device.createBuffer = (d) => {
    const b = createBuffer(d);
    if (d.label === 'readback') {
      buffers.push(d.size);
      b.getMappedRange = () => {
        // The last copy's rows, padded to its stride, filled from its origin.
        const c = copies.at(-1)!, out = new Uint8Array(d.size);
        for (let y = 0; y < c.size[1]; y++) for (let x = 0; x < c.size[0] * 4; x++) out[y * strides + x] = byte(c.origin[0] + (x >> 2), c.origin[1] + y, x % 4);
        return out.buffer;
      };
    }
    return b;
  };
  const createTexture = device.createTexture.bind(device);
  device.createTexture = (d) => Object.assign(createTexture(d), { usage: d.usage });
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => {
    const e = createEncoder(d);
    const real = e.copyTextureToBuffer.bind(e);
    if (d?.label === 'readback') {
      e.copyTextureToBuffer = (...a) => {
        const [from, to, size] = a as [{ texture: { format: string }; origin: number[]; aspect: string }, { bytesPerRow: number }, number[]];
        strides = to.bytesPerRow;
        sources.push((from.texture as unknown as { usage: number }).usage);
        copies.push({ origin: from.origin, size, stride: to.bytesPerRow, aspect: from.aspect, format: from.texture.format });
        real(...a);
      };
    }
    return e;
  };
  return { fake, engine, buffers, copies, sources, usages, close: () => { engine.destroy(); fake.restore(); } };
}

test('WebGPU: a canvas that something else configured again, without copies, is made readable again', async () => {
  const r = await webgpu();
  try {
    const context = r.fake.canvas.getContext('webgpu') as unknown as {
      configure(c: GPUCanvasConfiguration): void; getConfiguration(): GPUCanvasConfiguration | null;
    };
    const configure = context.configure.bind(context);
    let last: GPUCanvasConfiguration | null = null;
    context.configure = (c) => { last = c; configure(c); };
    context.getConfiguration = () => last;
    const scene = await r.engine.createScene(content());
    const read = async (): Promise<void> => {
      const got = settled(pixels(r.engine, scene));
      await turn();
      draw(r.engine, scene);
      await turn();
      assert.equal(got.error, undefined);
      assert.ok(got.value);
    };
    const copying = (): number => r.usages.filter((u) => u !== undefined && (u & GPUTextureUsage.COPY_SRC) !== 0).length;
    await read();
    await read();
    assert.equal(copying(), 1, 'configured for copies once while the configuration stays');
    // As a detached frame debugger or a later engine on the canvas configures it.
    context.configure({ device: r.fake.device() as unknown as GPUDevice, format: 'bgra8unorm' });
    await read();
    assert.equal(copying(), 2);
  } finally { r.close(); }
});

/** Lets the queue's promises and the backend's import run. */
const turn = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const settled = <T>(p: Promise<T>): { value?: T; error?: Error } => {
  const state: { value?: T; error?: Error } = {};
  p.then((v) => { state.value = v; }, (e: Error) => { state.error = e; });
  return state;
};
const draw = (engine: Engine, scene: Scene): void => engine.frame(scene, engine.createCamera(), 0);
const readers = new WeakMap<Scene, Readback>();
/** A read through the scene's one reader. */
const pixels = (engine: Engine, scene: Scene, options?: ReadbackOptions): Promise<ReadbackResult> => {
  let reader = readers.get(scene);
  if (reader === undefined) readers.set(scene, reader = createReadback(engine, scene));
  return reader.read(options);
};

test('WebGPU: the canvas is copied after the next frame, rows unpadded, red and blue in order, and the buffer pooled', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    const read = settled(pixels(r.engine, scene));
    await turn();
    assert.deepEqual([read.value, r.copies.length], [undefined, 0], 'nothing before a frame');
    draw(r.engine, scene);
    await turn();
    // 7 pixels are 28 bytes a row, padded to 256.
    assert.deepEqual(r.copies, [{ origin: [0, 0], size: [7, 3], stride: 256, aspect: 'all', format: 'bgra8unorm' }]);
    const got = read.value as ReadbackResult;
    assert.deepEqual([got.width, got.height, got.format, got.rowOrder, got.data.length], [7, 3, 'rgba8unorm', 'top-down', 7 * 3 * 4]);
    for (const [x, y] of [[0, 0], [6, 0], [3, 2]]) {
      assert.deepEqual([...got.data.slice((y * 7 + x) * 4, (y * 7 + x) * 4 + 4)], [byte(x, y, 2), byte(x, y, 1), byte(x, y, 0), byte(x, y, 3)]);
    }
    const again = settled(pixels(r.engine, scene, { rect: { x: 2, y: 1, width: 3, height: 2 } }));
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.deepEqual(r.copies[1].origin, [2, 1]);
    const part = again.value!;
    assert.deepEqual([part.width, part.height, [...part.data.slice(0, 4)]], [3, 2, [byte(2, 1, 2), byte(2, 1, 1), byte(2, 1, 0), byte(2, 1, 3)]]);
    assert.equal(r.buffers.length, 1, 'the second read reuses the buffer');
    assert.equal(r.usages.filter((u) => u !== undefined).length, 1, 'the canvas is configured for copies once');
    const outside = settled(pixels(r.engine, scene, { rect: { x: 5, y: 0, width: 3, height: 1 } }));
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.match(outside.error!.message, /reaches outside the 7 × 3 picture/);
    assert.equal(r.engine.stats.gpuErrors, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('depth asked for as a copy source is one, readable or not, and a multisampled one never', () => {
  for (const [samples, want] of [[1, true], [4, false]] as const) {
    const t = createTargets('rgba8unorm', samples);
    t.copyDepth = true;
    assert.equal((depthTargetDesc(t, 4, 4).usage & GPUTextureUsage.COPY_SRC) !== 0, want, `${samples} samples`);
  }
});

test('WebGPU: depth that no pass of the tier reads is made a copy source for the read', async () => {
  // One sample, no temporal resolve and no depth of field: the depth is not readable until a read asks for it.
  const r = await webgpu(7, 'low');
  try {
    const scene = await r.engine.createScene(content());
    draw(r.engine, scene);
    const depth = settled(pixels(r.engine, scene, { depth: true }));
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.equal(depth.error, undefined);
    assert.equal(r.copies[0].aspect, 'depth-only');
    assert.ok(r.sources[0] & GPUTextureUsage.COPY_SRC, 'the depth texture can be copied from');
  } finally { r.close(); }
});

for (const msaa of [1, undefined] as const) test(`WebGPU: depth keeps its raster with the upscaler ${msaa ? 'active' : 'disabled by MSAA'}`, async () => {
  const r = await webgpu(64, 'high', 48, msaa);
  try {
    const scene = await r.engine.createScene(content());
    const up = await createUpscaler(scene);
    for (const scale of [0.5, 0.75]) {
      r.engine.post.renderScale = scale;
      for (let i = 0; i < 4; i++) draw(r.engine, scene);
      assert.equal(up.active, msaa === 1);
      if (!up.active) assert.equal(up.reason, 'multisampled');
      const { renderWidth, renderHeight } = r.engine.stats;
      assert.equal(renderWidth, 64 * scale);
      const read = pixels(r.engine, scene, { depth: true });
      const outside = assert.rejects(pixels(r.engine, scene, { depth: true, rect: { x: renderWidth, y: 1, width: 1, height: 1 } }), /reaches outside/);
      draw(r.engine, scene);
      const depth = await read;
      await outside;
      assert.deepEqual([depth.width, depth.height, depth.data.length], [renderWidth, renderHeight, renderWidth * renderHeight]);
    }
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('WebGPU: depth is made copyable for the read, a view target is read as floats', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    draw(r.engine, scene);
    const depth = settled(pixels(r.engine, scene, { depth: true }));
    await turn();
    draw(r.engine, scene);
    await turn();
    // With multisampling the first depth read loads the depth resolve, so a later frame serves it.
    assert.deepEqual([depth.value, r.copies.length], [undefined, 0]);
    draw(r.engine, scene);
    await turn();
    assert.equal(depth.error, undefined);
    assert.deepEqual([r.copies[0].aspect, r.copies[0].format], ['depth-only', 'depth32float']);
    assert.deepEqual([depth.value!.format, depth.value!.width, depth.value!.height, depth.value!.data.length], ['depth32float', 7, 3, 21]);
    const viewsDepth = settled(pixels(r.engine, scene, { depth: true }));
    const views = await r.engine.prepareViews(scene, [{ camera: r.engine.createCamera() }]);
    r.engine.frameViews(scene, views, 1);
    await turn();
    assert.match(viewsDepth.error!.message, /depth is read from a frame drawn with frame\(\)/);
    const target = settled(pixels(r.engine, scene, { texture: 1 }));
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.equal(target.error, undefined);
    assert.deepEqual([r.copies[1].size, target.value!.format, target.value!.data.length], [[5, 3], 'rgba32float', 5 * 3 * 4]);
  } finally { r.close(); }
});

test('WebGPU: a buffer too small gives way to a larger one, and the scene frees it', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    draw(r.engine, scene);
    const before = r.engine.stats.bufferBytes;
    for (const rect of [{ x: 0, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 7, height: 3 }]) {
      const read = settled(pixels(r.engine, scene, { rect }));
      await turn();
      draw(r.engine, scene);
      await turn();
      assert.equal(read.error, undefined);
    }
    // The counters are read at a frame.
    draw(r.engine, scene);
    // 3 rows of 256 bytes; the 1 × 1 read's 256 are gone.
    assert.deepEqual([r.buffers, r.engine.stats.bufferBytes - before], [[256, 768], 768]);
  } finally { r.close(); }
});

test('WebGPU: engine.start serves a read; a destroy right after the call leaves the canvas alone', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    r.engine.start(scene, r.engine.createCamera());
    const read = settled(pixels(r.engine, scene));
    await turn();
    r.fake.stepFrame(16);
    await turn();
    assert.equal(read.value?.width, 7);
    r.engine.stop();
  } finally { r.close(); }
  const s = await webgpu();
  try {
    const scene = await s.engine.createScene(content());
    const read = settled(pixels(s.engine, scene));
    s.engine.destroy();
    await turn();
    assert.match(read.error!.message, /destroyed/);
    assert.deepEqual(s.usages, [undefined], 'no configure after the start\'s own');
  } finally { s.close(); }
});

test('WebGPU: a reader destroyed while a copy is in flight frees its buffer, not only the scene', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    draw(r.engine, scene);
    const before = r.engine.stats.bufferBytes;
    const reader = createReadback(r.engine, scene);
    const read = settled(reader.read());
    await turn();
    draw(r.engine, scene);
    // The copy is issued by now and its buffer not mapped yet.
    await null;
    assert.equal(r.copies.length, 1);
    reader.destroy();
    await turn();
    draw(r.engine, scene);
    assert.match(read.error!.message, /destroyed/);
    assert.equal(r.engine.stats.bufferBytes, before);
  } finally { r.close(); }
});

test('WebGPU: a depth resolve that does not compile rejects the depth reads', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    const device = r.fake.device() as unknown as { createRenderPipelineAsync(d: { label?: string }): Promise<unknown> };
    const create = device.createRenderPipelineAsync.bind(device);
    device.createRenderPipelineAsync = (d) => (d.label === 'post.depth' ? Promise.reject(new Error('no such pipeline')) : create(d));
    draw(r.engine, scene);
    const depth = settled(pixels(r.engine, scene, { depth: true }));
    await turn();
    draw(r.engine, scene);
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.match(depth.error!.message, /did not compile: Error: no such pipeline/);
    assert.equal(r.copies.length, 0);
    const colour = settled(pixels(r.engine, scene));
    await turn();
    draw(r.engine, scene);
    await turn();
    assert.equal(colour.value?.format, 'rgba8unorm');
  } finally { r.close(); }
});

test('WebGPU: a camera view drawn after the frame that serves a depth read keeps no depth for it', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    const views = await r.engine.prepareViews(scene, [{ camera: r.engine.createCamera() }]);
    // The first depth read loads the depth resolve.
    const first = settled(pixels(r.engine, scene, { depth: true }));
    await turn();
    for (let i = 0; i < 3; i++) { draw(r.engine, scene); await turn(); }
    assert.equal(first.error, undefined);
    const core = scene.internal, hook = core.onFrame!;
    const asked: unknown[] = [];
    core.onFrame = (backend, view) => {
      const depth = hook(backend, view);
      asked.push([view === undefined, depth]);
      return depth;
    };
    const second = settled(pixels(r.engine, scene, { depth: true }));
    await turn();
    draw(r.engine, scene);
    r.engine.frameViews(scene, views, 1);
    await turn();
    assert.deepEqual(asked, [[true, true], [false, false]]);
    assert.equal(second.error, undefined);
  } finally { r.close(); }
});

test('bad requests, the limit, cancellation and destruction while a read waits', async () => {
  const r = await webgpu();
  try {
    const scene = await r.engine.createScene(content());
    const read = (o?: ReadbackOptions) => pixels(r.engine, scene, o);
    await assert.rejects(read({ texture: 0 }), /texture 0 is not a view target of the scene/);
    await assert.rejects(read({ texture: 1, depth: true }), /a view target has no depth/);
    await assert.rejects(read({ rect: { x: 0, y: 0, width: 1.5, height: 1 } }), /rect must be whole pixels/);
    await assert.rejects(read({ rect: { x: -1, y: 0, width: 1, height: 1 } }), /rect must be whole pixels/);
    const aborted = new AbortController();
    aborted.abort(new Error('not wanted'));
    await assert.rejects(read({ signal: aborted.signal }), /not wanted/);
    const later = new AbortController();
    const cancelled = settled(read({ signal: later.signal }));
    await turn();
    later.abort(new Error('changed my mind'));
    await turn();
    assert.match(cancelled.error!.message, /changed my mind/);
    draw(r.engine, scene);
    await turn();
    assert.equal(r.copies.length, 0, 'a cancelled read copies nothing');
    const waiting = Array.from({ length: 8 }, () => settled(read()));
    await turn();
    await assert.rejects(read(), /8 reads are waiting already/);
    draw(r.engine, scene);
    await turn();
    assert.equal(waiting.filter((w) => w.value !== undefined).length, 8, 'all eight from one frame');
    // Destroyed with one read queued and one copied but not yet mapped.
    const copied = settled(read());
    await turn();
    draw(r.engine, scene);
    const queued = settled(read());
    await turn();
    scene.destroy();
    await turn();
    assert.match(queued.error!.message, /destroyed/);
    assert.ok(copied.value !== undefined || /destroyed/.test(copied.error!.message));
    await assert.rejects(pixels(r.engine, scene), /destroyed/);
    const other = await r.engine.createScene(content());
    const last = settled(pixels(r.engine, other));
    await turn();
    r.engine.destroy();
    await turn();
    assert.match(last.error!.message, /destroyed/);
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('WebGL 2: a reader destroyed while its fence waits frees the buffer', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 5, 3).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  try {
    const gl = fake.gl;
    Object.assign(gl, { clientWaitSync: () => gl.TIMEOUT_EXPIRED });
    const scene = await engine.createScene(content());
    draw(engine, scene);
    const before = engine.stats.bufferBytes;
    const reader = createReadback(engine, scene);
    const read = settled(reader.read());
    await turn();
    draw(engine, scene);
    await turn();
    draw(engine, scene);
    assert.equal(engine.stats.bufferBytes, before + 5 * 3 * 4);
    reader.destroy();
    // Past the next look at the fence.
    await new Promise((resolve) => setTimeout(resolve, 20));
    draw(engine, scene);
    assert.match(read.error!.message, /destroyed/);
    assert.equal(engine.stats.bufferBytes, before);
  } finally { engine.destroy(); }
});

test('WebGL 2: context loss rejects queued and in-flight reads even when restored before the next poll', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 5, 3);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', onError: () => {} });
  try {
    const scene = await engine.createScene(content());
    const initial = canvas.listeners;
    const reader = createReadback(engine, scene);
    let polls = 0;
    fake.gl.clientWaitSync = () => { polls++; return fake.gl.CONDITION_SATISFIED; };
    const flight = assert.rejects(reader.read(), /context was lost/);
    draw(engine, scene);
    await Promise.resolve(); // The copy has been issued, its fence has yet to be polled.
    const queued = assert.rejects(reader.read(), /context was lost/);
    fake.lost = true;
    canvas.dispatchEvent(new Event('webglcontextlost'));
    fake.lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await Promise.all([flight, queued]);
    await assert.rejects(reader.read(), /context was lost/);
    await turn();
    assert.equal(polls, 0);
    assert.equal(canvas.listeners, initial);
  } finally { engine.destroy(); }
});

test('WebGL 2: a fence is polled without waiting, canvas rows are turned to run from the top, a target read is floats', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 5, 3).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  try {
    const gl = fake.gl as unknown as Record<string, (...a: never[]) => unknown> & WebGL2RenderingContext;
    const reads: number[][] = [];
    let polls = 0;
    const real = gl as unknown as { readPixels(...a: unknown[]): void };
    const readPixels = real.readPixels.bind(gl);
    real.readPixels = (...a) => { if (a.length === 7 && a[6] === 0) reads.push(a.slice(0, 6) as number[]); else readPixels(...a); };
    Object.assign(gl, {
      clientWaitSync: (_: unknown, flags: number, timeout: number) => {
        assert.deepEqual([flags, timeout], [0, 0], 'never waits');
        return ++polls < 3 ? gl.TIMEOUT_EXPIRED : gl.CONDITION_SATISFIED;
      },
      // As readPixels leaves them: the bottom row first.
      getBufferSubData: (_: number, __: number, out: Uint8Array | Float32Array) => {
        for (let i = 0; i < out.length; i++) out[i] = out instanceof Uint8Array ? Math.floor(i / 20) * 10 : i;
      },
    });
    const scene = await engine.createScene(content());
    const canvas = pixels(engine, scene, { rect: { x: 0, y: 0, width: 5, height: 3 } });
    await turn();
    draw(engine, scene);
    const got = await canvas;
    assert.equal(polls, 3);
    assert.deepEqual(reads[0], [0, 0, 5, 3, gl.RGBA, gl.UNSIGNED_BYTE]);
    assert.deepEqual([got.format, got.data[0], got.data[20], got.data[40]], ['rgba8unorm', 20, 10, 0]);
    const target = pixels(engine, scene, { texture: 1, rect: { x: 1, y: 1, width: 2, height: 1 } });
    await turn();
    draw(engine, scene);
    const floats = await target;
    assert.deepEqual(reads[1], [1, 1, 2, 1, gl.RGBA, gl.FLOAT]);
    assert.deepEqual([floats.format, [...floats.data]], ['rgba32float', [0, 1, 2, 3, 4, 5, 6, 7]]);
    await assert.rejects(pixels(engine, scene, { depth: true }), /depth cannot be read on WebGL 2/);
    const pending = settled(pixels(engine, scene));
    await turn();
    draw(engine, scene);
    scene.destroy();
    await turn();
    assert.match(pending.error!.message, /destroyed/);
  } finally { engine.destroy(); }
});
