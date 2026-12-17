// An orthographic camera through the whole frame under the fake WebGPU of fakes.ts: statics, blended glass,
// dynamic instances, a point light and a sun with cascades (prepared on the CPU; test/render/shadow-ortho.test.ts
// checks their fit) draw with no misuse of the API. Depth of field, which models a lens, is skipped under it,
// with the depth resolve it needs, and runs again when the same camera switches back to perspective.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from './fakes.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';

function mesh(name: string, material: number, size = 1): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-size, 0, -size], aabbMax: [size, size, size], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

function content(): SceneContent & { materials: MaterialDesc[] } {
  const at = (mesh: number, x: number, z: number) => ({ mesh, position: [x, 0, z] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number], scale: 1 });
  return {
    meshes: [mesh('floor', 0, 8), mesh('crate', 1), mesh('pane', 2), mesh('box', 1), mesh('sheet', 2)],
    textures: [],
    materials: [
      { name: 'floor', roughnessFactor: 0.5 }, { name: 'crate', roughnessFactor: 0.3 },
      { name: 'glass', roughnessFactor: 0.1, alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.4] },
    ],
    statics: [at(0, 0, 0), at(1, -2, 0), at(2, 0, 1)],
    lights: [
      { kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { cascades: 2, distance: 40 } },
      { kind: 'point', position: [1, 2, 1], color: [1, 0.8, 0.6], intensity: 20, range: 6, layer: 0 },
    ],
  };
}

test('an orthographic camera draws statics, glass and instances with no misuse; depth of field is skipped under it', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const labels: string[] = [];
    const device = fake.device()! as unknown as { createCommandEncoder: () => GPUCommandEncoder };
    const make = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = () => {
      const enc = make() as unknown as Record<string, (...a: unknown[]) => unknown>;
      const begin = enc.beginRenderPass;
      enc.beginRenderPass = (desc: unknown) => { labels.push((desc as GPURenderPassDescriptor).label ?? ''); return begin(desc); };
      return enc as unknown as GPUCommandEncoder;
    };
    const scene = await engine.createScene(content());
    for (let i = 0; i < 6; i++) scene.setPosition(scene.spawn(i % 2 ? 'sheet' : 'box'), i - 3, 0.5, 2);
    const camera = engine.createCamera({ projection: 'orthographic', height: 12, near: 0.5, far: 80 });
    lookAt(camera, 20, 24, 20, 0, 0, 0);
    engine.post.depthOfField = true;
    let now = 0;
    const frame = (): string[] => { labels.length = 0; engine.frame(scene, camera, (now += 16.7)); return [...labels]; };
    // Turned on after createScene, depth of field compiles from the first frame and draws once its pipelines exist.
    frame();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ortho = frame();
    assert.ok(ortho.some((l) => l.startsWith('forward')), `no forward pass in ${ortho}`);
    assert.deepEqual(ortho.filter((l) => l.startsWith('dof') || l === 'depth resolve'), [], 'no depth of field under the orthographic projection');
    camera.projection = 'perspective';
    frame();
    const persp = frame();
    assert.deepEqual(persp.filter((l) => l.startsWith('dof') || l === 'depth resolve'), ['depth resolve', 'dof prefilter', 'dof tiles', 'dof gather']);
    camera.projection = 'orthographic';
    assert.deepEqual(frame().filter((l) => l.startsWith('dof')), []);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('blended static chunks draw far to near along the view axis under an orthographic camera, by distance from the eye under a perspective one', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    // The bundles each forward pass runs, by label.
    const bundles: string[] = [];
    const device = fake.device()! as unknown as { createCommandEncoder: () => GPUCommandEncoder };
    const make = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = () => {
      const enc = make() as unknown as Record<string, (...a: unknown[]) => unknown>;
      const begin = enc.beginRenderPass;
      enc.beginRenderPass = (desc: unknown) => {
        const pass = begin(desc) as Record<string, (...a: unknown[]) => unknown>;
        const run = pass.executeBundles;
        pass.executeBundles = (list: unknown) => { for (const b of list as { label: string }[]) bundles.push(b.label); return run(list); };
        return pass;
      };
      return enc as unknown as GPUCommandEncoder;
    };
    // Two panes in chunks of their own (chunks of 4 m), seen down −Z: 'deep' 10 m along the view axis and 10 m from
    // the eye, 'wide' 8 m along the axis but 14 m to the side, 16.1 m from the eye.
    const at = (x: number, z: number) => ({ mesh: 0, position: [x, 0, z] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number], scale: 1 });
    const scene = await engine.createScene({
      meshes: [mesh('pane', 0)], textures: [],
      materials: [{ name: 'glass', roughnessFactor: 0.1, alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.4] }],
      statics: [at(0, -10), at(14, -8)],
    }, { chunkSize: 4 });
    const camera = engine.createCamera({ projection: 'orthographic', height: 160, near: 0.5, far: 80 });
    lookAt(camera, 0, 0, 0, 0, 0, -1);
    let now = 0;
    const order = (): string[] => {
      bundles.length = 0;
      engine.frame(scene, camera, (now += 16.7));
      return bundles.filter((l) => /^static\.chunk\d+\.blend/.test(l));
    };
    order();
    // Chunk 0 holds 'deep', chunk 1 'wide'.
    assert.deepEqual(order(), ['static.chunk0.blend', 'static.chunk1.blend'], 'orthographic: deeper along the axis first');
    camera.projection = 'perspective';
    camera.fovY = 2.4;
    order();
    assert.deepEqual(order(), ['static.chunk1.blend', 'static.chunk0.blend'], 'perspective: farther from the eye first');
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
