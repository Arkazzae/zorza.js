// What an optional feature leaves behind: every feature of the pair page (examples/compose-check/features.ts) on a scene
// of its own, drawn and destroyed three times by one engine of the fake devices. Later scenes add no GPU object and no
// tracked byte to what the first one left, and nothing is left once the engine is destroyed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/index.ts';
import type { Backend, Environment } from '../../src/index.ts';
import { animate, base, Draft, FEATURES, place } from '../../examples/compose-check/features.ts';
import type { Feature, Stage } from '../../examples/compose-check/features.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const ROUNDS = 3, FRAMES = 12;
/** What WebGL 2 does not draw: the scene or the call that attaches it is refused, and must leave nothing either. */
const REFUSED_ON_WEBGL2 = new Set(['ambientOcclusion', 'screenReflections', 'compute']);

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await turn(); };

interface Fake { canvas: HTMLCanvasElement; live(): string[]; forget(): void; ready(): void; restore(): void }

function fakeDevice(backend: Backend): Fake {
  if (backend === 'webgpu') {
    const fake = installFakeWebGpu({ width: 256, height: 256 });
    return {
      canvas: fake.canvas, live: () => [...fake.live].map((r) => `${r.kind} ${r.label}`), forget() {}, restore: () => { fake.restore(); },
      // The film curve's table and the volumes are 3D textures.
      ready: () => { Object.assign(fake.device()!.limits, { maxTextureDimension3D: 2048 }); },
    };
  }
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const frames = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (call) => setTimeout(() => { call(performance.now()); }, 0) as unknown as number;
  return {
    canvas: new FakeCanvas(fake.gl, 256, 256).canvas, live: () => [...fake.live].map((r) => r.kind), forget: () => { fake.calls.length = 0; },
    ready() {}, restore: () => { globalThis.requestAnimationFrame = frames; },
  };
}

interface Left { objects: string[]; bytes: number }

/** What is alive after each of the scenes, and after the engine. `refused` counts the scenes that were not made. */
async function leftBy(feature: Feature, backend: Backend): Promise<{ scenes: Left[]; engine: string[]; refused: number; reported: string[] }> {
  const fake = fakeDevice(backend), warn = console.warn, reported: string[] = [];
  console.warn = () => {};
  try {
    const engine = await createEngine(fake.canvas, {
      backend, tier: 'high', fixedDt: 1 / 60, onError: (message) => { reported.push(message); }, ...(feature.msaa === 1 ? { msaa: 1 as const } : {}),
    });
    fake.ready();
    const settings = { ...engine.post };
    const face = { width: 16, height: 16, data: new Float32Array(16 * 16 * 3).fill(0.5) };
    // One environment for all the scenes, as a game keeps its own.
    const environment: Environment = await engine.createEnvironment({ faces: [face, face, face, face, face, face] }, { size: 64 });
    const scenes: Left[] = [];
    let refused = 0, now = 0;
    for (let round = 0; round < ROUNDS; round++) {
      Object.assign(engine.post, settings, { autoExposure: false }, feature.post);
      const draft = new Draft();
      base(draft);
      feature.build?.(draft);
      const refusal = (error: unknown): null => {
        if (backend !== 'webgl2' || !REFUSED_ON_WEBGL2.has(feature.id)) throw error;
        refused++;
        return null;
      };
      const scene = await engine.createScene(draft.content(), { ...draft.options, ...(draft.screen.length > 0 ? { screen: draft.screen } : {}) }).catch(refusal);
      if (scene !== null) {
        const camera = engine.createCamera({ fovY: 0.9 });
        place(camera);
        const frame = (n: number): void => {
          for (const run of stage.each) run(n);
          if (stage.viewList) engine.frameViews(scene, stage.viewList, now += 16); else engine.frame(scene, camera, now += 16);
          fake.forget();
        };
        const stage: Stage = {
          engine, scene, camera, draft, each: [], views: [], viewList: null, environment: () => Promise.resolve(environment),
          async drive(work) {
            let done = false;
            void work.then(() => { done = true; }, () => { done = true; });
            for (let i = 0; !done && i < 4000; i++) { frame(0); await turn(); }
            return work;
          },
        };
        animate(stage);
        await feature.attach?.(stage).catch(refusal);
        for (let n = 1; n <= FRAMES; n++) { frame(n); await turn(); }
        stage.viewList?.release();
        scene.destroy();
      }
      await settle();
      fake.forget();
      scenes.push({ objects: fake.live(), bytes: engine.stats.bufferBytes + engine.stats.textureBytes });
    }
    engine.destroy();
    await settle();
    return { scenes, engine: fake.live(), refused, reported };
  } finally {
    console.warn = warn;
    fake.restore();
  }
}

/** The names that `now` has more often than `before`. */
function added(before: readonly string[], now: readonly string[]): string[] {
  const rest = [...before];
  return now.filter((name) => {
    const at = rest.indexOf(name);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const feature of FEATURES) {
    // It paints its frames on a canvas of the browser; test/render/video-textures.test.ts has the video on both fakes.
    if (feature.id === 'videoTexture') continue;
    test(`${feature.id} leaves nothing behind on ${backend}`, async () => {
      const { scenes, engine, refused, reported } = await leftBy(feature, backend);
      for (let i = 1; i < ROUNDS; i++) {
        assert.deepEqual(added(scenes[0].objects, scenes[i].objects), [], `scene ${i + 1} left objects`);
        assert.equal(scenes[i].bytes, scenes[0].bytes, `scene ${i + 1} left bytes`);
      }
      assert.deepEqual(engine, [], 'the engine left objects');
      assert.equal(refused, backend === 'webgl2' && REFUSED_ON_WEBGL2.has(feature.id) ? ROUNDS : 0);
      assert.deepEqual(reported, []);
    });
  }

  test(`the check sees a feature that keeps an environment of each scene on ${backend}`, async () => {
    const face = { width: 16, height: 16, data: new Float32Array(16 * 16 * 3) };
    const { scenes } = await leftBy({
      id: 'keeps', async attach(stage) { await stage.engine.createEnvironment({ faces: [face, face, face, face, face, face] }, { size: 64 }); },
    }, backend);
    assert.ok(added(scenes[0].objects, scenes[1].objects).length > 0);
    assert.ok(scenes[1].bytes > scenes[0].bytes);
  });
}
