// `lit` particles under lamps (ARCHITECTURE §18): the falloff of the shader's own text against the CPU twin of the
// check page; under the fake WebGPU, lit kinds get the lamp module, a group 0 of their own and their emitters' light
// masks, and nothing of it is made for a scene without them; under the fake WebGL 2, the mask is a uniform of each
// lit draw. A casting sun adds its cascades to the lit vertex stage. The pictures are checked on a GPU by examples/particle-lights-check.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { interpretWgsl } from './wgsl-eval.ts';
import { createEngine, lookAt, type ParticleKindDesc, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { PARTICLE_FALLOFF_WGSL, particlesLitWgsl } from '../../shaders/particles-lit.wgsl.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { lampOnParticle } from '../../examples/particle-lights-check/twin.ts';

const content: SceneContent = { meshes: [], materials: [{ name: 'none' }], textures: [], statics: [], lights: [] };
const steam: ParticleKindDesc = { name: 'steam', capacity: 4, maxEmitters: 2, life: 10, size: 1, lit: true };
const cube = box(1, 1, 1);
const spark: ParticleKindDesc = { name: 'spark', capacity: 4, maxEmitters: 1, life: 10, size: 1 };

test('the shader\'s falloff is the CPU twin\'s: inverse square, range window, spot cone, soft wrap', () => {
  const { lampFalloff } = interpretWgsl(PARTICLE_FALLOFF_WGSL, ['lampFalloff'], {});
  const inner = 0.3, outer = 0.6, scale = 1 / (Math.cos(inner) - Math.cos(outer)), offset = -Math.cos(outer) * scale;
  for (const [d, y, range] of [[1, 0, 8], [2.5, 0, 8], [7.9, 0, 8], [9, 0, 8], [2, 0.95, 8], [2, 2, 8]]) {
    const dist = Math.hypot(d, y), L = [d / dist, y / dist, 0];
    // A spot at (d, y, 0) aimed along -x, over a particle whose normal is +z: the wrap is 1 / 2π.
    const cone = { direction: [-1, 0, 0] as [number, number, number], inner, outer };
    const want = lampOnParticle({ position: [d, y, 0], intensity: 3, range, cone }, [0, 0, 0], [0, 0, 1]);
    const got = (lampFalloff(dist * dist, range, L[0], scale, offset) as number) * 3 / (2 * Math.PI);
    assert.ok(Math.abs(got - want) < 1e-5 * Math.max(1, want), `${d}, ${y}: ${got} against ${want}`);
    // A point light: scale 0, offset 1.
    const point = (lampFalloff(dist * dist, range, L[0], 0, 1) as number) / (2 * Math.PI);
    assert.ok(Math.abs(point - lampOnParticle({ position: [d, y, 0], intensity: 1, range }, [0, 0, 0], [0, 0, 1])) < 1e-6);
  }
  // Along the normal the wrap is 1 / π, behind the particle nothing.
  const lamp = { intensity: 1, range: 100 };
  assert.ok(Math.abs(lampOnParticle({ ...lamp, position: [0, 0, 1] }, [0, 0, 0], [0, 0, 1]) - 1 / Math.PI) < 1e-6);
  assert.equal(lampOnParticle({ ...lamp, position: [0, 0, -1] }, [0, 0, 0], [0, 0, 1]), 0);
});

interface Made { modules: string[]; pipelines: string[]; groups: Map<string, string[]>; writes: { label: string; data: number[] }[] }

async function rig(particles: ParticleKindDesc[], options: SceneOptions = {}, made_: SceneContent = content, tier: 'low' | 'high' = 'low') {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier, fixedDt: 1 / 60 });
  const device = fake.device()!;
  const made: Made = { modules: [], pipelines: [], groups: new Map(), writes: [] };
  const module = device.createShaderModule.bind(device), pipeline = device.createRenderPipelineAsync.bind(device);
  const writeBuffer = device.queue.writeBuffer.bind(device.queue), encoder = device.createCommandEncoder.bind(device);
  device.createShaderModule = d => { made.modules.push(d.code); return module(d); };
  device.createRenderPipelineAsync = d => { made.pipelines.push(d.label!); return pipeline(d); };
  device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
    if (buffer.label.endsWith('.masks')) made.writes.push({ label: buffer.label, data: [...new Uint32Array(data as ArrayBuffer, dataOffset, size! / 4)] });
    writeBuffer(buffer, offset, data, dataOffset, size);
  };
  // The group 0 each particle pipeline draws with.
  device.createCommandEncoder = d => {
    const enc = encoder(d), begin = enc.beginRenderPass.bind(enc);
    enc.beginRenderPass = desc => {
      const pass = begin(desc), bind = pass.setBindGroup.bind(pass), set = pass.setPipeline.bind(pass), draw = pass.draw.bind(pass);
      let group0 = '', name = '';
      pass.setBindGroup = ((i: number, g: GPUBindGroup, ...rest: []) => { if (i === 0) group0 = g.label; return bind(i, g, ...rest); }) as typeof pass.setBindGroup;
      pass.setPipeline = p => { name = p.label; return set(p); };
      pass.draw = (...args) => {
        if (name.startsWith('particles')) made.groups.set(name.split('.rg')[0], [group0]);
        return draw(...args);
      };
      return pass;
    };
    return enc;
  };
  const scene = await engine.createScene(made_, { particles, ...options });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  let now = 0;
  return { fake, engine, scene, made, frame: () => engine.frame(scene, camera, (now += 16)), close: () => { engine.destroy(); fake.restore(); } };
}

