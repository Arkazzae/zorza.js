// Fixed coverage on the shared shadow atlas. examples/thin-shadow-check measures the light on both backends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { checkHookDesc, createHookRegistry, engineModuleNames, hookDepthWgsl, hookForwardWgsl, registerHooks, type HookDesc } from '../../src/render/hooks.ts';
import { hookId } from '../../src/render/material-options.ts';
import { UNLIT } from '../../src/render/materials.ts';
import type { ShadowViews } from '../../src/render/shadow-views.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const names = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const plain = { name: 'fabric', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
const half = { ...plain, shadowOpacity: 0.5 } as const;

test('a shadow fraction belongs to a lit blend hook and is part of its registered identity', () => {
  for (const shadowOpacity of [-1, 0.125, 0.6, 1, NaN, Infinity, null, '0.5']) {
    assert.throws(() => checkHookDesc({ ...plain, shadowOpacity } as HookDesc, names), /fabric: shadowOpacity/);
  }
  assert.throws(() => checkHookDesc({ ...half, castShadows: false }, names), /shadowOpacity.*castShadows/);
  const registry = createHookRegistry();
  const [def] = registerHooks(registry, [half], names);
  assert.throws(() => registerHooks(registry, [{ ...half, shadowOpacity: 0.25 }], names), /other source or options/);
  const hooks = new Map([[def.name, def]]), material = { name: 'sheet', hook: def.name };
  assert.equal(hookId({ ...material, alphaMode: 'blend' }, 1, 0, hooks), def.id);
  for (const alphaMode of ['opaque', 'mask', 'additive'] as const) {
    assert.throws(() => hookId({ ...material, alphaMode }, 1, 0, hooks), /sheet.*shadowOpacity.*lit material/);
  }
  assert.throws(() => hookId({ ...material, alphaMode: 'blend' }, 1, UNLIT, hooks), /sheet.*shadowOpacity/);
});

test('zero opacity leaves ordinary hook text unchanged and a positive fraction follows a vertex hook', () => {
  const ordinary = { id: 1, ...checkHookDesc(plain, names) }, zero = { id: 1, ...checkHookDesc({ ...plain, shadowOpacity: 0 }, names) };
  assert.equal(hookDepthWgsl(shadowDepthWgsl, zero), shadowDepthWgsl);
  assert.ok(hookForwardWgsl(forwardModuleWgsl(0), zero) === hookForwardWgsl(forwardModuleWgsl(0), ordinary));
  const wgsl = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
  const thin = { id: 2, ...checkHookDesc({ ...half, wgsl, maxDisplacement: 0 }, names) };
  assert.ok(thin.castShadows && !thin.quiet);
  const text = hookDepthWgsl(shadowDepthWgsl, thin);
  assert.match(text, /hookVertexApply\(vec3f\(dot\(s.r0, bind\)/);
  assert.match(text, /rank < 2u/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: only affected shadow views draw a skinned blend on joint writes, material swaps and removal`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      const mesh = buildMesh({ name: 'sheet', positions: [-1, 0, 0, 0, 0, 1, 1, 0, 0], indices: [0, 1, 2],
        joints: Array(12).fill(0), weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] });
      const scene = await engine.createScene({
        meshes: [mesh],
        materials: [{ name: 'half', hook: half.name, alphaMode: 'blend' }, { name: 'clear', alphaMode: 'blend' },
          { name: 'quarter', hook: 'quarter', alphaMode: 'blend' }],
        lights: [-5, 5].map(x => ({ kind: 'spot' as const, position: [x, 5, 0] as const, direction: [0, -1, 0] as const,
          range: 8, innerAngle: 0.3, outerAngle: 0.5, castShadows: true, intensity: 30, shadow: { resolution: 0.5 } })),
      }, { hooks: [half, { ...plain, name: 'quarter', shadowOpacity: 0.25 }] });
      const views = (scene.internal as unknown as { shadows: ShadowViews }).shadows;
      const camera = engine.createCamera({ position: [0, 9, 15], target: [0, 0, 0] });
      const joint = scene.allocateJoints(1), sheet = scene.add(0, { jointOffset: joint, position: [-5, 0, 0] });
      let time = 0;
      const frame = () => {
        engine.frame(scene, camera, time += 16);
        return [views.updateCount, ...views.dynCount];
      };
      assert.deepEqual(frame(), [2, 1, 0]);
      assert.deepEqual(frame(), [0, 1, 0], 'unchanged views stay cached');
      scene.joints[joint * 12 + 3] = 0.2;
      scene.markJoints(joint, 1);
      assert.deepEqual(frame(), [1, 1, 0]);
      sheet.material = 'quarter';
      assert.deepEqual(frame(), [1, 1, 0], 'the same number of casters can give another depth');
      sheet.material = 'clear';
      assert.deepEqual(frame(), [1, 0, 0], 'the last thin caster left');
      sheet.material = 'half';
      assert.deepEqual(frame(), [1, 1, 0]);
      sheet.castShadows = false;
      assert.deepEqual(frame(), [1, 0, 0]);
      sheet.castShadows = true;
      assert.deepEqual(frame(), [1, 1, 0]);
      sheet.remove();
      assert.deepEqual(frame(), [1, 0, 0]);
      scene.freeJoints(joint, 1);
      scene.destroy();
    } finally { engine.destroy(); gpu?.restore(); }
  });
}
