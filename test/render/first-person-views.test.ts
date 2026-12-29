// Several first-person layers and camera views (zorzajs/first-person): on fake devices, which instance each view draws
// in the world and which in its layer, and what each view keeps of its own. The picture is examples/first-person-check.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene } from '../../src/index.ts';
import { createFirstPersonLayer, type FirstPersonLayer } from '../../src/first-person/index.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { VV_CURRENT, VV_PREVIOUS } from '../../src/render/taa-math.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { until } from '../support/until.ts';

const BACKENDS = ['webgpu', 'webgl2'] as const;

/** A mesh of `triangles` copies of one triangle, so that a draw's index count says which instance it draws. */
const mesh = (name: string, triangles: number) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: Array.from({ length: triangles }, () => [0, 1, 2]).flat(),
});
/** Index counts: the wall 3, the hand of player k 3k + 6. */
const content = () => ({
  meshes: [mesh('wall', 1), ...[0, 1, 2, 3].map((k) => mesh(`hand${k}`, k + 2))],
  materials: [{}],
  statics: [{ mesh: 0, position: [0, 0, -5] as [number, number, number] }],
});

/** Layer k holds bit k + 1. */
const bit = (k: number): number => 2 << k;

interface Rig {
  readonly engine: Engine;
  /** `world:9` for a draw of the world's of 9 indices, `layer:9` for one of a layer's, `view` at the end of a view. */
  readonly draws: string[];
  readonly misuse: () => unknown;
  close(): void;
}

async function rig(backend: (typeof BACKENDS)[number], options: { msaa?: 1 } = {}): Promise<Rig> {
  const draws: string[] = [];
  if (backend === 'webgpu') {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { backend, fixedDt: 1 / 60, ...options });
    const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => {
        const pass = render(d), label = d.label!;
        const who = /^forward/.test(label) ? 'world' : label === 'first person' ? 'layer' : null;
        if (/^output/.test(label)) draws.push('view');
        if (who !== null) {
          const indexed = pass.drawIndexed.bind(pass);
          pass.drawIndexed = (...a) => { draws.push(`${who}:${a[0]}`); indexed(...a); };
        }
        return pass;
      };
      return encoder;
    };
    return { engine, draws, misuse: () => fake.misuse, close: () => { engine.destroy(); fake.restore(); } };
  }
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend, fixedDt: 1 / 60, ...options });
  const gl = fake.gl as unknown as Record<string, (...a: number[]) => void>;
  let layer = false, target: unknown = null;
  const wrap = (name: string, seen: (...a: number[]) => void): void => {
    const call = gl[name].bind(gl);
    gl[name] = (...a) => { seen(...a); call(...a); };
  };
  wrap('depthRange', (from) => { layer = from !== 0; });
  wrap('bindFramebuffer', (point, fbo) => { if (point !== fake.gl.READ_FRAMEBUFFER) target = fbo; });
  wrap('drawArrays', () => { if (target === null) draws.push('view'); });
  wrap('drawElementsInstanced', (_mode, count) => { draws.push(`${layer ? 'layer' : 'world'}:${count}`); });
  return { engine, draws, misuse: () => fake.misuse, close: () => engine.destroy() };
}

/** The wall, and a hand of each of four players before the camera, each on its player's bit. */
async function populate(engine: Engine) {
  const scene = await engine.createScene(content(), { editable: true });
  const hands = [0, 1, 2, 3].map((k) => {
    const hand = scene.add(`hand${k}`, { visibility: bit(k) });
    hand.position.set((k - 1.5) / 10, -0.2, -0.6);
    return hand;
  });
  const camera = (mask = -1) => { const c = engine.createCamera(); lookAt(c, 0, 0, 0, 0, 0, -1); c.mask = mask; return c; };
  return { scene, hands, camera };
}

const layers = (scene: Scene, count: number): Promise<FirstPersonLayer[]> =>
  Promise.all(Array.from({ length: count }, (_, k) => createFirstPersonLayer(scene, { visibility: bit(k), fovY: 0.6 + k / 10 })));

