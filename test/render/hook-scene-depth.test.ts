// A hook that calls sceneDepthAt: found in its source, refused where the vertex stage reaches it, and taken only by a
// blended material without volumeFade. examples/scene-depth-check holds the pictures.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { checkHookDesc, engineModuleNames, hookForwardWgsl, type HookDef } from '../../src/render/hooks.ts';
import { hookId } from '../../src/render/material-options.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { installFakeWebGpu } from './fakes.ts';
import { markSceneDepth } from '../../src/render/hook-streams.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const def = (wgsl: string, extra: object = {}): HookDef => ({ id: 1, ...checkHookDesc({ name: 'h', wgsl, ...extra }, NAMES) });
const SOFT = `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  let wall = sceneWorldAt(p.xy / p.w, sceneDepthAt(p.xy / p.w));
  o.alpha = s.alpha * clamp(length(wall - s.world), 0.0, 1.0);
  return o;
}`;

test('a hook reads the scene depth only when its own code calls the engine\'s sceneDepthAt', () => {
  assert.ok(def(SOFT).sceneDepth);
  assert.equal(def('// sceneDepthAt(uv)\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }').sceneDepth, undefined);
  assert.equal(def('fn sceneDepthAt(uv: vec2f) -> f32 { return uv.x; }\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.alpha = sceneDepthAt(s.uv); return o; }').sceneDepth, undefined);
  const wgsl = hookForwardWgsl(forwardModuleWgsl(0), def(SOFT));
  assert.match(wgsl, /@group\(3\) @binding\(0\) var sceneDepthTex: texture_depth_2d;/);
  assert.equal(wgsl.match(/fn sceneDepthAt/g)?.length, 1);
});

test('the vertex stage may not reach the scene depth', () => {
  assert.throws(() => def(`fn depth() -> f32 { return sceneDepthAt(vec2f(0.5)); }
fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position * depth(), v.normal, v.tangent); }`, { maxDisplacement: 1 }),
  /fn vertex reaches sceneDepthAt/);
});

test('a blended material of any alphaMode takes it, and no other', () => {
  const hooks = new Map([['h', def(SOFT)]]);
  const id = (m: object, features = 0): number => hookId({ name: 'm', hook: 'h', ...m }, 0, features, hooks);
  assert.equal(id({ alphaMode: 'blend' }), 1);
  for (const alphaMode of ['additive', 'premultiplied', 'multiply']) assert.equal(id({ alphaMode }), 1);
  for (const m of [{}, { alphaMode: 'opaque' }, { alphaMode: 'mask' }]) assert.throws(() => id(m), /calls sceneDepthAt/);
  for (const m of [{ volumeFade: 1 }, { glass: { transmission: 0.5 } }]) assert.throws(() => id({ alphaMode: 'blend', ...m }), /calls sceneDepthAt/);
});

test('its materials are marked to draw from the dynamic set, and a scene without such a hook marks none', () => {
  const content = (materials: object[], scale: unknown = 1) => ({
    materials, meshes: [{ submeshes: [{ material: 1 }] }], statics: [{ mesh: 0, scale }],
  });
  const readers = new Uint8Array(3), hooks = new Map([['h', def(SOFT)]]);
  assert.equal(markSceneDepth(hooks, content([{}, { hook: 'h' }, { hook: 'x' }]), readers), true);
  assert.deepEqual([...readers], [0, 3, 0]);
  for (const scale of [[1, 2, 1], -1]) assert.throws(() => markSceneDepth(hooks, content([{}, { hook: 'h' }], scale), readers), /per-axis or negative/);
  const plain = def('fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }');
  assert.equal(markSceneDepth(new Map([['h', plain]]), content([{}, { hook: 'h' }], [1, 2, 1]), readers), false);
});

test('the depth is one of the hook\'s eight textures', () => {
  const textures = Array.from({ length: 8 }, (_, k) => `t${k}`);
  assert.throws(() => def(SOFT, { textures }), /calls sceneDepthAt, which takes one of a hook's 8 textures; it declares 8/);
  assert.ok(def(SOFT, { textures: textures.slice(1) }).sceneDepth);
});

test('one sample: the depth copy of a view goes with its view list, and a canvas resize keeps one', async () => {
  const gpu = installFakeWebGpu();
  try {
    const engine = await createEngine(gpu.canvas, { tier: 'low', msaa: 1, fixedDt: 1 / 60 });
    const device = gpu.device()!, make = device.createTexture.bind(device), live = new Set<GPUTexture>();
    device.createTexture = (d) => {
      const texture = make(d), destroy = texture.destroy.bind(texture);
      if (d.label === 'scene depth (copy)') live.add(texture);
      texture.destroy = () => { live.delete(texture); destroy(); };
      return texture;
    };
    const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
    const content: SceneContent = {
      meshes: [panel], materials: [{ name: 'wall' }, { name: 'soft', hook: 'soft', alphaMode: 'blend' }],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 0, position: [0, 0, 0], materials: [1] }], lights: [],
    };
    const scene = await engine.createScene(content, { hooks: [{ name: 'soft', wgsl: SOFT }] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let time = 0;
    for (let k = 0; k < 5; k++) {
      const views = await engine.prepareViews(scene, [{ camera }]);
      for (let i = 0; i < 3; i++) engine.frameViews(scene, views, time += 16);
      assert.equal(live.size, 1, 'the view drew with its copy');
      views.release();
      assert.equal(live.size, 0, `list ${k}: the copy went with the list`);
    }
    for (let k = 0; k < 5; k++) {
      (gpu.canvas as { width: number }).width += 16;
      for (let i = 0; i < 3; i++) engine.frame(scene, camera, time += 16);
      assert.equal(live.size, 1, `resize ${k}`);
    }
    scene.destroy();
    assert.equal(live.size, 0);
  } finally { gpu.restore(); }
});
