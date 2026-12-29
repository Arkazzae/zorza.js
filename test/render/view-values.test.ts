// CameraView.exposure, .hookShared, .screenParams and .post (view-values.ts): each view's frame reads its own, and the
// scene and the engine have theirs back afterwards. examples/view-values-check holds the pictures.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type CameraView, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import type { ScreenPassDesc } from '../../src/render/hook-core.ts';
import { F_EXPOSURE, MATERIAL_FLOATS, REGION_SHARED, SHARED_STRUCTS } from '../../src/render/material-layout.ts';
import { PostStruct } from '../../src/render/post-settings.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const HOOK: HookDesc = {
  name: 'lit', shared: { gain: 'f32', tint: 'vec3f' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = s.globals.tint * s.globals.gain; return o; }',
};
const TINT: ScreenPassDesc = {
  name: 'tint', params: { amount: 1 },
  hook: { name: 'tinted', params: { amount: 'f32' }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.amount; }' },
};
const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = () => ({
  meshes: [quad], materials: [{ name: 'a', hook: 'lit' }],
  textures: [{ name: 'mirror', usage: 'color', target: { width: 32, height: 32 } }], statics: [{ mesh: 0, position: [0, 0, -5] }], lights: [],
}) as unknown as SceneContent;
const options = (): SceneOptions => ({ hooks: [HOOK], hookShared: { values: { gain: 2, tint: [1, 1, 1] } }, screen: [TINT] }) as unknown as SceneOptions;

const FOCUS = f32Index(PostStruct, 'dof') + 1;
const settle = async (): Promise<void> => { for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r)); };

/** gain, tint.r of the hook's block in the scene's table. */
function shared(scene: Scene): number[] {
  const set = scene.internal.materials, at = (REGION_SHARED * set.count + 1 * SHARED_STRUCTS) * MATERIAL_FLOATS;
  return [set.data[at], set.data[at + 1]];
}
const passValue = (scene: Scene): number => (scene.internal.chain!.values('tint')!.data)[0];
const restored = (engine: Engine, scene: Scene): unknown[] => [
  scene.internal.exposure, shared(scene), passValue(scene), engine.post.focusDistance, engine.post.vignette, engine.post.toneMapper,
];
const SCENES_OWN: unknown[] = [1, [2, 1], 1, 5, 0, 'neutral'];

/** What the GPU was given for the uniforms: for WebGPU as each submission read them, one per view. */
interface Drawn { exposure: number; focus: number; gain: number; amount: number }