/** What each view of the last frame drew, sorted: the order within a view is the renderer's. */
function views(draws: readonly string[]): string[] {
  const out: string[][] = [[]];
  for (const d of draws) {
    if (d === 'view') out.push([]);
    // The wall is a static: WebGPU draws it from a bundle and WebGL 2 one call at a time, so it is left out.
    else if (d !== 'world:3') out.at(-1)!.push(d);
  }
  // WebGPU marks a view where its output pass begins, WebGL 2 where it draws: nothing follows either.
  return out.slice(0, -1).map((v) => v.sort().join(' '));
}

/** Draws `count` frames with `frame` and returns the views of the last. */
function drawn(r: Rig, frame: () => void): string[] {
  frame();
  r.draws.length = 0;
  frame();
  return views(r.draws);
}

let time = 0;
const quarter = (k: number) => ({ x: (k % 2) * 32, y: Math.floor(k / 2) * 24, width: 32, height: 24 });
/** Several draws of a view, as views() writes them. */
const sorted = (...d: string[]): string => d.sort().join(' ');

for (const backend of BACKENDS) {
  test(`${backend}: each view draws the layer its mask holds, for 1, 2 and 4 layers`, async () => {
    for (const count of [1, 2, 4]) {
      const r = await rig(backend);
      try {
        const { scene, camera } = await populate(r.engine);
        await layers(scene, count);
        const list = await r.engine.prepareViews(scene, Array.from({ length: count }, (_, k) => ({ camera: camera(), mask: 1 | bit(k), rect: quarter(k) })));
        // A hand whose player has no layer is a world object, which these masks leave out.
        assert.deepEqual(drawn(r, () => r.engine.frameViews(scene, list, (time += 16))),
          Array.from({ length: count }, (_, k) => `layer:${3 * k + 6}`), `${count} layers`);
        assert.deepEqual(r.misuse(), []);
      } finally { r.close(); }
    }
  });

  test(`${backend}: a mask with no layer draws none, one with two draws the first made and neither in the world`, async (t) => {
    const r = await rig(backend);
    const warned: string[] = [];
    t.mock.method(console, 'warn', (m: string) => { warned.push(m); });
    try {
      const { scene, camera } = await populate(r.engine);
      // Player 2's layer is made first.
      await createFirstPersonLayer(scene, { visibility: bit(1), fovY: 0.6 });
      await createFirstPersonLayer(scene, { visibility: bit(0), fovY: 0.7 });
      const frame = (mask: number) => { const c = camera(mask); return drawn(r, () => r.engine.frame(scene, c, (time += 16))); };
      assert.deepEqual(frame(1), ['']);
      assert.deepEqual(frame(1 | bit(0)), ['layer:6']);
      assert.equal(warned.length, 0, warned.join());
      assert.deepEqual(frame(1 | bit(0) | bit(1)), ['layer:9']);
      // Every bit, the default: hands 3 and 4 have no layer and are world objects.
      assert.deepEqual(frame(-1), [sorted('layer:9', 'world:12', 'world:15')]);
      assert.equal(warned.length, 1, warned.join());
      assert.match(warned[0], /several first-person layers: it draws the layer of visibility 4/);
      assert.deepEqual(r.misuse(), []);
    } finally { r.close(); }
  });

  test(`${backend}: the layer of a view with nothing in it still keeps the others' instances out`, async () => {
    const r = await rig(backend);
    try {
      const { scene, camera, hands } = await populate(r.engine);
      await layers(scene, 2);
      hands[0].visible = false;
      const c = camera(1 | bit(0) | bit(1));
      assert.deepEqual(drawn(r, () => r.engine.frame(scene, c, (time += 16))), ['']);
      assert.deepEqual(r.misuse(), []);
    } finally { r.close(); }
  });

  test(`${backend}: layers made before any instance has bits of its own draw the world alone`, async () => {
    const r = await rig(backend);
    try {
      const scene = await r.engine.createScene(content(), { editable: true });
      await layers(scene, 2);
      // An ordinary object with the mesh of hand 3, on bit 0.
      scene.add('hand3').position.set(0, 0, -3);
      const camera = r.engine.createCamera();
      lookAt(camera, 0, 0, 0, 0, 0, -1);
      assert.deepEqual(drawn(r, () => r.engine.frame(scene, camera, (time += 16))), ['world:15']);
      const list = await r.engine.prepareViews(scene, [0, 1].map((k) => ({ camera, mask: 1 | bit(k), rect: quarter(k) })));
      const frame = () => drawn(r, () => r.engine.frameViews(scene, list, (time += 16)));
      assert.deepEqual(frame(), ['world:15', 'world:15']);
      const hand = scene.add('hand0', { visibility: bit(0) });
      hand.position.set(0, -0.2, -0.6);
      assert.deepEqual(frame(), [sorted('layer:6', 'world:15'), 'world:15']);
      hand.remove();
      assert.deepEqual(frame(), ['world:15', 'world:15']);
      assert.deepEqual(r.misuse(), []);
    } finally { r.close(); }
  });

  test(`${backend}: layers come and go between frames, edits see them all, and the last takes what they shared`, async () => {
    const r = await rig(backend);
    try {
      const { scene, camera } = await populate(r.engine);
      const memory = (): number[] => [r.engine.stats.bufferBytes, r.engine.stats.textureBytes, r.engine.stats.targetBytes];
      const c = camera(1 | bit(1)), frame = () => drawn(r, () => r.engine.frame(scene, c, (time += 16)));
      frame();
      const before = memory();
      const [first] = await layers(scene, 1);
      frame();
      const one = memory();
      assert.deepEqual(frame(), ['world:9'], "player 2 has no layer yet");
      const second = await createFirstPersonLayer(scene, { visibility: bit(1), fovY: 0.9 });
      assert.deepEqual(frame(), ['layer:9']);
      assert.deepEqual(memory(), one, 'a second layer takes no memory of the GPU');
      await assert.rejects(createFirstPersonLayer(scene, { visibility: bit(1) | bit(5), fovY: 1 }), /visibility 68 shares a bit .* visibility is 4/);
      let failed: unknown = null, done = false;
      const edit = scene.edit();
      edit.addStatics([{ mesh: 0, position: [0, 1, -3], visibility: bit(1) }]);
      edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; failed = e; });
      assert.ok(await until(() => done, frame));
      assert.match(String(failed), /a static placement has a visibility bit of the layer/);
      second.remove();
      second.remove();
      assert.deepEqual(frame(), ['world:9']);
      // What the first one left behind is freed with it, and its bit is free again.
      first.remove();
      frame();
      assert.deepEqual(memory(), before);
      await layers(scene, 4);
      assert.deepEqual(frame(), ['layer:9']);
      scene.destroy();
      await assert.rejects(createFirstPersonLayer(scene, { visibility: bit(0), fovY: 1 }), /destroyed/);
      assert.deepEqual(r.misuse(), []);
    } finally { r.close(); }
  });
}

