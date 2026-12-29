// Particles on WebGL 2 (src/fx/particles-gl.ts, shaders/gl/particles.glsl.ts): the motion text is the portable hook
// translator's GLSL of the WGSL one (so the closed form tested against the CPU mirror in test/fx/motion.test.ts is the
// one WebGL 2 runs), and under the fake context a scene's particles compile their programs with the scene, write the
// records of new particles into an RGBA32UI table bit for bit, and draw one instanced strip a visible emitter after the
// blended items, premultiplied, depth tested and not written. On a GPU (Apple M5, Chrome) the particles scene matches
// WebGPU's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { ParticleKindDesc } from '../../src/fx/particles.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { checkHook } from '../../src/gpu/hooks/wgsl-subset.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { PARTICLE_RECORD_FLOATS, ParticleKindStruct } from '../../src/render/particle-layout.ts';
import { PARTICLE_MOTION_WGSL } from '../../shaders/particles.wgsl.ts';
import { PARTICLE_MOTION_GLSL, particleFragmentGlsl, particleVertexGlsl, type ParticleGlslOptions } from '../../shaders/gl/particles.glsl.ts';
import { createFakeGl, FakeCanvas, type Call } from '../gpu/fake-gl.ts';

test('webgl2 particle motion: the GLSL text is the hook translator\'s of PARTICLE_MOTION_WGSL', () => {
  const environment = `${ParticleKindStruct.wgsl}
@group(1) @binding(1) var<uniform> kind: ParticleKind;
const DRAG: bool = true;
const TURBULENCE: bool = true;
const GROUND: u32 = 2u;
`;
  const translated = hookGlsl(checkHook({ name: 'particle motion', source: PARTICLE_MOTION_WGSL, environment }));
  // On a mismatch, paste `translated` into shaders/gl/particles.glsl.ts PARTICLE_MOTION_GLSL.
  assert.equal(PARTICLE_MOTION_GLSL.trim(), translated.trim());
});

test('webgl2 particle text: constants per program, the 8-bit rule, soft fading', () => {
  const o: ParticleGlslOptions = {
    sorted: true, velocity: false, sheet: true, ground: 2, drag: true, turbulence: false, lit: true, textured: true,
    fog: true, displayColor: false, soft: true, rangeCompressed: true,
  };
  const vertex = particleVertexGlsl(o), fragment = particleFragmentGlsl(o);
  assert.ok(vertex.includes('const bool DRAG = true;') && vertex.includes('const bool TURBULENCE = false;') && vertex.includes('const uint GROUND = 2u;'));
  assert.ok(vertex.includes('uint h0 = pcg(bBits.w);'), 'the seed bits read as a u32');
  assert.ok(fragment.includes('c.rgb *= c.a / (c.a + peak);') && fragment.includes('c.rgb /= 1.0 + peak;'));
  assert.ok(fragment.indexOf('c *= clamp(gap / kind.life.w') < fragment.indexOf('float f = fogFactor();'));
  assert.ok(!particleFragmentGlsl({ ...o, rangeCompressed: false }).includes('#define RANGE_COMPRESSED'));
});

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = {
  meshes: [panel],
  materials: [{ name: 'wall' }, { name: 'veil', alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 }],
  statics: [{ mesh: 0, position: [0, 0, -2], materials: [0] }, { mesh: 0, position: [0, 0, 1], materials: [1] }],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1 }],
};
const fire: ParticleKindDesc = { name: 'fire', capacity: 8, maxEmitters: 2, rate: 60, life: 1, size: 0.2 };
const smoke: ParticleKindDesc = { name: 'smoke', capacity: 16, maxEmitters: 1, rate: 30, life: 2, size: 0.5, blend: 'premultiplied', sort: true, lit: true };

