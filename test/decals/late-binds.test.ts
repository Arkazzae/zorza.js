// What binds a texture unit in the middle of a WebGL 2 frame (waters, a background, particles, hooks, the first-person
// layer) against the units that decals and reflection probes hold (src/render/gl/free-units.ts): at every draw of a
// program that reads theirs, their own texture and sampler are bound there, and nothing else the program samples shares
// the unit. One scene with all of it: a new binder that the keeper does not answer to fails here once it is added to it.
// No material with a bump or occlusion map: theirs take every unit up to 30, which would leave the holders out of reach.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createBackground } from '../../src/render/background.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { createWaters } from '../../src/water/index.ts';
import { createEngine, lookAt, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { preprocess } from '../render/glsl-text.ts';

const HELD: Readonly<Record<string, 'TEXTURE_2D' | 'TEXTURE_2D_ARRAY'>> = { decalData: 'TEXTURE_2D', decalMaps: 'TEXTURE_2D_ARRAY', roomData: 'TEXTURE_2D', roomProbes: 'TEXTURE_2D_ARRAY' };
const quad = (name: string, material: number) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });
const image = (name: string, usage: 'color' | 'normal' | 'orm') => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(128) } });
const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
/** A blended hook of `n` textures that reads the scene depth, whose unit comes after them. */
const soft = (n: number): HookDesc => ({
  name: 'soft', textures: Array.from({ length: n }, (_, i) => `p${i}`),
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; let p = sceneProject(s.world);
    o.base = ${['s.base', ...Array.from({ length: n }, (_, i) => `textureSample(p${i}, hookSampler, s.uv).rgb`)].join(' + ')};
    o.alpha = clamp(length(sceneWorldAt(p.xy / p.w, sceneDepthAt(p.xy / p.w)) - s.world), 0.0, 1.0); return o; }`,
});

interface Program { fragment?: string; units: Map<string, number>; names?: string[] }

/** A fake context that records, at each draw, what the held samplers of the program would read. */
function watched() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const g = fake.gl as unknown as Record<string, any>;
  const bound = new Map<string, unknown>(), samplers = new Map<number, unknown>(), own = new Map<string, readonly [unknown, unknown]>();
  const found = new Set<string>(), read = new Set<string>();
  let unit = 0, current: Program | null = null, layer = false;
  const wrap = (name: string, after: (result: any, ...args: any[]) => void): void => {
    const real = g[name];
    g[name] = (...args: any[]) => { const result = real(...args); after(result, ...args); return result; };
  };
  wrap('createProgram', (p: Program) => { p.units = new Map(); });
  wrap('shaderSource', (_r, shader, text) => { shader.text = text; });
  wrap('attachShader', (_r, p: Program, shader) => { if (!shader.text.includes('gl_Position')) p.fragment = shader.text; });
  wrap('useProgram', (_r, p: Program) => { current = p; });
  wrap('activeTexture', (_r, value: number) => { unit = value - g.TEXTURE0; });
  wrap('bindTexture', (_r, target: number, texture: unknown) => { bound.set(`${unit}:${target}`, texture); });
  wrap('bindSampler', (_r, at: number, sampler: unknown) => { samplers.set(at, sampler); });
  wrap('depthRange', (_r, near: number) => { layer = near > 0; });
  wrap('uniform1i', (_r, location: { uniform: string } | null, value: number) => { if (location !== null) current!.units.set(location.uniform, value); });
  const draw = (): void => {
    const p = current!;
    p.names ??= preprocess(p.fragment ?? '').flatMap((line) => /^\s*uniform (?:highp |mediump |lowp )?u?sampler\w+ (\w+);/.exec(line)?.[1] ?? []);
    for (const name of p.names) {
      const target = HELD[name];
      if (target === undefined) continue;
      const at = p.units.get(name)!, now = [bound.get(`${at}:${g[target]}`), samplers.get(at) ?? null] as const;
      read.add(name);
      for (const other of p.names) if (other !== name && (p.units.get(other) ?? 0) === at) found.add(`${name} and ${other} share unit ${at}`);
      // The layer draws with a data texture of no decals.
      if (layer && name === 'decalData') continue;
      const first = own.get(name);
      if (first === undefined) own.set(name, now);
      else if (first[0] !== now[0] || first[1] !== now[1]) found.add(`${name} on unit ${at} reads ${first[0] !== now[0] ? 'another texture' : 'through another sampler'}`);
    }
  };
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) wrap(name, draw);
  return { fake, found, read };
}

for (const textures of [0, 6]) for (const order of ['first', 'last'] as const) {
  test(`webgl2: decals and probes keep their textures beside waters, a background, a volume, particles, a layer and a depth hook of ${textures} textures, made ${order}`, async () => {
    const gl = watched();
    const engine = await createEngine(new FakeCanvas(gl.fake.gl, 256, 128).canvas, { backend: 'webgl2', tier: 'high' });
    try {
      const materials: MaterialDesc[] = [
        { name: 'wall', colorTexture: 0 }, { name: 'pane', glass: { transmission: 1, thickness: 0.2 } }, { name: 'veil', alphaMode: 'blend', alpha: 0.5 },
        { name: 'soft', alphaMode: 'blend', hook: 'soft', hookTextures: Object.fromEntries(Array.from({ length: textures }, (_, i) => [`p${i}`, 0])) },
      ];
      const content: SceneContent = {
        meshes: materials.map((_, m) => quad(`q${m}`, m)), textures: [image('color', 'color'), image('normal', 'normal'), image('height', 'orm')], materials,
        lights: [{ kind: 'directional', direction: [0, -1, -1] }], statics: materials.map((_, m) => ({ mesh: m, position: [m * 0.5 - 1, 0, -m] })),
      };
      const scene = await engine.createScene(content, {
        keepMergedSources: true, hooks: [soft(textures)],
        reserveVolumes: true, volumes: [{ size: { width: 2, height: 2, depth: 2 }, position: [0, 0, -2], halfSize: [3, 3, 3], medium: { scattering: [0.1, 0.1, 0.1], extinction: 0.5 }, density: new Uint8Array(8).fill(200) }],
        particles: [{ name: 'smoke', capacity: 16, maxEmitters: 1, rate: 60, life: 2, size: 0.5, blend: 'premultiplied', sort: true, lit: true, texture: 0 }],
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 2, 6, 0, 0, 0);
      scene.addEmitter('smoke', { position: [0, 0, 0] });
      let now = 0;
      const frame = async (): Promise<void> => { engine.frame(scene, camera, now += 16); await tick(); };
      const passes = async (): Promise<void> => {
        await createWaters(scene, [{ bounds: [-5, -5, 5, 5], height: -0.5, reach: 6 }]);
        await createBackground(scene, { image: { width: 4, height: 2, data: new Uint8Array(32).fill(9) } });
        await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 });
        for (const mesh of ['q0', 'q1', 'q2']) scene.add(mesh, { visibility: 2, position: [0, 0, 4] });
      };
      const holders = async (): Promise<void> => {
        const probes = await createReflectionProbes(scene, { max: 2, size: 64 });
        const light = await engine.createEnvironment({ width: 8, height: 4, data: new Float32Array(96).fill(0.5) });
        probes.add({ position: [0, 0, 0], size: [8, 4, 8], fade: 0.5, environment: light });
        light.destroy();
        const decals = await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
        decals.add({ material: 'soot', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
      };
      await frame();
      for (const step of order === 'first' ? [holders, passes] : [passes, holders]) await step();
      for (let f = 0; f < 5; f++) await frame();
      // A frame walks no table of variant numbers: the hook's are past 61 440, and every empty place costs.
      const each = Array.prototype.forEach, long: number[] = [];
      Array.prototype.forEach = function (this: unknown[], ...args: Parameters<typeof each>): void {
        if (this.length > 4096) long.push(this.length);
        each.apply(this, args);
      };
      try { engine.frame(scene, camera, now += 16); } finally { Array.prototype.forEach = each; }
      assert.deepEqual(long, []);
      assert.deepEqual([...gl.read].sort(), Object.keys(HELD).sort());
      assert.deepEqual([...gl.found], []);
    } finally { engine.destroy(); }
  });
}