test('a lit kind gets the lamp module, a group 0 with the lamps and its emitters\' masks; the others are as before', async () => {
  const r = await rig([steam, spark]);
  try {
    const lit = r.made.modules.filter(m => m.includes('fn particleLamps('));
    assert.equal(lit.length, 1);
    assert.ok(lit[0].includes('@group(1) @binding(6) var<storage, read> emitterMasks') && !lit[0].includes('fn gridDiffuse('));
    assert.equal(r.made.modules.filter(m => m.includes('fn vs_particle') && !m.includes('fn particleLamps(')).length, 1, 'the plain module');
    assert.ok(r.made.pipelines.some(p => p.startsWith('particles.lamps.lit')), r.made.pipelines.join());

    const a = r.scene.addEmitter('steam', { lightMask: 5 }), b = r.scene.addEmitter('steam');
    const s = r.scene.addEmitter('spark', { lightMask: 7 });
    assert.deepEqual([a.lightMask, b.lightMask, s.lightMask], [5, 0xffffffff, 7]);
    a.burst(1); b.burst(1); s.burst(1);
    r.frame();
    assert.deepEqual(r.made.writes, [{ label: 'particles.steam.masks', data: [5, 0xffffffff] }]);
    const groups = [...r.made.groups].map(([name, g]) => [name.startsWith('particles.lamps'), g[0]]).sort();
    assert.deepEqual(groups, [[false, 'frame'], [true, 'particles.lamps']]);

    r.made.writes.length = 0;
    r.frame();
    assert.equal(r.made.writes.length, 0, 'masks are written when one changed');
    b.lightMask = 2;
    r.frame();
    assert.deepEqual(r.made.writes, [{ label: 'particles.steam.masks', data: [5, 2] }]);

    // A removed emitter's writes are inert; the slot's next one brings its own mask.
    a.remove({ now: true });
    a.lightMask = 9;
    r.made.writes.length = 0;
    r.scene.addEmitter('steam', { lightMask: 3 });
    r.frame();
    assert.deepEqual(r.made.writes, [{ label: 'particles.steam.masks', data: [3, 2] }]);
    for (const bad of [-1, 1.5, 0x100000000, NaN]) {
      assert.throws(() => { b.lightMask = bad; }, /emitter\.lightMask/);
      assert.throws(() => r.scene.addEmitter('steam', { lightMask: bad }), /emitter\.lightMask/);
    }
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally { r.close(); }
});

test('a scene without a lit kind makes nothing of the lamps', async () => {
  const r = await rig([spark]);
  try {
    r.scene.addEmitter('spark').burst(1);
    r.frame();
    assert.ok(!r.made.modules.some(m => m.includes('particleLamps')));
    assert.ok(!r.made.pipelines.some(p => p.includes('lamps')));
    assert.equal(r.made.writes.length, 0);
  } finally { r.close(); }
});

test('the irradiance grid joins the lit module, one grid or a set; the scene releases everything', async () => {
  const bounds = { min: [-1, -1, -1], max: [1, 1, 1] } as const, size = [2, 2, 2] as const;
  const grid = { bounds, size, irradiance: new Float32Array(8 * 18) };
  for (const [irradianceGrid, name] of [[grid, '.lamps.grid.'], [{ grids: [{ id: 'a', fade: 0.5, ...grid }] }, '.lamps.grids.']] as const) {
    const r = await rig([steam], { irradianceGrid });
    try {
      const lit = r.made.modules.filter(m => m.includes('fn particleLamps('));
      assert.ok(lit.length === 1 && lit[0].includes('fn gridDiffuse(') && lit[0].includes('out.grid = gridDiffuse(q, v, vec3f(0.0));'));
      assert.ok(r.made.pipelines.some(p => p.startsWith(`particles${name}`)), r.made.pipelines.join());
      r.scene.destroy();
    } finally { r.close(); }
  }
  assert.ok(!particlesLitWgsl().includes('gridDiffuse'));
});

test('probe boxes join the lit vertex stage of both backends, in the grid\'s buffer', async () => {
  const boxes = () => probeBoxes({ maxBoxes: 2, maxProbes: 16,
    boxes: [{ id: 'a', position: [0, 0, 0], size: [2, 2, 2], probes: [2, 2, 2], fade: 0.5, irradiance: new Float32Array(8 * 18) }] });
  const r = await rig([steam], { irradianceGrid: boxes() });
  try {
    const [lit] = r.made.modules.filter(m => m.includes('fn particleLamps('));
    // The walk and the grid it calls stand before the vertex stage, which reads them once a particle.
    for (const name of ['fn gridDiffuse(', 'fn gridCellDiffuse(']) assert.ok(lit.indexOf(name) >= 0 && lit.indexOf(name) < lit.indexOf('@vertex'), name);
    assert.ok(lit.includes('out.grid = gridDiffuse(q, v, vec3f(0.0));'));
    assert.ok(r.made.pipelines.some(p => p.startsWith('particles.lamps.boxes.')), r.made.pipelines.join());
  } finally { r.close(); }

  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  await engine.createScene(content, { particles: [steam], irradianceGrid: boxes() });
  const [vertex] = fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('void particleLamps(vec3 q)'));
  assert.ok(vertex.includes('v_grid = gridDiffuse(q_, v, vec3(0.0));'));
  for (const name of ['vec4 gridDiffuse(', 'vec4 gridCellDiffuse(']) assert.ok(vertex.indexOf(name) >= 0 && vertex.indexOf(name) < vertex.indexOf('void main'), name);
  engine.destroy();
});

