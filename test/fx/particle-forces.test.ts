// Forces on particles (src/fx/particle-forces.ts, shaders/particles-forces.wgsl.ts): the shader's own function
// against the CPU twin, what set() takes and refuses, the box culling grows, and under the fake devices that only
// the kinds with forces get the module, the buffer or the uniform, and that a pushed emitter is drawn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { interpretWgsl, type Value } from './wgsl-eval.ts';
import { createEngine, lookAt, type ParticleKindDesc, type SceneContent } from '../../src/engine.ts';
import { createParticleForces } from '../../src/fx/particle-forces.ts';
import { PARTICLE_FORCE_WGSL, particlesForcesWgsl } from '../../shaders/particles-forces.wgsl.ts';
import { particleForceVertexGlsl } from '../../shaders/gl/particles-forces.glsl.ts';
import particlesWgsl from '../../shaders/particles.wgsl.ts';
import { pushOnParticle } from '../../examples/particle-lights-check/twin.ts';

const content: SceneContent = { meshes: [], materials: [{ name: 'none' }], textures: [], statics: [], lights: [] };
const dust: ParticleKindDesc = { name: 'dust', capacity: 4, maxEmitters: 2, life: 10, size: 1, forces: true };
const spark: ParticleKindDesc = { name: 'spark', capacity: 4, maxEmitters: 1, life: 10, size: 1 };

test('the shader\'s force is the CPU twin\'s, at the centre, on the axis, out of reach and at rest too', () => {
  const { applyForce } = interpretWgsl(PARTICLE_FORCE_WGSL, ['applyForce'], {});
  const forces = createParticleForces();
  const cases: [string, Parameters<typeof forces.set>[1], [number, number, number]][] = [
    ['push', { kind: 'push', position: [1, 0, 0], reach: 3, strength: 2 }, [2, 1, 0]],
    ['pull', { kind: 'push', position: [0, 0, 0], reach: 3, strength: -1 }, [1, 1, 1]],
    ['push at the centre', { kind: 'push', position: [1, 2, 3], reach: 2, strength: 1.5 }, [1, 2, 3]],
    ['reach 0', { kind: 'push', position: [0, 0, 0], reach: 0, strength: 5 }, [0, 0, 0]],
    ['strength 0', { kind: 'push', position: [0, 0, 0], reach: 4, strength: 0 }, [1, 0, 0]],
    ['swirl, a long axis', { kind: 'swirl', position: [0, 0, 0], reach: 4, strength: 2, axis: [0, 0, 9] }, [1, 0.5, 0.25]],
    ['swirl, on its axis', { kind: 'swirl', position: [0, 0, 0], reach: 4, strength: 3 }, [0, 1, 0]],
    ['swirl, at its centre', { kind: 'swirl', position: [0, 0, 0], reach: 4, strength: 3 }, [0, 0, 0]],
    ['out of reach', { kind: 'push', position: [0, 0, 0], reach: 1, strength: 3 }, [1, 0, 0]],
  ];
  const vec4 = (at: number): Value => ({ x: forces.data[at], y: forces.data[at + 1], z: forces.data[at + 2], w: forces.data[at + 3] });
  for (const [name, force, p] of cases) {
    forces.set(0, force);
    const got = applyForce({ x: p[0], y: p[1], z: p[2] }, vec4(0), vec4(4), 1.7) as { x: number; y: number; z: number };
    const want = pushOnParticle(p, forces.data, 1.7);
    for (const [k, v] of [got.x, got.y, got.z].entries()) assert.ok(Number.isFinite(v) && Math.abs(v - want[k]) < 1e-5, `${name}: ${got.x}, ${got.y}, ${got.z} against ${want}`);
  }
  // Worked by hand: a quarter turn round z takes +x to +y, and a push moves by strength × (1 − (d/reach)²)².
  forces.set(0, { kind: 'swirl', position: [0, 0, 0], reach: 2, strength: Math.PI / 2 / (0.75 ** 2), axis: [0, 0, 5] });
  const turned = pushOnParticle([1, 0, 0], forces.data, 1);
  assert.ok(Math.abs(turned[0]) < 1e-6 && Math.abs(turned[1] - 1) < 1e-6, String(turned));
  forces.set(0, { kind: 'push', position: [0, 0, 0], reach: 2, strength: 1 });
  assert.ok(Math.abs(pushOnParticle([1, 0, 0], forces.data, 3)[0] - (1 + 0.5625)) < 1e-6);
});

