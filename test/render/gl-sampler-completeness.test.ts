// WebGL 2: no draw reads a texture through a sampler object that makes it incomplete (test/gpu/gl-completeness.ts). The
// forward pass leaves material samplers on units 23 to 30, which later passes bind their own textures to; the scene here
// fills them and then draws everything that does that: particles, lines, decals, an outline, volumes and a volume hook,
// an irradiance grid or probe boxes, and the post passes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { watchCompleteness } from '../gpu/gl-completeness.ts';

const quad = (name: string, material = 0) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const picture = (name: string, usage: 'color' | 'orm') => ({ name, usage, image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } });
const MAPS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];

// One mesh for each material that takes units past the stock ones.
const MATERIALS = [
  { name: 'floor', colorTexture: 0 },
  { name: 'sheen', sheen: { color: [1, 1, 1], roughness: 0.4 } },
  { name: 'bump', bump: { texture: 1, factor: 0.01 } },
  { name: 'occluded', occlusion: { texture: 1 } },
  { name: 'hooked', hook: 'many', hookTextures: Object.fromEntries(MAPS.map((n) => [n, 0])) },
  { name: 'glass', glass: { transmission: 0.8, thickness: 0.1, transmissionTexture: 1 } },
  { name: 'fading', alphaMode: 'blend', alpha: 0.5, volumeFade: true },
] as const;
const HOOK = {
  name: 'many', textures: MAPS,
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = ${MAPS.map((k) => `textureSample(${k}, hookSampler, s.uv).rgb`).join(' + ')}; return o; }`,
};

const content = (): SceneContent => ({
  meshes: MATERIALS.map((m, i) => quad(m.name, i)),
  materials: MATERIALS as unknown as SceneContent['materials'],
  textures: [picture('colour', 'color'), picture('orm', 'orm')],
  statics: MATERIALS.map((_, mesh) => ({ mesh, position: [mesh - 3, 0, mesh === 0 ? -1 : 0] })),
  lights: [
    { kind: 'directional', direction: [0.3, -1, -0.5], castShadows: true },
    { kind: 'point', position: [0, 1, 2], range: 6, castShadows: true },
  ],
} as SceneContent);

const kind = (extra: object) => ({ capacity: 16, life: [1, 2] as [number, number], size: 0.2, rate: 0, blend: 'premultiplied' as const, ...extra });
const PARTICLES = {
  plain: kind({}), lit: kind({ lit: true }), sorted: kind({ sort: true, texture: 0 }), soft: kind({ soft: 0.5 }), faded: kind({ volumeFade: true, lit: true }),
};

const box = { position: [0, 0, 0] as [number, number, number], halfSize: [3, 2, 2] as [number, number, number] };
const fog = { ...box, size: { width: 2, height: 2, depth: 2 }, medium: { scattering: [0.1, 0.1, 0.1] as [number, number, number], extinction: 0.5 }, density: new Uint8Array(8).fill(200) };
const smoke = volumeHook({ name: 'smoke', wgsl: 'fn medium(c: MediumIn) -> Medium { return Medium(0.5, vec3f(1.0), vec3f(0.0)); }' });

const grid = {
  size: [2, 2, 2] as [number, number, number], bounds: { min: [-8, -4, -4] as [number, number, number], max: [8, 4, 4] as [number, number, number] },
  irradiance: new Float32Array(8 * 18).fill(0.25), visibility: new Float32Array(8 * 12).fill(1), maxRayDistance: 16,
};

const GI: Record<string, () => Partial<SceneOptions>> = {
  'an irradiance grid': () => ({ irradianceGrid: grid }),
  'probe boxes': () => ({ irradianceGrid: probeBoxes({ maxBoxes: 2, maxProbes: 16, boxes: [{ id: 'a', position: [0, 0, 0], size: [8, 4, 4], probes: [2, 2, 2], fade: 0.5, irradiance: grid.irradiance }] }) }),
};

for (const [gi, options] of Object.entries(GI)) {
  test(`webgl2: no draw reads an incomplete texture, with ${gi}`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 16, maxCombinedTextureImageUnits: 32 });
    const watch = watchCompleteness(fake);
    const errors: unknown[] = [];
    const engine = await createEngine(new FakeCanvas(fake.gl, 256, 128).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (e) => errors.push(e) });
    try {
      engine.post.taa = true;
      engine.post.bloom = 0.5;
      engine.post.depthOfField = true;
      engine.post.autoExposure = true;
      const scene = await engine.createScene(content(), {
        ...options(), hooks: [HOOK], particles: PARTICLES, lines: true, volumes: [fog, smoke.volume({ ...box, maxSteps: 8, stepLength: 0.2 })], shadowCasters: 2, keepMergedSources: true,
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 6, 0, 0, 0);
      const decals = await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], textureSize: 4 });
      decals.add({ material: 'soot', position: [0, 0, -1], normal: [0, 0, 1], size: [1, 1, 1] });
      const outline = await createOutline(scene), set = outline.createSet();
      set.add(scene.add(1, { position: [0, 1.5, 0] }));
      scene.createLines({ kind: 'segments', positions: [-1, 0, 1, 1, 0, 1], color: [1, 1, 1, 0.5], size: 3 });
      for (const name of Object.keys(PARTICLES)) scene.addEmitter(name, { position: [0, 0, 1.5] }).burst(4);
      for (let i = 1; i <= 6; i++) { engine.frame(scene, camera, i * 16); await new Promise((r) => setImmediate(r)); }
      assert.deepEqual(errors, []);
      assert.deepEqual([...watch.problems], []);
      // The grid and the volumes' interval are bound apart: whoever asks for one reads it, after volumeFade draws too.
      assert.deepEqual([...watch.read.get('irradianceGrid')!], ['irradiance grid']);
      assert.ok([...watch.read.get('volumeInterval')!].every((label) => /volume/i.test(label)), [...watch.read.get('volumeInterval')!].join());
      // The check saw what it is for.
      for (const name of ['records', 'order', 'spriteTex', 'sceneDepth', 'aoTex', 'bumpTex', 'irradianceGrid', 'decalData', 'volumeInterval', 'bloomTex', 'historyTex']) assert.ok(watch.read.has(name), `${name} in ${[...watch.read.keys()].join()}`);
    } finally {
      engine.destroy();
      watch.stop();
    }
  });
}

// The volumes' interval and the irradiance grid once shared unit 31: each case here read the interval as the grid.
const CASES: Record<string, { materials?: readonly object[]; particles?: Record<string, ReturnType<typeof kind>>; volumes?: readonly object[] }> = {
  'lit particles with volumeFade': { particles: { smoke: kind({ lit: true, volumeFade: true }) } },
  'lit particles beside particles with volumeFade': { particles: { dust: kind({ volumeFade: true }), smoke: kind({ lit: true }) } },
  'a blended material with volumeFade': { materials: [{ name: 'fading', alphaMode: 'blend', alpha: 0.5, volumeFade: true }] },
  'a blended material drawn after one with volumeFade': { materials: [{ name: 'fading', alphaMode: 'blend', alpha: 0.5, volumeFade: true }, { name: 'pane', alphaMode: 'blend', alpha: 0.5 }] },
  'an unlit volumeFade material and lit particles': { materials: [{ name: 'fading', alphaMode: 'blend', alpha: 0.5, unlit: true, volumeFade: true }], particles: { smoke: kind({ lit: true }) } },
  'volume glass and lit particles': { materials: [{ name: 'glass', glass: { transmission: 0.8, thickness: 0.1 } }], particles: { smoke: kind({ lit: true }) }, volumes: [{ ...fog, glass: true }] },
};

for (const [name, c] of Object.entries(CASES)) {
  test(`webgl2: the grid stays bound for ${name}`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 16, maxCombinedTextureImageUnits: 32 });
    const watch = watchCompleteness(fake);
    const engine = await createEngine(new FakeCanvas(fake.gl, 256, 128).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
    try {
      const materials = [{ name: 'floor' }, ...(c.materials ?? [])] as unknown as SceneContent['materials'];
      const scene = await engine.createScene({
        meshes: materials!.map((m, i) => quad(m.name!, i)), materials,
        // Farther ones first in the list, so the blended materials draw back to front in its order.
        statics: materials!.map((_, mesh) => ({ mesh, position: [0, 0, mesh * 0.5] as [number, number, number] })),
        lights: [{ kind: 'directional', direction: [0.3, -1, -0.5] }],
      }, { irradianceGrid: grid, volumes: (c.volumes ?? [fog]) as never, ...(c.particles ? { particles: c.particles } : {}) });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 6, 0, 0, 0);
      for (const emitter of Object.keys(c.particles ?? {})) scene.addEmitter(emitter, { position: [0, 0, 1.5] }).burst(4);
      for (let i = 1; i <= 4; i++) { engine.frame(scene, camera, i * 16); await new Promise((r) => setImmediate(r)); }
      assert.deepEqual([...watch.problems], []);
      assert.ok(watch.read.has('volumeInterval'), 'the volumes are read');
      assert.deepEqual([...watch.read.get('irradianceGrid')!], ['irradiance grid']);
      assert.ok(![...watch.read.get('volumeInterval')!].includes('irradiance grid'));
    } finally {
      engine.destroy();
      watch.stop();
    }
  });
}

// The effects' units 24 to 26 once kept a table of an upload when the effect went off before a view list.
for (const [effect, on, off] of [
  ['bloom', { bloom: 0.1 }, { bloom: 0 }],
  ['auto exposure', { autoExposure: true }, { autoExposure: false }],
  ['depth of field', { depthOfField: true }, { depthOfField: false }],
] as const) {
  test(`webgl2: views after ${effect} went off draw with textures the output pass can take`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 16, maxCombinedTextureImageUnits: 32 });
    const watch = watchCompleteness(fake);
    const engine = await createEngine(new FakeCanvas(fake.gl, 256, 128).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
    try {
      Object.assign(engine.post, on);
      // A shadow caster: its order table is the last upload of a frame with shadows.
      const scene = await engine.createScene({
        meshes: [quad('floor')], materials: [{ name: 'floor' }], statics: [{ mesh: 0 }],
        lights: [{ kind: 'directional', direction: [0.3, -1, -0.5], castShadows: true }],
      }, { keepMergedSources: true });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 6, 0, 0, 0);
      const moving = scene.add(0, { position: [2, 0, 0] });
      let time = 0;
      const step = async (draw: () => void): Promise<void> => {
        moving.position.x += 0.01;
        draw();
        await new Promise((r) => setImmediate(r));
      };
      for (let i = 0; i < 4; i++) await step(() => engine.frame(scene, camera, time += 16));
      Object.assign(engine.post, off);
      const views = await engine.prepareViews(scene, [0, 128].map((x) => ({ camera, rect: { x, y: 0, width: 128, height: 128 } })));
      for (let i = 0; i < 3; i++) await step(() => engine.frameViews(scene, views, time += 16));
      assert.deepEqual([...watch.problems], []);
    } finally {
      engine.destroy();
      watch.stop();
    }
  });
}
