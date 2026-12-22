// Teardown of a playing model with bound properties (src/engine-models.ts, src/anim/property-tracks.ts), on both fake
// backends: an instance removed mid clip gives its shared material the file's value back, and a destroyed scene that
// holds one leaves nothing in the ledger, no live GPU object and nothing reachable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createEngine, lookAt, type Engine, type Scene } from '../../src/engine.ts';
import { buildPack } from '../../src/pack/build.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { installFakeWebGpu } from './fakes.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** One quad whose material's colour goes from (1, 0, 0) to (0, 0, 1) and roughness from 0.25 to 0.75 over 2 s. */
function showGlb(): Uint8Array {
  const g = new GltfBuilder();
  const material = g.material({ name: 'paint', pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1], roughnessFactor: 0.25 } });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }),
    NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
  };
  const mesh = g.mesh({ name: 'quad', primitives: [{ attributes, indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material }] });
  const times = g.accessor([0, 2], 'SCALAR', { minMax: true });
  const tracks: [string, number[], string][] = [
    ['/materials/0/pbrMetallicRoughness/baseColorFactor', [1, 0, 0, 1, 0, 0, 1, 1], 'VEC4'],
    ['/materials/0/pbrMetallicRoughness/roughnessFactor', [0.25, 0.75], 'SCALAR'],
  ];
  g.animation({
    name: 'show',
    samplers: tracks.map(([, values, type]) => ({ input: times, output: g.accessor(values, type) })),
    channels: tracks.map(([pointer], sampler) => ({ sampler, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer } } } })),
  });
  g.json.extensionsUsed = ['KHR_animation_pointer'];
  g.scene([g.node({ name: 'quad', mesh })]);
  return g.glb();
}

async function collect(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a model with bound properties, removed mid clip or destroyed with its scene, restores and leaves nothing`, async (t) => {
    const pack = await openPack(buildPack([{ file: 'show.glb', bytes: showGlb() }]).bytes);
    const errors: string[] = [];
    const onError = (message: string): void => { errors.push(message); };
    let engine: Engine, live: () => number, misuse: () => readonly unknown[];
    if (backend === 'webgpu') {
      const fake = installFakeWebGpu();
      t.after(() => fake.restore());
      engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 4, onError });
      live = () => fake.live.size;
      misuse = () => fake.misuse;
    } else {
      const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
      engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 4, onError });
      live = () => fake.live.size;
      misuse = () => fake.misuse;
    }
    t.after(() => engine.destroy());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let now = 0;
    const frames = (scene: Scene, n: number): void => { for (let i = 0; i < n; i++) engine.frame(scene, camera, (now += 250)); };
    const ledger = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
    const create = (): Promise<Scene> => engine.createScene({ models: { show: { name: 'show', pack, warnings: [], events: [] } } });
    const value = (scene: Scene): number[] => {
      const m = scene.materials['show/paint'];
      return [m.color[0], m.color[2], m.roughness];
    };
    const atRest = (scene: Scene, label: string): void => {
      value(scene).forEach((v, i) => assert.ok(Math.abs(v - [1, 0, 0.25][i]) < 1e-6, `${label}: ${value(scene)}`));
    };
    /** Plays the clip to its middle and checks that the material followed. */
    const play = (scene: Scene): ReturnType<Scene['add']> => {
      const model = scene.add('show') as ReturnType<Scene['add']> & { play(name: string, options: { fade: number; loop: boolean }): void };
      model.play('show', { fade: 0, loop: false });
      frames(scene, 4);
      const [red, blue, roughness] = value(scene);
      assert.ok(red > 0.05 && red < 0.95 && blue > 0.05 && blue < 0.95 && roughness > 0.3 && roughness < 0.7, `mid clip: ${value(scene)}`);
      return model;
    };

    // Warm-up: what the engine creates once.
    const first = await create();
    play(first);
    first.destroy();
    const bytes = ledger(), objects = live();

    const refs: WeakRef<object>[] = [];
    const kept: Scene[] = [];
    // In a function of its own, so no temporary of the async test's frame holds what it reads.
    const run = async (): Promise<void> => {
      const scene = await create();
      const model = play(scene);
      assert.equal(model.remove(), true);
      atRest(scene, 'removed mid clip');
      frames(scene, 3);
      atRest(scene, 'frames after the removal');
      // A second instance plays the same material again, and the scene goes while it does.
      play(scene);
      refs.push(new WeakRef(scene.internal), new WeakRef(scene.internal.dynamic.transforms));
      scene.destroy();
      kept.push(scene);
    };
    for (let i = 0; i < 3; i++) {
      await run();
      assert.deepEqual(ledger(), bytes, `cycle ${i}`);
      assert.equal(live(), objects, `cycle ${i}`);
    }
    await collect();
    assert.deepEqual(refs.filter((w) => w.deref() !== undefined).length, 0, 'scene state still reachable');
    assert.equal(kept.length, 3);
    assert.deepEqual(errors, []);
    assert.deepEqual(misuse(), []);
  });
}
