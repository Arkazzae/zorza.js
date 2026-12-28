// Targets that have to be made again, because something needs to sample their depth, keep their size until the next
// frame, which makes them again even when a page draws several without a pause (a picture for a file). A zero written in
// the middle of a frame sized the textures of later passes to nothing, and a later view of the same frame destroyed
// targets the earlier view had already encoded into.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneOptions, type ScreenPassDesc } from '../../src/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { installFakeWebGpu } from './fakes.ts';

const mesh = buildMesh({ name: 'a', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [mesh], materials: [{}], statics: [{ mesh: 0, position: [0, 0, -5] as [number, number, number] }] };
// A pass after the output draws at the canvas's size, which it reads off the targets as it is encoded.
const screen: ScreenPassDesc[] = [{ name: 'late', stage: 'after-output', hook: { name: 'same', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }' } }];

/** Runs `run` on a fake device that notes every texture or viewport of no size. */
async function withEngine(run: (engine: Engine) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'medium', fixedDt: 1 / 60 });
  const empty: string[] = [], usages: number[] = [];
  const device = fake.device() as unknown as GPUDevice;
  const texture = device.createTexture.bind(device), encoder = device.createCommandEncoder.bind(device);
  device.createTexture = (d) => {
    const [w, h = 1] = Array.isArray(d.size) ? d.size as number[] : [(d.size as GPUExtent3DDict).width, (d.size as GPUExtent3DDict).height];
    if (d.label === 'depth') usages.push(d.usage & GPUTextureUsage.TEXTURE_BINDING);
    if (!(w > 0 && h > 0)) empty.push(`texture ${d.label} ${w}×${h}`);
    return texture(d);
  };
  device.createCommandEncoder = (...args) => {
    const made = encoder(...args), render = made.beginRenderPass.bind(made);
    made.beginRenderPass = (d) => {
      const pass = render(d), viewport = pass.setViewport.bind(pass);
      pass.setViewport = (x, y, w, h, near, far) => {
        if (!(w > 0 && h > 0)) empty.push(`viewport of ${d.label} ${w}×${h}`);
        viewport(x, y, w, h, near, far);
      };
      return pass;
    };
    return made;
  };
  try {
    Object.assign(engine.post, { taa: false, depthOfField: false });
    await run(engine);
    assert.deepEqual(empty, []);
    // The case is met: a depth that nothing could sample was made again as one that can be.
    assert.ok(usages.includes(0) && usages.at(-1) !== 0, `depth usages ${usages.join()}`);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
}

async function scene(engine: Engine, options: SceneOptions = {}) {
  return { scene: await engine.createScene(content, options), camera: engine.createCamera() };
}

test('the first culled frame of a scene with a screen chain sizes nothing to zero', async () => {
  await withEngine(async (engine) => {
    const s = await scene(engine, { screen });
    await createOcclusionCulling(s.scene);
    for (let i = 1; i < 4; i++) engine.frame(s.scene, s.camera, i * 16);
  });
});

test('a first culled frame of two camera views destroys no target it has encoded into', async () => {
  await withEngine(async (engine) => {
    const s = await scene(engine);
    await createOcclusionCulling(s.scene);
    const views = await engine.prepareViews(s.scene, [
      { camera: s.camera, rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera: engine.createCamera(), rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    for (let i = 1; i < 4; i++) engine.frameViews(s.scene, views, i * 16);
  });
});

test('temporal antialiasing turned on beside a screen chain sizes nothing to zero', async () => {
  await withEngine(async (engine) => {
    const s = await scene(engine, { screen });
    engine.frame(s.scene, s.camera, 16);
    engine.post.taa = true;
    for (let i = 2; i < 40; i++) {
      engine.frame(s.scene, s.camera, i * 16);
      await new Promise(resolve => setTimeout(resolve));
    }
    assert.ok(engine.stats.taa.historyFrames > 0, 'the resolve ran');
  });
});
