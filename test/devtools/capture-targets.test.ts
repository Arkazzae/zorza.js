// Which pixels a capture copies: the pass, mip level and array layer that were asked for, on the fake WebGPU, and on the
// fake WebGL 2 a diagnostic target as large as the view target it counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics, createFrameDebugger, type CapturedAttachment } from '../../src/devtools/index.ts';
import type { SceneContent } from '../../src/engine.ts';
import { material, mesh } from '../render/teardown-scene.ts';
import { rig, type Rig } from './rig.ts';

const content: SceneContent = {
  meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [{ mesh: 0 }],
  lights: [{ name: 'sun', kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 2, castShadows: true }],
};

interface Copied { label: string; mipLevel: number; layer: number; width: number; height: number }

/** Notes the source of every texture-to-buffer copy the device is asked for, from before any tool wraps it. */
function noteCopies(r: Rig): Copied[] {
  const device = r.fake!.device() as unknown as GPUDevice;
  const copies: Copied[] = [], create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (descriptor) => {
    const encoder = create(descriptor), copy = encoder.copyTextureToBuffer.bind(encoder);
    encoder.copyTextureToBuffer = (from, to, size) => {
      const origin = from.origin as GPUOrigin3DDict | undefined, extent = size as GPUExtent3DDict;
      copies.push({ label: from.texture.label, mipLevel: from.mipLevel ?? 0, layer: origin?.z ?? 0, width: extent.width, height: extent.height! });
      copy(from, to, size as GPUExtent3DDict);
    };
    return encoder;
  };
  return copies;
}

const shape = (images: readonly CapturedAttachment[]) => images.map(i => [i.pass, i.label, i.slot, i.width, i.height]);

test('webgpu: several passes asked for by index are the ones captured, and the copies are no pass of the frame', () => rig('webgpu', async (r) => {
  const debug = createFrameDebugger(r.engine, { attachments: true });
  r.engine.post.bloom = 0.1;
  const scene = await r.engine.createScene(content);
  const draw = (): void => r.engine.frame(scene, r.camera, r.now());
  draw();
  const plain = debug.capture(draw).recording;
  const forward = plain.passes.findIndex(p => p.label.startsWith('forward'));
  const down = plain.passes.flatMap((p, i) => (p.label.startsWith('bloom down') ? [i] : []));
  assert.ok(forward >= 0 && down.length >= 3, plain.passes.map(p => p.label).join());
  const wanted = [forward, down[0], down[2]];
  const taken = debug.capture(draw, { attachments: { passes: wanted } });
  assert.deepEqual(taken.recording.passes.map(p => p.label), plain.passes.map(p => p.label));
  assert.equal(taken.recording.totals.passes, plain.totals.passes);
  const images = await taken.attachments;
  assert.deepEqual([...new Set(images.map(i => i.pass))], wanted);
  debug.detach();
}));

test('webgpu: each capture copies the mip level and array layer its pass drew into, at that level\'s size', () => rig('webgpu', async (r) => {
  const copies = noteCopies(r);
  const debug = createFrameDebugger(r.engine, { attachments: true });
  r.engine.post.bloom = 0.1;
  const scene = await r.engine.createScene(content);
  // The first frame of a scene renders its shadow layers.
  const taken = debug.capture(() => r.engine.frame(scene, r.camera, r.now()), { attachments: { maxBytes: 2 ** 30 } });
  const images = await taken.attachments;
  assert.equal(copies.length, images.length);
  images.forEach((image, i) => {
    assert.deepEqual([image.mipLevel ?? 0, image.layer ?? 0, image.width, image.height], [copies[i].mipLevel, copies[i].layer, copies[i].width, copies[i].height]);
    assert.equal(image.data.length, image.width * image.height * image.bytesPerPixel);
  });
  // The bloom chain is one texture: its passes down it draw levels 0, 1, 2 …, each half the one before.
  const bloom = images.filter(i => taken.recording.passes[i.pass].label.startsWith('bloom down'));
  const levels = bloom.map(i => i.mipLevel ?? 0);
  assert.deepEqual(levels, levels.map((_, i) => i));
  assert.ok(levels.length >= 3);
  for (const image of bloom) {
    const level = image.mipLevel ?? 0;
    assert.deepEqual([image.width, image.height], [Math.max(1, bloom[0].width >> level), Math.max(1, bloom[0].height >> level)]);
    const listed = taken.recording.passes[image.pass].color[0];
    assert.deepEqual([listed.width, listed.height, listed.mipLevel ?? 0], [image.width, image.height, level]);
  }
  // One sun's cascades are layers of one atlas, in order.
  const shadows = images.filter(i => taken.recording.passes[i.pass].label.startsWith('shadow'));
  assert.ok(shadows.length >= 2, taken.recording.passes.map(p => p.label).join());
  assert.equal(new Set(shadows.map(i => `${i.label}:${i.layer ?? 0}`)).size, shadows.length);
  assert.ok(shadows.some(i => (i.layer ?? 0) > 0));
  debug.detach();
}));

test('webgl2: a view target larger than the canvas is counted whole', () => rig('webgl2', async (r) => {
  const diagnostics = createDiagnostics(r.engine);
  const made: [number, number][] = [];
  const gl = r.gl as unknown as { renderbufferStorage(...args: number[]): void; DEPTH_COMPONENT32F: number };
  const storage = gl.renderbufferStorage.bind(gl);
  const scene = await r.engine.createScene({
    ...content, textures: [{ name: 'map', usage: 'emissive', target: { width: 256, height: 256 } }],
    meshes: [mesh('a', 'static', 0), mesh('screen', 'static', 1)],
    materials: [material('flat', {}), { ...material('screen', {}), emissive: [1, 1, 1], emissiveTexture: 0 }],
  } as SceneContent);
  const views = await r.engine.prepareViews(scene, [{ camera: r.camera, destination: 0, mask: 1 }]);
  const view = await diagnostics.open('overdraw');
  gl.renderbufferStorage = (...args) => {
    if (args[1] === gl.DEPTH_COMPONENT32F) made.push([args[2], args[3]]);
    storage(...args);
  };
  const [image] = await view.capture(() => r.engine.frameViews(scene, views, r.now()));
  assert.deepEqual([image.width, image.height, image.unavailable], [256, 256, []]);
  assert.deepEqual(made, [[256, 256]]);
  diagnostics.detach();
}));