test('each temporal view draws its hands with the matrices that view drew last, whichever came first', async () => {
  for (const how of ['layers first', 'views first', 'upscaled'] as const) {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60, ...how === 'upscaled' ? { msaa: 1 as const } : {} });
    // A view under 64 pixels a side is not upscaled.
    fake.canvas.width = 256; fake.canvas.height = 192;
    try {
      const { scene, camera } = await populate(engine);
      const cameras = [camera(), camera()];
      const spec = () => cameras.map((c, k) => ({ camera: c, mask: 1 | bit(k), rect: { x: k * 128, y: 0, width: 128, height: 192 }, ...how === 'upscaled' ? {} : { temporalScale: 1 } }));
      // engine.post.taa stays off: the views' own temporal frames are all there are.
      if (how === 'upscaled') await createUpscaler(scene);
      let list = how === 'views first' ? await engine.prepareViews(scene, spec()) : null;
      await layers(scene, 2);
      list ??= await engine.prepareViews(scene, spec());
      const written: Float32Array[] = [];
      const queue = (fake.device() as unknown as GPUDevice).queue, write = queue.writeBuffer.bind(queue);
      queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, at = 0, size?: number) => {
        if (buffer.label === 'first person movers view') written.push(new Float32Array(data.slice(at, at + size!)));
        write(buffer, offset, data, at, size);
      }) as GPUQueue['writeBuffer'];
      for (let i = 0; i < 30; i++) {
        lookAt(cameras[0], i / 50, 0, 0, 0, 0, -1);
        lookAt(cameras[1], 0, -i / 70, 0, 0, 0, -1);
        engine.frameViews(scene, list, (time += 16));
        // Layers made before the views are ready for them: both move from the first frame.
        if (i === 0 && how === 'layers first') assert.equal(written.length, 2);
        await new Promise((next) => setTimeout(next));
      }
      assert.ok(written.length >= 4, `${how}: both views draw their hands' velocity, ${written.length} writes`);
      const [beforeA, beforeB, a, b] = written.slice(-4);
      for (const [name, was, now] of [['left', beforeA, a], ['right', beforeB, b]] as const) {
        const previous = now.slice(VV_PREVIOUS, VV_PREVIOUS + 16), current = was.slice(VV_CURRENT, VV_CURRENT + 16);
        previous.forEach((v, i) => assert.ok(Math.abs(v - current[i]) < 1e-5, `${how}, ${name}: previous[${i}] ${v}, drawn last ${current[i]}`));
      }
      assert.notDeepEqual([...a.slice(VV_CURRENT, VV_CURRENT + 16)], [...b.slice(VV_CURRENT, VV_CURRENT + 16)]);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.deepEqual(fake.misuse, []);
    } finally { engine.destroy(); fake.restore(); }
  }
});

