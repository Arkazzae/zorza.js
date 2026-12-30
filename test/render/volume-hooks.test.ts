// zorzajs/volume-hooks without a browser: what a hook refuses, how its text joins every variant of both march shaders,
// the box's block, and a scene of both backends on the fakes: a pipeline for each hook and variant, made while loading,
// values of each box of its own, and nothing left after the scene. What the media look like is
// examples/volume-hook-check.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward-units.glsl.ts';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent, type VolumeDesc } from '../../src/engine.ts';
import { checkHook } from '../../src/gpu/hooks/wgsl-subset.ts';
import { packNamedFloats } from '../../src/render/named-floats.ts';
import { F_TIME } from '../../src/render/material-layout.ts';
import { RESERVED_WORDS } from '../../src/gpu/hooks/glsl-reserved.ts';
import { VOLUME_UNIFORM_FLOATS } from '../../src/render/volume-layout.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { texelTexture } from '../../src/texels/index.ts';
import { MARCH_NAMES, mediumEnvironment, mediumGlsl, mediumWgsl } from '../../src/volume-hooks/compose.ts';
import { writeMediumBlock } from '../../src/volume-hooks/definition.ts';
import { volumeHook, type VolumeHookDesc } from '../../src/volume-hooks/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const BODY = `fn medium(c: MediumIn) -> Medium {
  return Medium(c.params.thick * c.density, vec3f(0.5), c.params.glow);
}`;
const params = { thick: 'f32', glow: 'vec3f' } as const;
const good: VolumeHookDesc = { name: 'good', wgsl: BODY, params };
const pose = { position: [0, 0, 0], halfSize: [1, 1, 1] };

test('refuses what the march cannot run, naming the hook', () => {
  const refuses = (change: Partial<VolumeHookDesc>, message: RegExp): void => {
    assert.throws(() => volumeHook({ ...good, ...change }), message);
  };
  refuses({ name: '1x' }, /name 1x/);
  refuses({ wgsl: 'fn other() -> f32 { return 1.0; }' }, /volume hook good: declares no fn medium/);
  refuses({ wgsl: 'fn medium(p: vec3f) -> f32 { return p.x; }' }, /must be fn medium\(c: MediumIn\) -> Medium, not \(vec3<f32>\) -> f32/);
  refuses({ wgsl: `fn density() -> f32 { return 1.0; }\n${BODY}` }, /'density' is a name of the march shader/);
  const textured = { textures: { map: 0 } };
  refuses({ ...textured, wgsl: BODY.replace('vec3f(0.5)', 'textureSample(map, mapSampler, c.uvw.xy).rgb') }, /textureSample is not for a march/);
  refuses({ ...textured, wgsl: BODY.replace('vec3f(0.5)', 'vec3f(dpdx(c.uvw.x))') }, /dpdx is not for a march/);
  refuses({ textures: { map: 0, other: 1 }, wgsl: BODY.replace('vec3f(0.5)', 'textureSampleLevel(map, otherSampler, c.uvw.xy, 0.0).rgb') }, /sample map with mapSampler, not otherSampler/);
  refuses({ textures: { density: 0 } }, /texture name density/);
  refuses({ textures: { a: 0, b: 1, c: 2, d: 3, e: 4 } }, /at most 4 textures/);
  refuses({ textures: { map: -1 } }, /textures.map must be an index/);
  refuses({ textureTypes: { map: '3d' } }, /'map' of textureTypes or repeat/);
  refuses({ values: { heat: 1 } }, /'heat' is not one of its parameters \(thick, glow\)/);
  refuses({ values: { glow: 1 } }, /glow is a vec3f/);
  refuses({ stepLength: 0 }, /stepLength must be a positive number/);
  refuses({ maxSteps: 8 }, /maxSteps bounds the steps of a stepLength/);
  refuses({ stepLength: 0.1, maxSteps: 257 }, /maxSteps must be an integer from 1 to 256/);
  const hook = volumeHook(good);
  assert.throws(() => hook.volume({ ...pose, stepLength: -1 }), /stepLength/);
  assert.throws(() => hook.volume({ ...pose, maxSteps: 3 }), /maxSteps bounds/);
  assert.throws(() => hook.volume(pose).set({ thick: NaN }), /not a finite number/);
});

test('medium checks skip comments and still see calls across them', () => {
  const wgsl = `/* /* nested */ discard\n textureSample(map, s, uv) **/\n${BODY} // dpdx(x)`;
  assert.doesNotThrow(() => volumeHook({ ...good, wgsl }));
  assert.throws(() => volumeHook({ ...good, wgsl: wgsl.replace('vec3f(0.5)', 'vec3f(dpdx/**/(c.uvw.x))') }), /dpdx is not for a march/);
  assert.throws(() => volumeHook({ ...good, wgsl: BODY + ' /* open' }), /unterminated comment/);
});

