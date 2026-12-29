// A streamed level with statics of unequal and mirrored scale on a GPU: the stream target places each as a baked copy
// of its mesh. The level of level.bin (bench/gen/stream-stretch-check.ts) is streamed into an empty editable scene and
// compared, pixel by pixel (to 2 of 255), with a scene built from the same content by createScene. ?backend=webgl2 runs it on WebGL 2.
//   node tools/build.ts && node bench/gen/stream-stretch-check.ts dist/examples/stream-stretch-check && node tools/shot.ts --page examples/stream-stretch-check/index.html --frames 3

import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { createEngine, createSceneStreamTarget, createWorldStreamer, distancePolicy, lookAt, type Scene, type SceneContent, type StreamLevelContent } from '../../src/index.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const LIGHTS = [{ kind: 'directional', direction: [-0.4, -0.6, -0.7], intensity: 3 }] as const;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 640; canvas.height = 360;
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / 60, onError: (m) => { harness.error ??= m; } });
  const pack = await openPack(new Uint8Array(await (await fetch(new URL('./level.bin', import.meta.url))).arrayBuffer()));
  const level = await packLevel(pack, [{ model: 'level', position: [0, 0, 0] }]);
  const camera = engine.createCamera();
  lookAt(camera, 0, 1, 11, 0, 0, 0);
  let t = 0;
  const draw = (scene: Scene): Uint8ClampedArray => {
    for (let f = 0; f < 3; f++) engine.frame(scene, camera, (t += 16));
    return readCanvas(canvas);
  };

  const built = await engine.createScene({ materials: level.materials, meshes: level.meshes, statics: level.statics, textures: level.textures, lights: LIGHTS } as SceneContent);
  const fresh = draw(built);
  built.destroy();

  const scene = await engine.createScene({ materials: [{ name: 'ground' }], meshes: [], statics: [], lights: LIGHTS } as SceneContent, { editable: true });
  const empty = draw(scene);
  const target = createSceneStreamTarget(scene);
  const failures: string[] = [];
  const streamer = createWorldStreamer<StreamLevelContent>({
    regions: [{ name: 'r', min: [-8, -4, -2], max: [8, 4, 2] }], policy: distancePolicy([100]), target,
    source: { load: async () => level, uploadBytes: (content) => target.uploadBytes(content) },
    onError: (_region, _level, e) => void failures.push(String(e)),
  });
  const start = performance.now();
  while (streamer.drawn(0) !== 0 && failures.length === 0 && performance.now() - start < 10000) {
    engine.frame(scene, camera, (t += 16), (dt) => { streamer.update(camera, canvas.height, dt); });
    harness.frame++;
    await new Promise((r) => setTimeout(r, 0));
  }
  check('the level streams in', streamer.drawn(0) === 0 && failures.length === 0, { drawn: streamer.drawn(0), failure: failures[0] ?? '' });
  const streamed = draw(scene);
  const shows = diffImages(empty, fresh, canvas.width, 8);
  check('the built level shows', shows.pixels > 5000, { pixels: shows.pixels });
  // The built scene draws the shared wedge as instances the shader stretches, the streamed one draws baked, quantised
  // copies, so lighting rounds differently in a few pixels. A wrong winding or normal is far above this.
  const apart = diffImages(fresh, streamed, canvas.width, 2);
  check('the streamed level is the built one, to 2 of 255', apart.pixels === 0, { pixels: apart.pixels, maxDiff: apart.maxDiff, at: apart.at });
  harness.stats.apart = apart.pixels;
  harness.stats.maxDiff = apart.maxDiff;
  harness.stats.shown = shows.pixels;
  harness.stats.backend = engine.backend;
  finishChecks();
  const tick = (): void => { harness.frame++; engine.frame(scene, camera, performance.now()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); harness.ready = true; });