/** The GLSL applyForce in WGSL's words, so that the interpreter runs its own expressions. */
function glslForce(): string {
  const text = particleForceVertexGlsl('\nvoid dead() {}\n  if (!m.alive) { dead(); return; }\n');
  const body = /vec3 applyForce\([^)]*\) \{\n([\s\S]*?)\n\}/.exec(text)![1];
  return `fn applyForce(p: vec3f, a: vec4f, b: vec4f, age: f32) -> vec3f {
${body.replace(/^(\s*)(?:float|vec3) (\w+) =/gm, '$1var $2 =').replace(/\bvec3\(/g, 'vec3f(')}
}`;
}

test('a pull brings a particle to the centre and never through it, on both backends', () => {
  const twins = [PARTICLE_FORCE_WGSL, glslForce()].map(text => interpretWgsl(text, ['applyForce'], {}).applyForce);
  const forces = createParticleForces();
  const vec4 = (at: number): Value => ({ x: forces.data[at], y: forces.data[at + 1], z: forces.data[at + 2], w: forces.data[at + 3] });
  forces.set(0, { kind: 'push', position: [2, 0, 0], reach: 4, strength: -5 });
  // At 1 m the force would move 5 × (15/16)² = 4.4 m, at the centre 5 m, at 3.9 m about 0.012 m.
  const cases: [[number, number, number], number[]][] = [
    [[3, 0, 0], [2, 0, 0]], [[2, 0, 0], [2, 0, 0]], [[2, -1, 0], [2, 0, 0]],
    [[5.9, 0, 0], [5.9 - 5 * (1 - 3.9 ** 2 / 16) ** 2, 0, 0]],
  ];
  for (const [p, want] of cases) {
    const others = [applyWith(twins[0], p), applyWith(twins[1], p), pushOnParticle(p, forces.data, 1)];
    for (const got of others) got.forEach((v, k) => assert.ok(Math.abs(v - want[k]) < 1e-5, `${p} gives ${got}, not ${want}`));
  }
  function applyWith(apply: (typeof twins)[number], p: [number, number, number]): number[] {
    const got = apply({ x: p[0], y: p[1], z: p[2] }, vec4(0), vec4(4), 1) as { x: number; y: number; z: number };
    return [got.x, got.y, got.z];
  }
});

test('set refuses what it cannot use, and clears with null', () => {
  const forces = createParticleForces();
  const good = { kind: 'push', position: [0, 0, 0], reach: 1, strength: 1 } as const;
  for (const index of [-1, 4, 0.5, NaN]) assert.throws(() => forces.set(index, good), /index/);
  for (const [bad, what] of [
    [{ ...good, kind: 'wind' }, /kind/], [{ ...good, position: [0, 0] }, /position/], [{ ...good, position: [0, NaN, 0] }, /position/],
    [{ ...good, reach: -1 }, /reach/], [{ ...good, reach: Infinity }, /reach/], [{ ...good, strength: NaN }, /strength/],
    [{ ...good, kind: 'swirl', axis: [0, 0, 0] }, /axis/], [{ ...good, kind: 'swirl', axis: [1, NaN, 0] }, /axis/],
  ] as const) assert.throws(() => forces.set(0, bad as never), what);
  assert.equal(forces.dirty, false, 'a refused force changes nothing');
  forces.set(3, good);
  assert.equal(forces.dirty, true);
  forces.set(3, null);
  assert.ok(forces.data.every(v => v === 0));
});