test('webgl2: lit programs walk the lamps, and each lit draw sets its emitter\'s mask', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content, { particles: [steam, spark] });
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  assert.equal(sources.filter(t => t.includes('void particleLamps(vec3 q)')).length, 1, 'the lit vertex stage');
  assert.equal(sources.filter(t => t.includes('light += v_grid.rgb + max(v_fill')).length, 1, 'the lit fragment stage');
  scene.addEmitter('steam', { lightMask: 6 }).burst(1);
  scene.addEmitter('spark').burst(1);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  // Each draw's first instance is one uniform1ui; the lit one has a second, its mask.
  const set = fake.named('uniform1ui').map(c => c[2] as number);
  assert.equal(set.length, 3, set.join());
  assert.ok(set.includes(6), set.join());
  engine.destroy();
});

test('a casting sun joins the lit vertex stage, which reads its cascades at each corner', async () => {
  const room: SceneContent = {
    meshes: [buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices })],
    materials: [{ name: 'box' }], textures: [],
    // A closed box around the emitter.
    statics: [{ mesh: 0, position: [0, 0, 0], scale: [3, 3, 3] }] as unknown as SceneContent['statics'],
    lights: [{ kind: 'directional', direction: [0, -1, 0], intensity: 1, castShadows: true }],
  };
  for (const casts of [true, false]) {
    const lights = [{ ...room.lights![0], castShadows: casts }];
    const r = await rig([steam], {}, { ...room, lights }, 'high');
    try {
      r.scene.addEmitter('steam').burst(1);
      r.frame();
      const [lit] = r.made.modules.filter(m => m.includes('fn particleLamps('));
      assert.equal(lit === particlesLitWgsl('', casts), true, 'the module of this scene');
      assert.equal(lit.includes('out.sunLit = sunShadow(caster.info.z - 1u, world, -caster.dir.xyz);'), casts);
      assert.equal(lit.includes('sun.color = vec4f(sun.color.rgb * in.sunLit, sun.color.w);'), casts);
      assert.equal(r.made.pipelines.some(p => p.startsWith('particles.lamps.sun.')), casts, r.made.pipelines.join());
      assert.equal(r.engine.stats.lateCompiles, 0);
    } finally { r.close(); }
  }
  assert.ok(!particlesLitWgsl().includes('sunShadow'));

  for (const casts of [true, false]) {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
    await engine.createScene({ ...room, lights: [{ ...room.lights![0], castShadows: casts }] }, { particles: [steam] });
    const sources = fake.named('shaderSource').map(c => c[2] as string);
    assert.equal(sources.some(t => t.includes('v_sunLit = sunShadow(caster.info.z - 1u, world, -caster.dir.xyz);')), casts);
    assert.equal(sources.some(t => t.includes('sun.color.rgb *= v_sunLit;')), casts);
    engine.destroy();
  }
});