test('equal shaders share an id, and a box is an ordinary volume with a full grid', () => {
  const first = volumeHook(good).volume(pose), again = volumeHook({ ...good, name: 'again' }).volume(pose);
  const other = volumeHook({ ...good, wgsl: BODY.replace('0.5', '0.25') }).volume(pose);
  assert.equal(first.hook!.id, again.hook!.id);
  assert.notEqual(first.hook!.id, other.hook!.id);
  assert.deepEqual(first.size, { width: 1, height: 1, depth: 1 });
  assert.deepEqual([...first.density!], [255]);
  assert.equal(first.medium.extinction, 0);
  const grid = volumeHook(good).volume({ ...pose, size: { width: 2, height: 3, depth: 1 }, anisotropy: 0.3 });
  assert.equal(grid.density!.length, 6);
  assert.equal(grid.medium.anisotropy, 0.3);
});

test('the block holds time, steps, the box\'s ambient light and the values', () => {
  const out = new Float32Array(24).fill(9), values = new Float32Array(16);
  values[0] = 2; values[15] = 5;
  const frame = new Float32Array(F_TIME + 4);
  frame[F_TIME] = 3;
  writeMediumBlock(out, { values, stepLength: 0.5, maxSteps: 32 }, frame, { ownAmbient: true, ambient: Float32Array.of(1, 2, 4) });
  assert.deepEqual([...out.subarray(0, 3)], [3, 0.5, 32]);
  assert.deepEqual([...out.subarray(4, 7)], [1, 2, 4]);
  assert.equal(out[8], 2);
  assert.equal(out[23], 5);
  writeMediumBlock(out, { values, stepLength: 0, maxSteps: 64 }, frame, { ownAmbient: false, ambient: Float32Array.of(1, 2, 4) });
  assert.deepEqual([...out.subarray(4, 7)], [0, 0, 0]);
});

const textures = [{ name: 'field', dimension: '3d' }, { name: 'cards', dimension: '2d-array' }, { name: 'ramp', dimension: '2d' }] as const;
const SAMPLING = `fn medium(c: MediumIn) -> Medium {
  let a = textureSampleLevel(field, fieldSampler, c.uvw, 0.0).r;
  let b = textureSampleLevel(cards, cardsSampler, c.uvw.xy, 0, 0.0).r;
  let d = textureSampleLevel(ramp, rampSampler, c.uvw.xy, 0.0).rgb;
  return Medium(a + b, d, d * c.params.thick);
}`;

test('the hook joins every variant of both march shaders', () => {
  const list = packNamedFloats('t', 'parameter', params, 16, RESERVED_WORDS);
  const module = checkHook({ name: 't', source: SAMPLING, environment: mediumEnvironment(list, textures) });
  for (let v = 0; v < 512; v++) {
    const flag = (bit: number): boolean => (v & bit) !== 0;
    const wgsl = mediumWgsl(volumeMarchWgsl(flag(1), flag(2), flag(4), flag(8), flag(16), flag(32), flag(64), flag(128), flag(256)), SAMPLING, list, textures);
    assert.ok(wgsl.includes('let here = mediumAt(boxPoint, worldPoint);') && wgsl.includes('if (false && all('), `WGSL ${v}`);
    if (v >= 256) continue;
    const glsl = mediumGlsl(volumeMarchGlsl(flag(1), flag(2), flag(4), flag(8), flag(16), flag(32), flag(64), flag(128)), module, list, textures);
    assert.ok(glsl.includes('Medium here = mediumAt(boxPoint, worldPoint);') && glsl.includes('uniform highp sampler2DArray cards;'), `GLSL ${v}`);
  }
});

test('the march names a hook may not take are those the shader declares', () => {
  const list = packNamedFloats('t', 'parameter', params, 16, RESERVED_WORDS);
  const declared = new Set<string>();
  for (let v = 0; v < 512; v++) {
    const flag = (bit: number): boolean => (v & bit) !== 0;
    const code = volumeMarchWgsl(flag(1), flag(2), flag(4), flag(8), flag(16), flag(32), flag(64), flag(128), flag(256));
    const wgsl = mediumWgsl(code, '', list, []);
    // Module-scope declarations start their line, or follow a stage attribute on it.
    for (const m of wgsl.matchAll(/^(?:@[\w()\d, ]+ )*(?:fn|struct|const|var(?:<[^>]*>)?|alias) +(\w+)/gm)) declared.add(m[1]);
  }
  for (const env of ['MediumIn', 'MediumParams', 'Medium']) declared.delete(env);
  assert.deepEqual([...declared].filter(n => !MARCH_NAMES.has(n)).sort(), []);
});

