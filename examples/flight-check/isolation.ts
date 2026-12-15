// Render the same perspective shot twice, once on its own and once after another camera has
// updated the shared transforms. Compare every RGBA pixel. The other camera cuts mid-sequence.
import { createEngine, lookAt } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { backend, bytes, destroy, plane } from './shared.ts';

export async function isolation(): Promise<void> {
  const width = 256, height = 144;
  const canvas = document.createElement('canvas'), probe = document.createElement('canvas');
  canvas.width = width * 2; canvas.height = height;
  probe.width = width; probe.height = height;
  const read = probe.getContext('2d', { willReadFrequently: true })!;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend, transparent: true });
  try {
    engine.post.toneMapper = 'none';
    engine.post.dither = 0;
    const scene = await engine.createScene({
      meshes: [plane('near', 0.3, 0.35), plane('far', 1, 0.22, 1)],
      materials: [{ unlit: true, baseColorFactor: [1, 0, 0, 1] }, { unlit: true, baseColorFactor: [0, 1, 0, 1] }],
    });
    const mover = scene.spawn(0);
    scene.spawn(1, { position: [0, 0, -0.5] });
    const left = { camera: engine.createCamera(), temporalScale: 1, rect: { x: 0, y: 0, width, height } };
    const right = { camera: engine.createCamera(), temporalScale: 1, rect: { x: width, y: 0, width, height } };
    lookAt(right.camera, 1, 1, 3, 0, 0, 0);
    let delta = 0, clear = 0, solid = 0, partial = 0, age = 0, otherAge = 0;
    const reference: Uint8ClampedArray[] = [];
    const retained: number[] = [];
    for (const paired of [false, true]) {
      const views = await engine.prepareViews(scene, paired ? [right, left] : [left]);
      for (let frame = 0; frame < 8; frame++) {
        await new Promise(requestAnimationFrame);
        const x = frame * 0.12 - 0.4;
        lookAt(left.camera, -x * 0.5, 0.2, 3, 0, 0, 0);
        scene.setPosition(mover, x, 0, 0.2);
        if (paired && frame === 5) views.cut(0);
        engine.frameViews(scene, views, (frame + (paired ? 8 : 0)) * 1000 / 60);
        read.clearRect(0, 0, width, height);
        read.drawImage(canvas, 0, 0);
        const pixels = read.getImageData(0, 0, width, height).data;
        if (!paired) reference.push(pixels);
        else {
          const ref = reference[frame];
          for (let i = 0; i < pixels.length; i++) {
            delta = Math.max(delta, Math.abs(pixels[i] - ref[i]));
            if ((i & 3) === 3) {
              if (pixels[i] === 0) clear++;
              else if (pixels[i] === 255) solid++;
              else partial++;
            }
          }
        }
      }
      if (paired) {
        age = views.temporal(1)!.historyFrames;
        otherAge = views.temporal(0)!.historyFrames;
      }
      views.release();
      retained.push(bytes(engine));
    }
    check('isolated and interleaved perspective RGBA', delta === 0 && Math.min(clear, solid, partial) > 0 && age === 7 && otherAge === 2,
      { delta, clear, solid, partial, age, otherAge });
    check('interleaved teardown', retained[0] === retained[1] && !engine.stats.gpuErrors && !engine.stats.lateCompiles,
      { first: retained[0], second: retained[1], errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  } finally { destroy(engine, canvas); }
}