test('webgpu: the depth lift keeps one texture for each set of targets that lives', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const device = fake.device() as unknown as GPUDevice, create = device.createTexture.bind(device);
    let made = 0;
    device.createTexture = (d) => { if (d.label === 'first person depth') made++; return create(d); };
    engine.post.depthOfField = true;
    const { scene, camera } = await populate(engine);
    await layers(scene, 1);
    const c = camera(1 | bit(0));
    const frames = (): number => {
      for (let k = 0; k < 3; k++) engine.frame(scene, c, (time += 16));
      return engine.stats.targetBytes;
    };
    const size = (w: number, h: number): number => {
      fake.canvas.width = w;
      fake.canvas.height = h;
      engine.resize(w, h, 1);
      return frames();
    };
    const first = size(640, 360);
    assert.ok(made > 0, 'the lift ran');
    for (let i = 1; i <= 10; i++) size(640 - 16 * i, 360 - 9 * i);
    assert.equal(size(640, 360), first, 'bytes after resizes');
    // Nine views, more than any fixed number of entries held: each keeps its texture, and the list takes them all.
    const nine = Array.from({ length: 9 }, (_, k) => ({ camera: c, mask: 1 | bit(0), rect: { x: (k % 3) * 200, y: Math.floor(k / 3) * 100, width: 200, height: 100 } }));
    for (let turn = 0; turn < 2; turn++) {
      const list = await engine.prepareViews(scene, nine);
      const draw = () => engine.frameViews(scene, list, (time += 16));
      draw();
      draw();
      const after = made;
      draw();
      draw();
      assert.equal(made, after, 'a texture made in a steady frame');
      list.release();
      assert.equal(frames(), first, 'bytes after a released list');
    }
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

test('webgpu: a released list of temporal views leaves no velocity depth of the layer', async () => {
  const r = await rig('webgpu');
  try {
    r.engine.post.taa = true;
    const { scene, camera } = await populate(r.engine);
    await layers(scene, 1);
    const c = camera(1 | bit(0));
    const frames = (): number => {
      for (let k = 0; k < 3; k++) r.engine.frame(scene, c, (time += 16));
      return r.engine.stats.targetBytes;
    };
    frames();
    assert.ok(await until(() => r.draws.length > 0, frames));
    const before = frames();
    const list = await r.engine.prepareViews(scene, [0, 1].map((k) => ({ camera: c, mask: 1 | bit(0), rect: quarter(k), temporalScale: 1 })));
    for (let k = 0; k < 6; k++) { r.engine.frameViews(scene, list, (time += 16)); await new Promise((next) => setTimeout(next)); }
    list.release();
    assert.equal(frames(), before);
    assert.deepEqual(r.misuse(), []);
  } finally { r.close(); }
});