const sprite = buildMesh({ name: 'sprite', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const data = new Uint8Array(8 * 4);
function content(): SceneContent {
  return {
    meshes: [sprite], materials: [{ name: 'm' }],
    textures: [texelTexture({ dimension: '3d', width: 2, height: 2, depth: 2, data })],
  };
}
const plain: VolumeDesc = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { scattering: [0, 0, 0], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
};
const read = volumeHook({
  name: 'read', params, textures: { field: 0 }, textureTypes: { field: '3d' },
  wgsl: 'fn medium(c: MediumIn) -> Medium { let d = textureSampleLevel(field, fieldSampler, c.uvw, 0.0).r; return Medium(d, vec3f(1.0), c.params.glow); }',
});

async function webgpu(run: (engine: Engine, fake: ReturnType<typeof installFakeWebGpu>) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
  try {
    await run(engine, fake);
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
  } finally {
    engine.destroy();
    fake.restore();
  }
}

test('WebGPU: a pipeline for each hook, made while loading, and each box writes values of its own', async () => {
  await webgpu(async (engine, fake) => {
    const device = fake.device() as unknown as { createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => Promise<unknown>; queue: GPUQueue };
    const marches: string[] = [];
    const create = device.createRenderPipelineAsync.bind(device);
    device.createRenderPipelineAsync = (d) => {
      if (d.label?.startsWith('volume.') && d.label.includes('march')) marches.push(d.label);
      return create(d);
    };
    const written = new Map<GPUBuffer, number[]>();
    const write = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = ((buffer: GPUBuffer, offset: number, source: Float32Array) => {
      if (buffer.label === 'volume hook read') written.set(buffer, Array.from(source));
      write(buffer, offset, source);
    }) as GPUQueue['writeBuffer'];

    const one = read.volume({ ...pose, values: { thick: 1, glow: [1, 0, 0] } });
    const two = read.volume({ ...pose, stepLength: 0.25, values: { thick: 2 } });
    const empty = engine.stats.bufferBytes;
    const scene = await engine.createScene(content(), { volumes: [one, two, plain] });
    assert.equal(marches.length, 2, marches.join());
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    const blocks = () => [...written.values()].map(b => [b[1], b[8]]).sort((a, b) => a[1] - b[1]);
    assert.deepEqual(blocks(), [[0, 1], [0.25, 2]]);
    two.set({ thick: 7 });
    engine.frame(scene, camera, 32);
    assert.deepEqual(blocks(), [[0, 1], [0.25, 7]]);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.equal(engine.stats.bufferBytes, empty, 'the boxes\' blocks went with the scene');
  });
});

test('WebGPU: a texture that is missing or of another shape is refused at load, and addVolume takes a hooked box', async () => {
  await webgpu(async (engine) => {
    const missing = volumeHook({ ...good, textures: { map: 3 } }).volume(pose);
    await assert.rejects(engine.createScene(content(), { volumes: [missing] }), /textures.map is 3, and the scene has no such texture/);
    const flat = volumeHook({ ...good, textures: { map: 0 } }).volume(pose);
    await assert.rejects(engine.createScene(content(), { volumes: [flat] }), /textures.map is texture 0, which is not a 2d texture/);
    const scene = await engine.createScene(content(), { volumes: [plain] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    engine.frame(scene, camera, 0);
    await addVolume(scene, read.volume(pose));
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
  });
});

test('a medium set on a hooked box changes its anisotropy and is refused for anything else', async () => {
  await webgpu(async (engine) => {
    const scene = await engine.createScene(content(), { volumes: [read.volume(pose), plain] });
    const [hooked, box] = scene.volumes;
    const none = [0, 0, 0] as [number, number, number];
    hooked.medium = { scattering: none, extinction: 0, anisotropy: 0.5 };
    for (const medium of [{ scattering: none, extinction: 1 }, { scattering: [1, 0, 0] as [number, number, number], extinction: 0 },
      { scattering: none, extinction: 0, emission: [0, 0, 1] as [number, number, number] }]) {
      assert.throws(() => { hooked.medium = medium; }, /volume hook's/);
      box.medium = medium;
    }
    scene.destroy();
  });
});

test('WebGL 2: a hooked box draws with its textures on the hooks\' units, which it leaves without a sampler', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  // What the hook's first unit is given as its sampler, in order: true for a sampler, false for none.
  const unit: boolean[] = [];
  const context = gl.gl as unknown as Record<string, (...args: never[]) => unknown>;
  const bindSampler = context.bindSampler.bind(context);
  context.bindSampler = ((u: number, s: unknown) => { if (u === UNIT_HOOK_TEXTURES) unit.push(s !== null); return bindSampler(u as never, s as never); }) as never;
  // The generic uniform binding, which bindBufferBase moves too: an upload goes to the buffer it names.
  let bound: unknown = null;
  const written: [unknown, number][] = [], uniform = gl.gl.UNIFORM_BUFFER;
  const wrap = (name: string, seen: (args: unknown[]) => void): void => {
    const real = context[name].bind(context);
    context[name] = ((...args: never[]) => { seen(args); return real(...args); }) as never;
  };
  wrap('bindBuffer', ([target, buffer]) => { if (target === uniform) bound = buffer; });
  wrap('bindBufferBase', ([target, , buffer]) => { if (target === uniform) bound = buffer; });
  wrap('bufferSubData', ([target, , data]) => { if (target === uniform) written.push([bound, (data as Float32Array).length]); });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const before = gl.created.Sampler ?? 0;
    const scene = await engine.createScene(content(), { volumes: [read.volume(pose), plain] });
    assert.equal((gl.created.Sampler ?? 0) - before >= 1, true);
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    unit.length = 0;
    engine.frame(scene, camera, 0);
    written.length = 0;
    engine.frame(scene, camera, 16);
    // Both boxes' blocks of the volume pass go to one buffer, whatever the hook bound between them.
    const blocks = written.filter(([, floats]) => floats === VOLUME_UNIFORM_FLOATS).map(([buffer]) => buffer);
    assert.equal(blocks.length, 2);
    assert.ok(blocks[0] === blocks[1] && blocks[0] !== null);
    // The march's sampler, taken off again before anything else reads the unit.
    const first = unit.indexOf(true);
    assert.deepEqual(unit.slice(first, first + 2), [true, false], unit.join());
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(gl.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    await assert.rejects(engine.createScene(content(), { volumes: [volumeHook({ ...good, textures: { map: 0 } }).volume(pose)] }), /not a 2d texture/);
  } finally {
    engine.destroy();
  }
});

test('WebGL 2: a 2D texture of a hook never takes a unit of the tables that the blended surfaces read after it', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const context = gl.gl as unknown as Record<string, (...args: never[]) => unknown>;
  const wrap = (name: string, seen: (args: unknown[]) => void): void => {
    const real = context[name].bind(context);
    context[name] = ((...args: never[]) => { seen(args); return real(...args); }) as never;
  };
  // The 2D texture of each unit, and the tables' units (0 to 4) at every mesh draw and at each march.
  let active = 0;
  const units: unknown[] = [], draws: unknown[][] = [];
  let marches = 0, after = 0;
  wrap('activeTexture', ([unit]) => { active = (unit as number) - gl.gl.TEXTURE0; });
  wrap('bindTexture', ([target, texture]) => { if (target === gl.gl.TEXTURE_2D) units[active] = texture; });
  wrap('drawElementsInstanced', () => { draws.push(units.slice(0, 5)); if (marches > 0) after++; });
  wrap('drawArrays', () => { if (units[UNIT_HOOK_TEXTURES] !== undefined) marches++; });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const ramp = volumeHook({
      name: 'ramp', textures: { ramp: 0 },
      wgsl: 'fn medium(c: MediumIn) -> Medium { return Medium(textureSampleLevel(ramp, rampSampler, c.uvw.xy, 0.0).r, vec3f(0.5), vec3f(0.0)); }',
    });
    const scene = await engine.createScene({
      meshes: [sprite, { ...sprite, material: 1 }], materials: [{ name: 'solid' }, { name: 'pane', alphaMode: 'blend', alpha: 0.5 }],
      textures: [{ name: 'ramp', usage: 'color', image: { width: 2, height: 2, data: new Uint8Array(16).fill(255) } }],
      statics: [{ mesh: 0 }, { mesh: 1, position: [0, 0, 2] }],
    }, { volumes: [ramp.volume(pose)] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    engine.frame(scene, camera, 0);
    draws.length = 0; marches = 0; after = 0;
    engine.frame(scene, camera, 16);
    assert.ok(marches > 0 && after > 0, `${marches} marches, ${after} mesh draws after them`);
    for (const tables of draws) assert.ok(tables.every((t, k) => t === draws[0][k]), 'a mesh draw found another texture on a table\'s unit');
    assert.deepEqual(gl.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
  } finally {
    engine.destroy();
  }
});
