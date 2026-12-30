// Scene edits and the scene textures something other than a material draws with: particle kinds, volume hooks, video
// textures. A replaced texture is followed where the holder reads the scene's texture as it draws, and refused by name
// where it cannot be; a released one is always refused while it is held.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { storageTexture } from '../../src/compute/index.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { until } from '../support/until.ts';

beforeEach(holdEditTimer);

const picture = (name: string, v: number): TextureDesc => ({ name, usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(v) } });
const content: SceneContent = {
  meshes: [buildMesh({ name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2] })],
  materials: [{ name: 'grey' }], textures: [picture('spark', 200)], statics: [{ mesh: 0 }],
};

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

async function rig(backend: 'webgpu' | 'webgl2', scenes: SceneContent, options: Omit<SceneOptions, 'editable'>) {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float', 'OES_texture_float_linear'] }) : null;
  const canvas = fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 256, 128) as unknown as HTMLCanvasElement;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  if (fake !== null) (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
  const camera = engine.createCamera();
  camera.position.set([0, 0, 5]);
  const scene: Scene = await engine.createScene(scenes, { ...options, editable: true });
  let time = 0;
  const frame = async (n = 1): Promise<void> => { for (let k = 0; k < n; k++) { engine.frame(scene, camera, time += 16); await settle(); } };
  const commit = async (stage: (e: SceneEdit) => void): Promise<string> => {
    const edit = scene.edit();
    stage(edit);
    let done = false, why = '';
    const published = edit.commit().then(() => { done = true; }, (e: Error) => { done = true; why = e.message; });
    await until(() => done, frame);
    await published;
    if (edit.state === 'failed') edit.abort();
    return why;
  };
  return {
    engine, scene, frame, commit,
    misuse: (): string[] => fake?.misuse ?? gl!.misuse,
    close: (): void => { engine.destroy(); fake?.restore(); },
  };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: particles draw a replaced sprite, and an edit cannot release it`, async () => {
    const r = await rig(backend, content, { particles: { spark: { capacity: 64, texture: 0, life: 1, size: 0.2, speed: 1 } } });
    try {
      r.scene.addEmitter('spark', { rate: 200, position: [0, 0, 0] });
      await r.frame(10);
      assert.ok(r.engine.stats.particles.drawn > 0);
      assert.equal(await r.commit((e) => e.replaceTexture(0, picture('spark', 90))), '');
      await r.frame(3);
      assert.deepEqual(r.misuse(), []);
      assert.match(await r.commit((e) => e.release({ textures: [0] })), /texture 0 is held by particle kind 'spark', so an edit cannot release it/);
      await r.frame(3);
      assert.ok(r.engine.stats.particles.drawn > 0);
      assert.deepEqual(r.misuse(), []);
    } finally {
      r.close();
    }
  });

  test(`${backend}: a volume hook draws a replaced texture, and an edit cannot release it`, async () => {
    const hook = volumeHook({
      name: 'mist', textures: { noise: 0 },
      wgsl: 'fn medium(input: MediumIn) -> Medium { let n = textureSampleLevel(noise, noiseSampler, input.uvw.xy, 0.0); return Medium(n.a, n.rgb, vec3f(0.0)); }',
    });
    const r = await rig(backend, content, { volumes: [hook.volume({ position: [0, 0, 0], halfSize: [1, 1, 1] })] });
    try {
      await r.frame(3);
      assert.equal(await r.commit((e) => e.replaceTexture(0, picture('spark', 90))), '');
      await r.frame(3);
      assert.match(await r.commit((e) => e.release({ textures: [0] })), /texture 0 is held by volume hook mist/);
      await r.frame(3);
      assert.deepEqual(r.misuse(), []);
    } finally {
      r.close();
    }
  });

  test(`${backend}: an edit can neither replace nor release a video's texture until it is destroyed`, async () => {
    const r = await rig(backend, content, {});
    try {
      const video = createVideoTexture(r.engine, r.scene, 0, 'frames');
      await r.frame(2);
      assert.match(await r.commit((e) => e.replaceTexture(0, picture('spark', 90))), /texture 0 is held by a video texture .*cannot replace it/);
      assert.match(await r.commit((e) => e.release({ textures: [0] })), /held by a video texture .*cannot release it/);
      video.destroy();
      assert.equal(await r.commit((e) => e.release({ textures: [0] })), '');
      await r.frame(2);
      assert.deepEqual(r.misuse(), []);
    } finally {
      r.close();
    }
  });

  for (const op of ['release', 'replace']) test(`${backend}: video acquired after prepare prevents texture ${op} at publish`, async () => {
    const r = await rig(backend, content, {});
    try {
      await r.frame(2);
      const before = r.scene.internal.textures[0], edit = r.scene.edit();
      if (op === 'release') edit.release({ textures: [0] });
      else edit.replaceTexture(0, picture('spark', 90));
      const failed = assert.rejects(edit.commit(), /texture 0 is held by a video texture/);
      await until(() => edit.state === 'ready', settle);
      const video = createVideoTexture(r.engine, r.scene, 0, 'frames');
      video.push({ displayWidth: 4, displayHeight: 4, close() {} } as VideoFrame);
      await r.frame();
      await failed;
      assert.equal(edit.state, 'failed');
      assert.equal(r.scene.internal.textures[0] === before, true);
      assert.equal(video.uploads, 1);
      video.destroy();
      const retry = edit.commit();
      await until(() => edit.state === 'ready', settle);
      await r.frame();
      await retry;
      assert.equal(r.scene.internal.textures[0] === before, false);
      assert.deepEqual(r.misuse(), []);
    } finally { r.close(); }
  });

  test(`${backend}: an edit can neither replace nor release a storage texture, which compute passes share`, async () => {
    const volume = storageTexture({ width: 4, height: 4, depth: 4 });
    const r = await rig(backend, { ...content, textures: [volume] }, {});
    try {
      await r.frame(2);
      const edit = r.scene.edit();
      assert.throws(() => edit.replaceTexture(0, picture('flat', 1)), /a replacement keeps the usage/);
      edit.abort();
      assert.match(await r.commit((e) => e.release({ textures: [0] })), /texture 0 is a typed texture .*cannot release/);
      await r.frame(2);
      assert.deepEqual(r.misuse(), []);
    } finally {
      r.close();
    }
  });
}
