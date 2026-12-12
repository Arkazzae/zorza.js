// The portable hook opts in at registration. Exercise both real scene builders and their composed shader texts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { checkHookDesc, createHookRegistry, registerHooks, type HookDesc } from '../../src/render/hooks.ts';
import type { IrradianceGridDesc } from '../../src/render/irradiance-grid.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const mesh = buildMesh({ name: 'receiver', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const irradianceGrid: IrradianceGridDesc = {
  size: [2, 2, 2], bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, irradiance: new Float32Array(8 * 18).fill(0.5),
};
const wgsl = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
const receiver: HookDesc = { name: 'solid', wgsl, receiveIrradianceGrid: true };

test('the diffuse receiver is opt-in and part of the hook identity', () => {
  const reg = createHookRegistry(), names = new Set<string>();
  const [original] = registerHooks(reg, [{ name: 'solid', wgsl }], names);
  assert.equal(registerHooks(reg, [{ ...receiver, receiveIrradianceGrid: false }], names)[0], original);
  assert.throws(() => registerHooks(reg, [receiver], names), /other source or options/);
  assert.throws(() => checkHookDesc({ ...receiver, receiveIrradianceGrid: 1 as never }, names), /receiveIrradianceGrid must be a boolean/);
  // A pre-existing custom GI implementation can still declare the receiver's helper and sampler names.
  const custom = { name: 'custom', wgsl: 'fn gridDiffuse() -> f32 { return 1.0; }\n' + wgsl, textures: ['irradianceGrid'] };
  assert.doesNotThrow(() => checkHookDesc(custom, names));
  assert.throws(() => checkHookDesc({ ...custom, receiveIrradianceGrid: true }, names), /irradianceGrid.*rename/);
  assert.throws(() => checkHookDesc({ ...custom, textures: [], receiveIrradianceGrid: true }, names), /gridDiffuse.*rename/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': opaque and cutout hooks share the stock irradiance path, including when a scene reuses the hook without a grid', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu ? null : createFakeGl();
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl).canvas, { backend, tier: 'medium' });
    try {
      const modules: string[] = [];
      if (gpu) {
        const device = gpu.device()!, create = device.createShaderModule.bind(device);
        device.createShaderModule = d => { modules.push(d.code); return create(d); };
      }
      const fragments = () => (gl ? gl.named('shaderSource').map(c => c[2] as string) : modules)
        .filter(t => t.includes('hookSurfaceApply('));
      const hooks = [receiver, { ...receiver, name: 'cutout' }, { ...receiver, name: 'blended' }, { ...receiver, name: 'flat' },
        { name: 'legacy', wgsl }, { name: 'manual', wgsl, receiveIrradianceGrid: false }];
      const materials: SceneContent['materials'] = [
        { name: 'wall', hook: 'solid' }, { name: 'leaves', hook: 'cutout', alphaMode: 'mask' },
        { name: 'water', hook: 'blended', alphaMode: 'blend' }, { name: 'sky', hook: 'flat', unlit: true },
        { name: 'legacy', hook: 'legacy' }, { name: 'manual', hook: 'manual' },
      ];
      const scene = await engine.createScene({ meshes: [mesh], materials }, { hooks, irradianceGrid });
      assert.equal(scene.irradianceGridCaps?.supported, true);
      const texts = fragments();
      for (const hook of hooks) {
        const found = texts.filter(t => t.includes('// ---- hook ' + hook.name + '\n'));
        assert.ok(found.length, hook.name);
        const count = ['solid', 'cutout'].includes(hook.name) ? 1 : 0;
        for (const text of found) {
          assert.equal(text.split('gridDiffuse(P, N, s.ng)').length - 1, count, hook.name);
          assert.equal(text.split('.rgb + gridLight;').length - 1, count, hook.name);
        }
      }
      scene.destroy();
      const off = await engine.createScene({ meshes: [mesh], materials: [materials[0]] }, { hooks: [receiver] });
      const plain = fragments().slice(texts.length);
      assert.ok(plain.length && plain.every(t => !t.includes('gridDiffuse(')));
      off.destroy();
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

test('webgl2: budget hook textures together with the grid and fall back before allocating an unsupported grid', async () => {
  const gl = createFakeGl();
  const engine = await createEngine(new FakeCanvas(gl.gl).canvas, { backend: 'webgl2' });
  try {
    // Six stock samplers, two material maps, eight hook textures. One more sampler would exceed the WebGL 2 minimum.
    const textures = Array.from({ length: 8 }, (_, i) => 't' + i);
    const image = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) };
    const content: SceneContent = {
      meshes: [mesh], textures: [{ name: 'base', usage: 'baseColor', image }, { name: 'orm', usage: 'orm', image }],
      materials: [{ name: 'full', hook: 'solid', baseColorTexture: 0, ormTexture: 1 }],
    };
    const full = await engine.createScene(content, { hooks: [{ ...receiver, textures }], irradianceGrid });
    const caps = full.irradianceGridCaps!;
    assert.equal(caps.supported, false);
    assert.equal(caps.residentBytes, 0);
    assert.match(caps.reason!, /16 WebGL 2 fragment samplers/);
    assert.throws(() => full.updateIrradianceGrid(irradianceGrid), /fragment samplers/);
    full.destroy();
    const fits = await engine.createScene({ ...content, materials: [{ name: 'fits', hook: 'solid', baseColorTexture: 0 }] },
      { hooks: [{ ...receiver, textures }], irradianceGrid });
    assert.equal(fits.irradianceGridCaps?.supported, true);
    fits.destroy();
    const custom = await engine.createScene({ ...content, materials: [{ ...content.materials![0], hook: 'manual' }] },
      { hooks: [{ name: 'manual', wgsl, textures }], irradianceGrid });
    assert.equal(custom.irradianceGridCaps?.supported, true);
    custom.destroy();
  } finally { engine.destroy(); }
});