test('the box culling takes grows by what the forces in reach can do, in their order', () => {
  const forces = createParticleForces();
  const box = () => Float64Array.of(10, -1, -1, 12, 1, 1);
  forces.set(0, { kind: 'push', position: [0, 0, 0], reach: 5, strength: 8 });
  let b = box();
  forces.grow(b, 0.5);
  assert.deepEqual([...b], [...box()], 'out of reach');
  forces.set(0, { kind: 'push', position: [13, 0, 0], reach: 3, strength: -8 });
  b = box();
  forces.grow(b, 0.5);
  assert.deepEqual([...b], [2, -9, -9, 20, 9, 9]);
  // The second force reaches the box only as the first has grown it.
  forces.set(1, { kind: 'swirl', position: [0, 0, 0], reach: 3, strength: 1 });
  b = box();
  forces.grow(b, 0.5);
  assert.deepEqual([...b], [-3.5, -9, -9, 20, 9, 9]);
});

test('webgpu: only a kind with forces gets their module and buffer, uploaded when they are set', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'low', fixedDt: 1 / 60 });
  try {
    const device = fake.device()!;
    const modules: string[] = [], pipelines: string[] = [];
    let uploads = 0;
    const module = device.createShaderModule.bind(device), pipeline = device.createRenderPipelineAsync.bind(device);
    const writeBuffer = device.queue.writeBuffer.bind(device.queue);
    device.createShaderModule = d => { modules.push(d.code); return module(d); };
    device.createRenderPipelineAsync = d => { pipelines.push(d.label!); return pipeline(d); };
    device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
      if (buffer.label === 'particles.forces') uploads++;
      writeBuffer(buffer, offset, data, dataOffset, size);
    };
    const scene = await engine.createScene(content, { particles: [dust, spark] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 6, 0, 0, 0);
    assert.ok(modules.includes(particlesWgsl), 'the kind without forces keeps its text');
    assert.ok(modules.includes(particlesForcesWgsl(particlesWgsl)));
    assert.ok(pipelines.some(p => p.startsWith('particles.forces.')), pipelines.join());
    const forces = scene.particles!.forces!;
    const frame = (): void => { engine.frame(scene, camera, 16); };
    scene.addEmitter('dust', { position: [20, 0, 0] }).burst(1);
    scene.addEmitter('spark', { position: [20, 0, 0] }).burst(1);
    frame();
    assert.equal(uploads, 0);
    assert.equal(engine.stats.particles.draws, 0, 'both stand outside the frustum');
    forces.set(0, { kind: 'push', position: [21, 0, 0], reach: 3, strength: 25 });
    frame();
    frame();
    assert.equal(uploads, 1);
    assert.equal(engine.stats.particles.draws, 1, 'the pushed one is drawn');
    assert.equal(engine.stats.lateCompiles, 0);
  } finally { engine.destroy(); fake.restore(); }
});

test('webgpu: a scene without a kind with forces has none, and makes nothing of them', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'low' });
  try {
    const scene = await engine.createScene(content, { particles: [spark] });
    assert.equal(scene.particles!.forces, null);
  } finally { engine.destroy(); fake.restore(); }
});

test('webgl2: the forces are a uniform of the programs that have them, and culling takes them', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  const scene = await engine.createScene(content, { particles: [dust, spark] });
  const sources = fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('Motion particleMotion('));
  assert.deepEqual(sources.map(t => t.includes('m.pos = forced(m.pos, age);')).sort(), [false, true]);
  scene.addEmitter('dust', { position: [20, 0, 0] }).burst(1);
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.particles.draws, 0);
  scene.particles!.forces!.set(0, { kind: 'push', position: [21, 0, 0], reach: 3, strength: 25 });
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);
  assert.equal(engine.stats.particles.draws, 1);
  assert.equal(fake.named('uniform4fv').length >= 1, true);
  engine.destroy();
});
