// A temporal view of a striped ground running to the horizon, its camera still. Near the horizon one pixel of the
// ground spans a long stretch of depth, so two frames' jitters see depths more than 1% apart at the same pixel: the
// resolve must keep its history there all the same (review finding 2). Before the fix it took the current frame alone
// there, and the band under the horizon flickered by 45 levels a frame against 7 to 10 after it.
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check } from '../lifecycle/harness.ts';
import { backend, destroy } from './shared.ts';

const width = 640, height = 360, frames = 28;

/** Quads on the ground (y up), each [x0, z0, x1, z1] at height y. */
function quads(name: string, rects: readonly (readonly number[])[], y: number, material: number) {
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  for (const [x0, z0, x1, z1] of rects) {
    const n = positions.length / 3;
    positions.push(x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z1);
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  return buildMesh({ name, positions, normals, indices, material });
}

function content(): SceneContent {
  // White sleepers every metre to 400 m on a dark ground, and a red post that moves away to uncover the ground.
  const sleepers: number[][] = [];
  for (let z = -2; z > -400; z -= 1) sleepers.push([-60, z, 60, z - 0.35]);
  return {
    textures: [],
    meshes: [quads('ground', [[-60, 0, 60, -400]], 0, 0), quads('sleepers', sleepers, 0.004, 1),
      buildMesh({ name: 'post', positions: [-0.4, 0, 0, 0.4, 0, 0, 0.4, 2, 0, -0.4, 2, 0], indices: [0, 1, 2, 0, 2, 3], material: 2 })],
    materials: [{ unlit: true, baseColorFactor: [0.02, 0.03, 0.05, 1] }, { unlit: true, baseColorFactor: [1, 1, 1, 1] },
      { unlit: true, baseColorFactor: [1, 0, 0, 1] }],
    statics: [{ mesh: 0 }, { mesh: 1 }],
  } as SceneContent;
}

export async function horizon(): Promise<void> {
  const canvas = document.createElement('canvas'), probe = document.createElement('canvas');
  canvas.width = probe.width = width; canvas.height = probe.height = height;
  const read = probe.getContext('2d', { willReadFrequently: true, alpha: false })!;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.toneMapper = 'none';
    engine.post.dither = 0;
    engine.post.directOutput = false;
    const scene = await engine.createScene(content());
    const post = scene.spawn(2, { position: [0, 0, -6] });
    const camera = engine.createCamera(Math.PI / 3, 0.1);
    lookAt(camera, 0, 1.6, 0, 0, 0.6, -20);
    const views = await engine.prepareViews(scene, [{ camera, temporalScale: 1 }]);
    // The horizon's row: the camera looks down by atan(1 / 20) with a 60° field.
    const top = Math.round(height / 2 * (1 - (1 / 20) / Math.tan(Math.PI / 6)));
    const far = [top + 2, top + 40], near = [height - 60, height - 4];
    let previous: Uint8ClampedArray | null = null;
    const flicker = { far: 0, near: 0 }, counted = { far: 0, near: 0 };
    let trail = 0;
    for (let f = 0; f < frames; f++) {
      await new Promise(requestAnimationFrame);
      // The post leaves at frame 20: the ground it covered is new to the history and must take no trail of it.
      if (f === 20) scene.setPosition(post, 40, 0, -6);
      engine.frameViews(scene, views, f * 1000 / 60);
      read.drawImage(canvas, 0, 0);
      const pixels = read.getImageData(0, 0, width, height).data;
      // Frame to frame change of the converged, still image: under the horizon and, for scale, at the near edge.
      if (previous !== null && f >= 12 && f < 20) {
        for (const [band, [a, b]] of [['far', far], ['near', near]] as const) {
          for (let y = a; y < b; y++) {
            for (let x = 0; x < width; x++) {
              const i = (y * width + x) * 4;
              flicker[band] += Math.abs(pixels[i] - previous[i]) + Math.abs(pixels[i + 1] - previous[i + 1]);
              counted[band] += 2;
            }
          }
        }
      }
      // Where the post stood, the frame it left: red that stayed is a trail.
      if (f === 20) {
        const px = width / 2, row = Math.round(top + 25);
        for (let x = px - 8; x <= px + 8; x++) {
          const i = (row * width + x) * 4;
          trail = Math.max(trail, pixels[i] - Math.max(pixels[i + 1], pixels[i + 2]));
        }
      }
      previous = pixels;
    }
    const history = views.temporal(0)?.historyFrames ?? -1;
    // A validation error reaches the engine asynchronously, and the statistics take the count at the next frame: wait
    // for the device and draw again, twice, before reading it. The pixels are read above, while the canvas held them.
    for (let f = frames; f < frames + 2; f++) {
      await new Promise((r) => setTimeout(r, 100));
      engine.frameViews(scene, views, f * 1000 / 60);
    }
    const errors = engine.stats.gpuErrors, late = engine.stats.lateCompiles;
    const far1 = flicker.far / counted.far, near1 = flicker.near / counted.near;
    check('temporal view keeps history at the horizon', history > 0 && far1 < 20 && trail < 24 && errors === 0 && late === 0,
      { far: far1, near: near1, trail, history, errors, late });
    views.release();
  } finally { destroy(engine, canvas); }
}
