// Scene edits (RFC 22) on WebGPU, rectangles written to editable textures (src/render/edit-writes.ts): an editable
// texture is RGBA8 at its image's size on every tier; a rectangle goes up at the publish point, rows tightly packed
// (a 32 × 32 patch is 4096 bytes, no alignment added), and the mip texels it changed are drawn again; the texture and
// the groups that bind it stay. A failed or aborted edit writes nothing.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

// Each test publishes its edits at frames of its own and looks between the prepare and that frame.
beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const canvas = (name: string, width: number, height = width): TextureDesc =>
  ({ name, usage: 'baseColor', image: { width, height, data: new Uint8Array(width * height * 4).fill(90) }, editable: true }) as unknown as TextureDesc;
const content = (texture: TextureDesc): SceneContent => ({
  meshes: [panel], textures: [texture], materials: [{ name: 'painted', unlit: true, baseColorTexture: 0 }], statics: [{ mesh: 0 }],
});
const patch = (size: number, value: number): Uint8Array => new Uint8Array(size * size * 4).fill(value);

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

/** Spies on queue.writeTexture and render passes: each write's texture, origin, size and layout, and the passes begun. */
function spy(device: GPUDevice): { writes: { label: string; x: number; y: number; width: number; height: number; bytesPerRow: number; bytes: number }[]; passes: () => number } {
  const writes: { label: string; x: number; y: number; width: number; height: number; bytesPerRow: number; bytes: number }[] = [];
  const q = device.queue as unknown as { writeTexture: (d: { texture: { label: string }; origin?: { x: number; y: number } }, data: ArrayBufferView, l: { bytesPerRow: number }, s: { width: number; height: number }) => void };
  const write = q.writeTexture.bind(q);
  q.writeTexture = (d, data, l, s) => {
    writes.push({ label: d.texture.label, x: d.origin?.x ?? 0, y: d.origin?.y ?? 0, width: s.width, height: s.height, bytesPerRow: l.bytesPerRow, bytes: data.byteLength });
    write(d, data, l, s);
  };
  let passes = 0;
  const dev = device as unknown as { createCommandEncoder: (d?: object) => { beginRenderPass: (d: object) => unknown } };
  const create = dev.createCommandEncoder.bind(dev);
  dev.createCommandEncoder = (d) => {
    const enc = create(d), begin = enc.beginRenderPass.bind(enc);
    enc.beginRenderPass = (p) => { passes++; return begin(p); };
    return enc;
  };
  return { writes, passes: () => passes };
}

test('webgpu: a 32 × 32 patch goes up at the publish point as 4096 bytes, its mips refreshed; the texture and its groups stay', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(canvas('canvas', 256)), { editable: true });
    const gpu = scene.internal;
    engine.frame(scene, camera, 16);
    const texture = gpu.textures[0], group = gpu.materials.bindGroups[gpu.materials.bindGroupOf[0]];
    const s = spy(fake.device() as unknown as GPUDevice);
    const edit = scene.edit();
    // Two patches, the second over the first's lower-right quarter, and one touching the bottom-right corner.
    edit.writeTextureRegion(0, { x: 16, y: 16, width: 32, height: 32 }, patch(32, 200));
    edit.writeTextureRegion(0, { x: 32, y: 32, width: 32, height: 32 }, patch(32, 30));
    edit.writeTextureRegion(0, { x: 224, y: 224, width: 32, height: 32 }, patch(32, 120));
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    assert.equal(s.writes.length, 0, 'nothing written before the publish point');
    const passes = s.passes();
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.equal(report.uploadBytes, 3 * 4096, 'the base-level texels, no alignment added');
    assert.deepEqual(s.writes.map((w) => [w.x, w.y, w.width, w.height, w.bytesPerRow, w.bytes]),
      [[16, 16, 32, 32, 128, 4096], [32, 32, 32, 32, 128, 4096], [224, 224, 32, 32, 128, 4096]], 'in the order staged');
    // The mip texels: a pass per level below the base for each patch (256 → 1: eight levels), besides the frame's own.
    assert.ok(s.passes() - passes >= 3 * 8, `${s.passes() - passes} passes`);
    assert.equal(gpu.textures[0], texture, 'the same texture');
    assert.equal(gpu.materials.bindGroups[gpu.materials.bindGroupOf[0]], group, 'the same group');
    engine.frame(scene, camera, 48);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a rectangle written to a texture the same edit adds goes in its prepare; an aborted edit writes nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content(canvas('canvas', 64)), { editable: true });
    engine.frame(scene, camera, 16);
    const s = spy(fake.device() as unknown as GPUDevice);
    let edit = scene.edit();
    const t = edit.addTextures([canvas('added', 64)]);
    edit.writeTextureRegion(t, { x: 0, y: 0, width: 32, height: 32 }, patch(32, 255));
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    assert.deepEqual(s.writes.filter((w) => w.label === 'added').map((w) => w.bytesPerRow), [256, 128], 'the upload, then the patch');
    engine.frame(scene, camera, 32);
    await done;
    // A valid patch, then one whose source stride is shorter than its rows: refused when staged; the edit given up.
    const before = s.writes.length;
    edit = scene.edit();
    edit.writeTextureRegion(0, { x: 8, y: 8, width: 32, height: 32 }, patch(32, 10));
    assert.throws(() => edit.writeTextureRegion(0, { x: 40, y: 8, width: 16, height: 16 }, patch(16, 10), { bytesPerRow: 32 }), /bytesPerRow 32/);
    edit.abort();
    engine.frame(scene, camera, 48);
    assert.equal(s.writes.length, before, 'nothing written');
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an editable texture keeps its size past the tier\'s texture limit; one given block-compressed levels is refused', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    // Tier low uploads textures at 1024 texels at most; an editable one keeps its 1100.
    const scene = await engine.createScene(content(canvas('wide', 1100, 4)), { editable: true });
    assert.deepEqual([scene.internal.textures[0].width, scene.internal.textures[0].height], [1100, 4]);
    const compressed = { name: 'packed', usage: 'baseColor', editable: true, compressed: { format: 'bc7-rgba-unorm-srgb', width: 8, height: 8, levels: [new Uint8Array(64)] } } as unknown as TextureDesc;
    await assert.rejects(engine.createScene(content(compressed), { editable: true }), /texture packed: an editable texture is written as RGBA8/);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
