// Soft particles with one sample (src/fx/particle-depth.ts, src/render/scene-depth.ts) under the fake WebGPU: the
// target stays attached in part B, so part A's depth is copied between the parts, once a frame and view, also where a
// hook reads the same depth; a frame with no soft particle in view neither splits nor copies.
// examples/soft-particles-check holds the pictures.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import {
  createEngine, lookAt, type Camera, type Engine, type EngineOptions, type ParticleKindDesc, type Scene, type SceneContent, type SceneOptions,
} from '../../src/engine.ts';

const mist: ParticleKindDesc = { name: 'mist', capacity: 16, maxEmitters: 1, rate: 60, life: 1, size: 1, blend: 'premultiplied', soft: 0.5 };
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = {
  meshes: [panel], materials: [{ name: 'wall' }, { name: 'reader', hook: 'reader', alphaMode: 'blend' }],
  textures: [{ name: 'screen', usage: 'emissive', target: { width: 64, height: 32 } }],
  statics: [{ mesh: 0, position: [0, 0, -1] }], lights: [],
} as unknown as SceneContent;
const READER = `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  o.alpha = s.alpha * clamp(sceneDepthAt(p.xy / p.w), 0.0, 1.0);
  return o;
}`;

interface Rig {
  fake: FakeWebGpu; engine: Engine; camera: Camera;
  /** Passes, depth copies and particle draws, in encoding order. */
  events: string[];
}

async function rig(options: EngineOptions = {}): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1, fixedDt: 1 / 60, ...options });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const events: string[] = [];
  const device = fake.device()!;
  // The copies' views, to tell what a soft draw has bound.
  const copyViews = new Set<unknown>();
  const createTexture = device.createTexture.bind(device);
  device.createTexture = (d) => {
    const texture = createTexture(d);
    if (d.label === 'scene depth (copy)') {
      const view = texture.createView.bind(texture);
      texture.createView = (...args) => { const v = view(...args); copyViews.add(v); return v; };
    }
    return texture;
  };
  const groups = new Map<unknown, boolean>();
  const createBindGroup = device.createBindGroup.bind(device);
  device.createBindGroup = (d) => {
    const group = createBindGroup(d);
    if (d.label === 'particles.depth') groups.set(group, copyViews.has([...d.entries][0].resource));
    return group;
  };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const encoder = make();
    const begin = encoder.beginRenderPass.bind(encoder), copy = encoder.copyTextureToTexture.bind(encoder);
    encoder.copyTextureToTexture = (from: GPUTexelCopyTextureInfo, to: GPUTexelCopyTextureInfo, size: GPUExtent3D | Iterable<number>) => {
      if ((to.texture as GPUTexture & { label: string }).label === 'scene depth (copy)') events.push('copy');
      copy(from, to, size as GPUExtent3DDict);
    };
    encoder.beginRenderPass = (desc) => {
      if (desc.label?.startsWith('forward')) events.push(desc.label);
      const pass = begin(desc);
      let pipeline = '', depth: unknown;
      const setPipeline = pass.setPipeline.bind(pass), setBindGroup = pass.setBindGroup.bind(pass), draw = pass.draw.bind(pass);
      pass.setPipeline = (p) => { pipeline = p.label; setPipeline(p); };
      pass.setBindGroup = ((i: number, group: GPUBindGroup) => { if (i === 2) depth = group; setBindGroup(i, group); }) as typeof pass.setBindGroup;
      pass.draw = (...args: Parameters<typeof draw>) => {
        if (pipeline.startsWith('particles')) events.push(!pipeline.includes('.soft') ? 'hard' : groups.get(depth) ? 'soft on copy' : 'soft on ?');
        draw(...args);
      };
      return pass;
    };
    return encoder;
  };
  return { fake, engine, camera, events };
}