async function setup(backend: 'webgpu' | 'webgl2') {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  const scene = await engine.createScene(content(), options());
  engine.post.directOutput = false;
  const now: Drawn = { exposure: 0, focus: 0, gain: 0, amount: 0 }, drawn: Drawn[] = [];
  if (fake) {
    const device = fake.device() as unknown as GPUDevice, write = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = (buffer, offset, data, from?, size?) => {
      const label = (buffer as GPUBuffer & { label: string }).label;
      if (label === 'frame') now.exposure = new Float32Array(data as ArrayBuffer)[F_EXPOSURE];
      // preparePost holds the focus distance over the near plane.
      if (label === 'post') now.focus = new Float32Array(data as ArrayBuffer)[FOCUS];
      if (label === 'material params' && shared(scene).length) now.gain = shared(scene)[0];
      if (label.startsWith('screen.') && label.endsWith('params')) now.amount = (data as Float32Array)[0];
      write(buffer, offset, data, from, size);
    };
    const submit = device.queue.submit.bind(device.queue);
    device.queue.submit = (list) => { drawn.push({ ...now }); submit(list); };
  }
  // WebGL 2 runs commands in order, so a draw reads what the scene and the engine hold when it is made.
  const seen = new Set<string>();
  if (gl) {
    const context = gl.gl as unknown as Record<string, (...args: unknown[]) => void>;
    for (const name of ['drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced']) {
      const draw = context[name].bind(context);
      context[name] = (...args) => {
        seen.add([scene.internal.exposure, shared(scene)[0], passValue(scene), engine.post.focusDistance].join(' '));
        draw(...args);
      };
    }
  }
  return { fake, engine, scene, now, drawn, seen };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: each view draws with its own values, and the scene and the engine have theirs back`, async () => {
    const { fake, engine, scene, drawn, seen } = await setup(backend);
    try {
      const camera = engine.createCamera(), mirror = engine.createCamera();
      const first: CameraView = {
        camera, rect: { x: 0, y: 0, width: 32, height: 48 }, exposure: 3, hookShared: { gain: 4 },
        screenParams: { tint: { amount: 0.5 } }, post: { focusDistance: 2, vignette: 0.5, toneMapper: 'aces' },
      };
      const second: CameraView = { camera, rect: { x: 32, y: 0, width: 32, height: 48 } };
      const into: CameraView = { camera: mirror, destination: 0, hookShared: { gain: 9 } };
      const views = await engine.prepareViews(scene, [into, first, second]);
      assert.deepEqual(restored(engine, scene), SCENES_OWN, 'preparing a list leaves no value behind');
      let time = 16;
      const draw = (): void => { drawn.length = 0; seen.clear(); engine.frameViews(scene, views, time += 16); assert.deepEqual(restored(engine, scene), SCENES_OWN); };
      draw();
      await settle();
      draw();
      if (fake) {
        const near = camera.near;
        assert.equal(drawn.length, 3);
        assert.deepEqual(drawn.map((d) => d.exposure), [1, 3, 1]);
        assert.deepEqual(drawn.map((d) => d.gain), [9, 4, 2]);
        assert.deepEqual(drawn.map((d) => d.amount), [1, 0.5, 1]);
        assert.deepEqual(drawn.slice(1).map((d) => Math.round(d.focus * near * 1000) / 1000), [2, 5]);
        assert.deepEqual(fake.misuse, []);
      } else {
        assert.deepEqual([...seen].sort(), ['1 2 1 5', '1 9 1 5', '3 4 0.5 2']);
      }
      // Read every frame from the caller's own object: changed, and taken away again.
      first.exposure = 0.25;
      first.hookShared = { gain: 6, tint: [0, 0, 0] };
      draw();
      if (fake) assert.deepEqual(drawn.map((d) => [d.exposure, d.gain]), [[1, 9], [0.25, 6], [1, 2]]);
      assert.equal(views.views[1].exposure, 0.25, 'the list reads the caller\'s object');
      first.exposure = first.hookShared = first.screenParams = first.post = undefined;
      draw();
      if (fake) assert.deepEqual(drawn.map((d) => [d.exposure, d.gain, d.amount]), [[1, 9, 1], [1, 2, 1], [1, 2, 1]]);
      // A frame's mistake is named, and leaves the scene's values where they were, those put in before it too.
      first.exposure = 2;
      first.hookShared = { gain: 8 };
      first.post = { vignette: 1, focusDistance: Number.NaN };
      assert.throws(() => engine.frameViews(scene, views, time += 16), /view 1: post\.focusDistance: NaN is not a finite number/);
      assert.deepEqual(restored(engine, scene), SCENES_OWN);
      first.post = undefined;
      first.screenParams = { tint: { amount: 3 }, gone: {} };
      assert.throws(() => engine.frameViews(scene, views, time += 16), /view 1: screenParams: no screen pass is called 'gone' \(tint\)/);
      assert.deepEqual(restored(engine, scene), SCENES_OWN);
      engine.frame(scene, camera, time += 16);
      assert.equal(engine.stats.lateCompiles, 0);
      views.release();
    } finally { engine.destroy(); fake?.restore(); }
  });

  test(`${backend}: what a view cannot have is refused by name when the list is prepared`, async () => {
    const { fake, engine, scene } = await setup(backend);
    try {
      const camera = engine.createCamera();
      const refused: [Partial<CameraView>, RegExp][] = [
        [{ exposure: -1 }, /view 0: exposure: -1 is not a finite number of at least 0/],
        [{ exposure: Number.POSITIVE_INFINITY }, /view 0: exposure/],
        [{ hookShared: { nope: 1 } }, /view 0: hookShared: no hook of the scene declares a shared value 'nope'/],
        [{ hookShared: { tint: 1 } }, /view 0: hookShared: tint is a vec3f, which takes 3 numbers/],
        [{ screenParams: { blur: {} } }, /view 0: screenParams: no screen pass is called 'blur' \(tint\)/],
        [{ screenParams: { tint: { size: 1 } } }, /view 0: screenParams\.tint: 'size' is not a parameter/],
        [{ screenParams: { tint: { amount: [1, 2] } } }, /view 0: screenParams\.tint: amount is a f32, which takes a number/],
        [{ post: { renderScale: 0.5 } as never }, /view 0: post: 'renderScale' is not a field a view can have/],
        [{ post: { taa: true } as never }, /view 0: post: 'taa' is not a field a view can have/],
        [{ post: { toneMapper: 'filmic' as never } }, /view 0: post\.toneMapper: filmic is not a tone mapper/],
        [{ destination: 0, exposure: 2 }, /view 0: exposure is for a canvas view/],
        [{ destination: 0, post: { vignette: 1 } }, /view 0: post is for a canvas view/],
      ];
      for (const [fields, message] of refused) {
        await assert.rejects(engine.prepareViews(scene, [{ camera, ...fields }]), message);
        assert.deepEqual(restored(engine, scene), SCENES_OWN);
      }
      const plain = await engine.createScene({ meshes: [quad], textures: [], materials: [{ name: 'p' }], statics: [], lights: [] } as unknown as SceneContent);
      await assert.rejects(engine.prepareViews(plain, [{ camera, hookShared: { gain: 1 } }]), /view 0: hookShared: no hook of the scene declares shared values/);
      await assert.rejects(engine.prepareViews(plain, [{ camera, screenParams: {} }]), /view 0: screenParams: the scene has no screen pass/);
    } finally { engine.destroy(); fake?.restore(); }
  });
}

test('the array given to prepareViews may be used again while the list still loads', async () => {
  const { fake, engine, scene, drawn } = await setup('webgpu');
  try {
    const camera = engine.createCamera(), array: CameraView[] = [];
    // A clipped view loads its module first. The list reads the camera as it takes the view, so the value is written and
    // the array emptied right after that, while the module loads.
    const view: { -readonly [K in keyof CameraView]: CameraView[K] } = {
      destination: 0, clip: [0, 1, 0, 10],
      get camera() { queueMicrotask(() => { view.hookShared = { gain: 9 }; array.length = 0; }); return camera; },
    };
    array.push(view);
    const views = await engine.prepareViews(scene, array);
    assert.equal(array.length, 0);
    let time = 16;
    for (let k = 0; k < 4; k++) { await settle(); engine.frameViews(scene, views, time += 16); }
    assert.ok(drawn.some((d) => d.gain === 9), 'the view into the texture drew with it');
    assert.deepEqual(fake!.misuse, []);
  } finally { engine.destroy(); fake?.restore(); }
});