test('webgl2 particles: programs with the scene, records bit for bit, one strip an emitter after the blended items', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content, { particles: [fire, smoke] });
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  assert.equal(sources.filter(t => t.includes('uint h0 = pcg(bBits.w);')).length, 2, 'a vertex stage a kind');
  scene.addEmitter('fire', { position: [0, 0, 0] });
  scene.addEmitter('smoke', { position: [0.5, 0, 0] });
  fake.calls.length = 0;
  for (let f = 1; f <= 9; f++) engine.frame(scene, camera, f * 16);
  assert.ok(engine.stats.particles.live > 0, 'spawned');
  // The records: RGBA32UI texels (two a particle), the CPU side's records with their bits intact.
  const uploads = fake.named('texSubImage2D').filter(c => c[7] === fake.gl.RGBA_INTEGER);
  assert.ok(uploads.length >= 2, `${uploads.length} record uploads`);
  const st = (scene.internal.effects as unknown as { debug: { recordBits: Uint32Array[] } }).debug;
  for (const bits of st.recordBits) {
    assert.ok(uploads.some(c => c[9] instanceof Uint32Array && (c[9] as Uint32Array).buffer === bits.buffer), 'each kind\'s CPU records, as words');
  }
  assert.equal(PARTICLE_RECORD_FLOATS, 8);
  fake.calls.length = 0;
  engine.frame(scene, camera, 160);

  // The main pass: wall, veil, then the two emitters' strips, blended, without depth writes.
  const calls = fake.calls, gl = fake.gl;
  const ops: string[] = [];
  let depthWrites = true, blend = false;
  for (const c of calls as Call[]) {
    if (c[0] === 'depthMask') depthWrites = c[1] as boolean;
    if (c[0] === 'enable' && c[1] === gl.BLEND) blend = true;
    if (c[0] === 'disable' && c[1] === gl.BLEND) blend = false;
    if (c[0] === 'drawElementsInstanced') ops.push('surface');
    if (c[0] === 'drawArraysInstanced' && c[1] === gl.TRIANGLE_STRIP) {
      assert.deepEqual([c[2], c[3], blend, depthWrites], [0, 4, true, false]);
      ops.push('emitter');
    }
  }
  assert.deepEqual(ops.slice(-2), ['emitter', 'emitter']);
  assert.equal(engine.stats.drawCalls, ops.length);
  assert.equal(engine.stats.particles.draws, 2);

  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].filter(o => o.kind !== 'context'), []);
});

test('webgl2 soft particles: a soft kind links its twin where the tier keeps scene depth; in view it splits the frame and fades against part A', async () => {
  const mist: ParticleKindDesc = { name: 'mist', capacity: 16, maxEmitters: 1, rate: 60, life: 1, size: 1, blend: 'premultiplied', soft: 0.5 };
  for (const tier of ['high', 'low'] as const) {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier, fixedDt: 1 / 60 });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const scene = await engine.createScene(content, { particles: [mist] });
    const fragments = fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('vec4 shadeParticle()'));
    assert.equal(fragments.filter(t => t.includes('#define SOFT')).length, tier === 'high' ? 1 : 0, `${tier}: the soft twin`);
    scene.addEmitter('mist', { position: [0, 0, 0] });
    for (let f = 1; f <= 9; f++) engine.frame(scene, camera, f * 16);
    fake.calls.length = 0;
    engine.frame(scene, camera, 160);
    assert.equal(engine.stats.opaqueDepth, tier === 'high' ? 1 : 0, `${tier}: part A's depth`);
    assert.equal(engine.stats.opaqueColor, tier === 'high' ? 1 : 0, `${tier}: split`);
    const depthBlits = fake.named('blitFramebuffer').filter(c => c[9] === fake.gl.DEPTH_BUFFER_BIT);
    assert.equal(depthBlits.length, tier === 'high' ? 1 : 0);
    assert.equal(engine.stats.particles.draws, 1);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  }
});

test('webgl2 particles under display-space fog: every kind writes display RGB, fogged or not', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  await engine.createScene(content, {
    fog: { color: [0.5, 0.5, 0.5], density: 0.05, space: 'srgb' },
    particles: [fire, { ...smoke, fog: false }],
  });
  const fragments = fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('vec4 shadeParticle()'));
  assert.equal(fragments.length, 2);
  assert.ok(fragments.every(t => t.includes('#define DISPLAY_COLOR')), 'the target holds display RGB');
  assert.equal(fragments.filter(t => t.includes('#define FOG')).length, 1, 'the kind that opts out is not fogged');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 soft particles with one sample: the depth alone is blitted, once, and nothing where none is in view', async () => {
  const mist: ParticleKindDesc = { name: 'mist', capacity: 16, maxEmitters: 1, rate: 60, life: 1, size: 1, blend: 'premultiplied', soft: 0.5 };
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', msaa: 1, fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content, { particles: [mist] });
  assert.equal(fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('vec4 shadeParticle()') && t.includes('#define SOFT')).length, 1);
  scene.addEmitter('mist', { position: [0, 0, 0] });
  for (let f = 1; f <= 9; f++) engine.frame(scene, camera, f * 16);
  fake.calls.length = 0;
  engine.frame(scene, camera, 160);
  assert.equal(engine.stats.opaqueDepth, 1);
  assert.deepEqual(fake.named('blitFramebuffer').map(c => c[9]), [fake.gl.DEPTH_BUFFER_BIT], 'no colour copy');
  lookAt(camera, 0, 0, 5, 0, 0, 100);
  fake.calls.length = 0;
  engine.frame(scene, camera, 176);
  assert.equal(engine.stats.opaqueDepth, 0);
  assert.equal(fake.named('blitFramebuffer').length, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