let now = 0;
async function load(r: Rig, options: SceneOptions = {}): Promise<Scene> {
  const scene = await r.engine.createScene(content, { particles: [mist], hooks: [{ name: 'reader', wgsl: READER }], keepMergedSources: true, ...options });
  scene.addEmitter('mist', { position: [0, 0, 0] });
  for (let f = 0; f < 5; f++) r.engine.frame(scene, r.camera, (now += 16));
  return scene;
}
function frame(r: Rig, scene: Scene): string[] {
  r.events.length = 0;
  r.engine.frame(scene, r.camera, (now += 16));
  return [...r.events];
}
const done = (r: Rig): void => {
  r.engine.destroy();
  assert.deepEqual(r.fake.misuse, []);
  r.fake.restore();
};

test('one sample: part A ends before the particles, the depth is copied once, the soft draw reads the copy', async () => {
  const r = await rig();
  const scene = await load(r);
  assert.deepEqual(frame(r, scene), ['forward A', 'copy', 'forward B', 'soft on copy']);
  assert.equal(r.engine.stats.opaqueDepth, 1);
  assert.equal(r.engine.stats.opaqueColorBytes, 0, 'the depth alone: no opaque colour target');
  assert.equal(r.engine.stats.lateCompiles, 0);
  r.engine.resize(131, 73, 1);
  assert.deepEqual(frame(r, scene), ['forward A', 'copy', 'forward B', 'soft on copy'], 'a copy of the new size');
  scene.destroy();
  done(r);
});

test('one sample: a frame without a soft particle in view neither splits nor copies', async () => {
  const r = await rig();
  const scene = await load(r);
  lookAt(r.camera, 0, 0, 5, 0, 0, 100);
  assert.deepEqual(frame(r, scene), ['forward']);
  assert.equal(r.engine.stats.opaqueDepth, 0);
  done(r);
});

test('one sample: a hook that reads the depth and soft particles share one copy', async () => {
  const r = await rig();
  const scene = await load(r);
  scene.add('panel', { materials: [1] });
  assert.deepEqual(frame(r, scene), ['forward A', 'copy', 'forward B', 'soft on copy']);
  lookAt(r.camera, 0, 0, 5, 0, 0, 100);
  assert.deepEqual(frame(r, scene), ['forward'], 'neither in view');
  done(r);
});

test('one sample: tiers without scene depth and the previous-frame picture draw them hard, without a copy', async () => {
  for (const options of [{ tier: 'medium' }, { knobs: { opaqueColor: 'previous' } }] as EngineOptions[]) {
    const r = await rig(options);
    const scene = await load(r);
    assert.deepEqual(frame(r, scene), ['forward', 'hard'], JSON.stringify(options));
    done(r);
  }
});

test('one sample: canvas views and a view into a texture copy their own depth; release gives the memory back', async () => {
  const r = await rig();
  const scene = await load(r);
  const memory = () => [r.engine.stats.targetBytes, r.engine.stats.textureBytes];
  const rect = (x: number) => ({ x, y: 0, width: 32, height: 48 });
  let before: number[] = [];
  for (let k = 0; k < 3; k++) {
    const views = await r.engine.prepareViews(scene, [{ camera: r.camera, destination: 0 }, { camera: r.camera, rect: rect(0) }, { camera: r.camera, rect: rect(32) }]);
    for (let f = 0; f < 3; f++) r.engine.frameViews(scene, views, (now += 16));
    r.events.length = 0;
    r.engine.frameViews(scene, views, (now += 16));
    assert.deepEqual(r.events, Array(3).fill(['forward A', 'copy', 'forward B', 'soft on copy']).flat());
    views.release();
    // The first list may leave what the engine keeps; a repeat leaves nothing.
    if (k > 0) assert.deepEqual(memory(), before, `list ${k}`);
    before = memory();
  }
  done(r);
});

test('one sample: a clipped view draws them hard and copies nothing', async () => {
  const r = await rig();
  const scene = await load(r);
  const views = await r.engine.prepareViews(scene, [{ camera: r.camera, destination: 0, clip: [0, 0, -1, 0.5] }]);
  r.engine.frameViews(scene, views, (now += 16));
  r.events.length = 0;
  r.engine.frameViews(scene, views, (now += 16));
  assert.deepEqual(r.events, ['forward A', 'forward B', 'hard']);
  views.release();
  assert.deepEqual(frame(r, scene), ['forward A', 'copy', 'forward B', 'soft on copy'], 'soft again after it');
  done(r);
});
