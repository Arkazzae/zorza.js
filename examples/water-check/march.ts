// The reflection march of createWaterScreen, checked on its own scenes (called by main.ts after its runs).
// `images=1` adds the raw pixels of every image the page shows and of these cases to stats.images, for comparing builds.
import { createEngine, createWaterScreen, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, harness, readCanvas } from '../lifecycle/harness.ts';
import { W, H, panel, ppm } from '../weather-check/shared.ts';

const query = new URLSearchParams(location.search);
const backend = query.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const cosine = Math.sqrt(3) / 2;
const images: Record<string, string> = {};

function keep(name: string, pixels: Uint8ClampedArray): void {
  if (!query.has('images')) return;
  let text = '';
  for (let i = 0; i < pixels.length; i += 8192) text += String.fromCharCode(...pixels.subarray(i, i + 8192));
  images[name] = btoa(text);
}

/**
 * GPU errors of the frames drawn so far: a validation error arrives asynchronously and the statistics take it at a
 * later frame, so draw twice more, 100 ms apart, after the pixels were read.
 */
async function settle(draw: () => void, engine: { stats: { gpuErrors: number } }): Promise<number> {
  let errors = 0;
  for (let k = 0; k < 2; k++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    draw();
    errors += engine.stats.gpuErrors;
  }
  return errors;
}

/** The bed of main.ts: a ramp from just above the water at the bank to 1.14 below it. */
function bed(x = 0, z = 0) {
  return buildMesh({ name: 'slope', material: 1,
    positions: [-4 + x, 0.06, -1 + z, 4 + x, -1.14, -1 + z, 4 + x, -1.14, 8 + z, -4 + x, 0.06, 8 + z],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
}

// A trunk floats 1 m over the water, nearer the camera than an orange bank. In this orthographic view the mirror rays
// of the water below the trunk on screen run straight up the screen and pass behind the trunk on their way to the
// bank, so they must carry on past it. Counted: water pixels that show the sky where the same scene without the trunk
// shows the bank.
async function trunk(tier: 'low' | 'medium'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const scene = await engine.createScene({
      textures: [], materials: [
        { unlit: true, baseColorFactor: [1, 0.45, 0.05, 1] }, { unlit: true, baseColorFactor: [0.45, 0.45, 0.45, 1] },
        { unlit: true, baseColorFactor: [0.25, 0.12, 0.05, 1] },
      ],
      meshes: [panel('bank', 4, 3), bed(), panel('trunk', 1.2, 0.15, 2)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }],
    }, await createWaterScreen({ bounds: [-4, -1, 4, 8], slope: 0, refraction: 0, foam: 0, reflectance: 1 }));
    const log = scene.spawn(2);
    const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
    lookAt(camera, 0, 3 * cosine, 5, 0, 0, 0.5);
    let time = 0, errors = 0;
    const shot = (y: number): Uint8ClampedArray => {
      scene.setPosition(log, 0, y, 1.35);
      engine.frame(scene, camera, time += 17);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    const open = shot(100), covered = shot(1);
    errors += await settle(() => engine.frame(scene, camera, time += 17), engine);
    keep(tier + ' trunk open', open);
    keep(tier + ' trunk covered', covered);
    // The trunk covers columns 112 to 208 and rows 67 to 78. The bank's reflection on screen runs from the waterline
    // at row 60 to row 110, where the mirror rays reach the top of the screen; below the trunk they cross rows 67 to 78.
    const sky = (p: Uint8ClampedArray, i: number) => p[i + 2] > 200 && p[i] < 190;
    const bank = (p: Uint8ClampedArray, i: number) => p[i] > 240 && p[i + 2] < 100;
    let region = 0, open1 = 0, gaps = 0, wood = 0;
    for (let row = 82; row < 101; row++) for (let col = 118; col < 202; col++) {
      const i = (row * W + col) * 4;
      region++;
      if (bank(open, i)) open1++;
      if (bank(open, i) && sky(covered, i)) gaps++;
    }
    for (let col = 118; col < 202; col++) {
      const i = (72 * W + col) * 4;
      if (covered[i] < 160 && covered[i + 2] < 90) wood++;
    }
    check(`${tier} march continues behind a foreground trunk`, open1 === region && wood > 80 && gaps === 0 && errors === 0,
      { region, bank: open1, wood, gaps, errors });
    scene.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

export async function march(): Promise<void> {
  if (query.has('images')) {
    // The images main.ts shows, in page order: single, bent and angled for medium, then for low.
    const shown = [...document.querySelectorAll('section canvas')] as HTMLCanvasElement[];
    shown.forEach((c, n) => keep(`shown ${n}`, c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data));
  }
  for (const tier of ['medium', 'low'] as const) await trunk(tier);
  if (query.has('images')) harness.stats.images = images;
}
