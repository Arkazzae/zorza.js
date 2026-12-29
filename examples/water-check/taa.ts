// Water under temporal antialiasing, from a still camera: a panel stands in front of the water and a red marker
// reflects in it. The water's depth hook runs as its own pass before the temporal resolve, so the resolve blends
// frames that already hold the water. Run after it, the hook would shade the resolved image with this frame's
// jittered depth, and the water's edges would change from frame to frame.
import { createEngine, lookAt } from '../../src/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';
import { W, H, panel } from '../weather-check/shared.ts';

const bed = buildMesh({ name: 'slope', material: 1,
  positions: [-4, 0.06, -1, 4, -1.14, -1, 4, -1.14, 8, -4, 0.06, 8],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

/** Largest channel difference of two RGBA pixels. */
function step(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number): number {
  return Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
}

export async function waterTaa(backend: 'webgpu' | 'webgl2'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  try {
    if (!engine.caps.taa) return;
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    engine.post.sharpen = 0;
    engine.post.taa = true; // its code loads while the scene is made
    // Flat, foamless water: nothing in the image moves with time.
    const pool = { bounds: [-4, -1, 4, 8] as const, waves: 0, refraction: 0, foam: 0, reflectance: 0.5, reach: 10 };
    const scene = await engine.createScene({
      textures: [], materials: [
        { unlit: true, color: [0.018, 0.202, 0.093] }, { unlit: true, color: [0.45, 0.45, 0.45] },
        { unlit: true, color: [1, 0, 0] }, { unlit: true, color: [0, 0, 1] },
      ],
      meshes: [panel('wall', 4, 3), bed, panel('red', 0.23, 0.23, 2), panel('blue', 0.32, 0.32, 3)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }, { mesh: 3, position: [0, 0.65, 2.5] },
        { mesh: 2, position: [1.5, 0.91, -0.99] }],
    });
    const water = (await createWaters(scene, [pool])).list[0];
    const camera = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    lookAt(camera, 0, 2.5, 5, 0, 0, 0.5);
    let time = 0, errors = 0, late = 0;
    const draw = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await new Promise(requestAnimationFrame);
        engine.frame(scene, camera, time += 17);
        errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      }
      return readCanvas(canvas);
    };
    for (const scale of [1, 0.5]) {
      engine.post.renderScale = scale;
      // References without the resolve: the water, and the same view with the water moved off screen.
      engine.post.taa = false;
      const still = await draw(3);
      water.bounds = [40, -1, 48, 8];
      const dry = await draw(2);
      water.bounds = [-4, -1, 4, 8];
      // The water's pixels: where it changes the image.
      const pixels: number[] = [];
      for (let i = 0; i < still.length; i += 4) if (step(still, dry, i) > 10) pixels.push(i);
      engine.post.taa = true;
      engine.cut();
      let image = await draw(24);
      const history = engine.stats.taa.historyFrames;
      // Over the next eight frames, the mean change of a water pixel from frame to frame: with the hook after the
      // resolve 1.09 and 0.88 levels at full scale, 3.50 and 2.59 at half (WebGPU and WebGL 2), against 0.16 and 0.11,
      // 1.03 and 0.45 in order. A raster pixel covers 1 / scale² output pixels.
      let change = 0;
      for (let f = 0; f < 8; f++) {
        const next = await draw(1);
        for (const i of pixels) change += step(next, image, i);
        image = next;
      }
      // The converged water against the reference: equal but for antialiased edges, 1 / scale output pixels wide.
      let off = 0;
      for (const i of pixels) off += step(image, still, i);
      const measured = { pixels: pixels.length, history, change: change / (8 * pixels.length), off: off / pixels.length };
      check('water under temporal antialiasing at ' + scale,
        pixels.length > 0.2 * W * H && history >= 20 && measured.change < 0.4 / scale ** 2 && measured.off < 3 / scale, measured);
    }
    // A validation error reaches the engine asynchronously, and the statistics take the count at the next frame: wait
    // for the device and draw again, twice, before reading it. The pixels are read above, while the canvas held them.
    for (let f = 0; f < 2; f++) {
      await new Promise((r) => setTimeout(r, 100));
      await draw(1);
    }
    check('water under temporal antialiasing: pipelines', errors === 0 && late === 0, { errors, late });
    scene.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}
