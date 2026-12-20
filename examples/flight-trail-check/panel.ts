// ?panel=1 tests how much lag the receiving view adds to an already resolved portal.
// Four canvas tiles show the same frame. The first is a reference without a second
// resolve. The next two show a fixed panel and an instance. The last draws only the
// striped wall in front of the panel so we can check the receiver's own TAA in isolation.
import { createEngine, type MeshDesc } from '../../src/engine.ts';
import { backend, destroy, plane } from '../flight-check/shared.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';
import { expectViewFrame } from '../taa-check/view-history.ts';

export async function panelCheck(width: number, height: number, wall: MeshDesc): Promise<void> {
  const canvas = document.createElement('canvas'), source = 1, fixed = 2, spawned = 4, front = 8;
  canvas.width = width * 4;
  canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    Object.assign(engine.post, { directOutput: false, dither: 0, toneMapper: 'none', autoExposure: false });
    const scene = await engine.createScene({
      textures: [{ usage: 'color', target: { width, height } }],
      meshes: [wall, plane('shutter', 0.6, 2.4, 1), plane('panel', 4, 2.25, 2, 2 / height)],
      materials: [{ unlit: true, color: [0.5, 0.5, 0.5] }, { unlit: true, color: [1, 1, 1] }, { unlit: true, colorTexture: 0 }],
      statics: [{ mesh: 0, visibility: source }, { mesh: 2, visibility: fixed },
        { mesh: 0, visibility: front, position: [-7, 0, 1] }],
    }, { mergeStatics: false });
    const shutter = scene.add(1, { visibility: source });
    scene.add(2, { visibility: spawned });
    const camera = () => engine.createCamera({ projection: 'orthographic', position: [0, 0, 3], target: [0, 0, 0],
      height: 4.5, near: 0.1, far: 20 });
    const at = (tile: number) => ({ x: tile * width, y: 0, width, height });
    const views = await engine.prepareViews(scene, [
      { camera: camera(), mask: source, destination: 0, temporalScale: 1 },
      { camera: camera(), mask: fixed | front, rect: at(0) },
      { camera: camera(), mask: fixed | front, rect: at(1), temporalScale: 1 },
      { camera: camera(), mask: spawned | front, rect: at(2), temporalScale: 1 },
      { camera: camera(), mask: front, rect: at(3), temporalScale: 1 },
    ]);
    let moving = 0, still = 0, outside = 0, aa = 0, mismatch = 0, errors = 0, late = 0;
    let motionSamples = 0, stillSamples = 0, stimulus = 0;
    for (let frame = 0; frame < 88; frame++) {
      // The shutter sweeps six pixels a frame for sixteen frames and then disappears.
      const step = frame - 64, x = 136 + 6 * Math.max(0, step);
      shutter.position.set(step < 16 ? (x - width / 2) / 40 : 10, 0, 0.5);
      engine.frameViews(scene, views, frame * 1000 / 60);
      errors += engine.stats.gpuErrors;
      late += engine.stats.lateCompiles;
      for (let i = 0; i < 5; i++) expectViewFrame(views, i, frame + 1, i !== 1);
      if (step <= 0) continue;
      const rgba = readCanvas(canvas), stride = width * 4;
      const centre = rgba[(150 * canvas.width + (step < 16 ? x : 226)) * 4];
      if (step < 16 ? centre > 240 : centre < 180) stimulus++;
      for (let y = 4; y < height - 4; y++) for (let p = 4; p < width - 4; p++) {
        const i = (y * canvas.width + p) * 4;
        for (let c = i; c < i + 3; c++) {
          const a = rgba[c], b = rgba[c + stride], d = rgba[c + 2 * stride], control = rgba[c + 3 * stride];
          mismatch += Math.abs(b - d);
          if (p < 56) {
            outside += Math.abs(b - control);
            aa += Math.abs(a - control);
          }
          if (step < 16 && p >= x - 40 && p < x - 24) { moving += Math.abs(b - a); motionSamples++; }
          if (step >= 16 && p >= 202 && p < 250) { still += Math.abs(b - a); stillSamples++; }
        }
      }
    }
    check('panel and instance agree', mismatch === 0, { mismatch });
    check('the foreground keeps its own temporal filter', outside === 0 && aa > 0, { outside, aa });
    // Error in display steps against the same source, behind the trailing edge for
    // fifteen moving frames and over the shutter's last footprint for eight more.
    const motionMean = moving / motionSamples, stillMean = still / stillSamples;
    check('panel follows motion and recovery', stimulus === 23 && motionMean < 8 && stillMean < 6,
      { moving, still, motionMean, stillMean, stimulus });
    await new Promise(resolve => setTimeout(resolve, 80));
    engine.frameViews(scene, views, 88 * 1000 / 60);
    errors += engine.stats.gpuErrors;
    late += engine.stats.lateCompiles;
    check('panel backend and counters', engine.backend === backend && errors === 0 && late === 0, { errors, late });
    views.release();
    scene.destroy();
  } finally { destroy(engine, canvas); }
}
