// The reflection march of the water, checked on its own scenes (called by main.ts after its runs).
// `images=1` adds the raw pixels of every image the page shows and of these cases to stats.images, for comparing builds.
import { createEngine, lookAt } from '../../src/index.ts';
import { createWaters, type Water } from '../../src/water/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, cpuContext, harness, readCanvas } from '../lifecycle/harness.ts';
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

/** The bed of main.ts: a ramp from `top` (just above the water) at the bank to 1.14 below it. */
function bed(top = 0.06) {
  return buildMesh({ name: 'slope', material: 1,
    positions: [-4, top, -1, 4, -1.14, -1, 4, -1.14, 8, -4, top, 8],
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
        { unlit: true, color: [1, 0.45, 0.05] }, { unlit: true, color: [0.45, 0.45, 0.45] },
        { unlit: true, color: [0.25, 0.12, 0.05] },
      ],
      meshes: [panel('bank', 4, 3), bed(), panel('trunk', 1.2, 0.15, 2)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }],
    });
    await createWaters(scene, [{ bounds: [-4, -1, 4, 8], waves: 0, refraction: 0, foam: 0, reflectance: 1 }]);
    const log = scene.add(2);
    const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
    lookAt(camera, 0, 3 * cosine, 5, 0, 0, 0.5);
    let time = 0, errors = 0;
    const shot = (y: number): Uint8ClampedArray => {
      log.position.set(0, y, 1.35);
      engine.frame(scene, camera, time += 17);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    const open = shot(100), covered = shot(1);
    errors += await settle(() => engine.frame(scene, camera, time += 17), engine);
    keep(tier + ' trunk open', open);
    keep(tier + ' trunk covered', covered);
    // The trunk covers columns 112 to 208 and rows 67 to 78. The bank's reflection on screen runs from the waterline
    // at row 60 to row 120, where the mirror rays reach the top of the screen and fade over its last eight rows; below
    // the trunk they cross rows 67 to 78.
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

// The perspective mirror scene of main.ts at the origin, 1 km and 10 km out along x and z. The water stops 0.5 short of
// the wall and the bed lies 0.25 or more below it, so no surface meets the water at a contact line or a grazing shore,
// where millimetre detail is finer than float32 positions resolve at 10 km. Waves and foam are off: their phase reads
// absolute positions. The shader must give the same image at all three within the raster's own rounding, which moves
// an edge by about 0.03 px at 10 km.
async function far(tier: 'low' | 'medium'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const camera = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    const shots: Uint8ClampedArray[][] = [];
    let time = 0, errors = 0;
    for (const offset of [0, 1000, 10000]) {
      const pool = { bounds: [offset - 4, offset - 0.5, offset + 4, offset + 8] as const, waves: 0, foam: 0,
        refraction: 0, reflectance: 1, reach: 10 };
      const scene = await engine.createScene({
        textures: [], materials: [
          { unlit: true, color: [0.018, 0.202, 0.093] }, { unlit: true, color: [0.45, 0.45, 0.45] },
          { unlit: true, color: [1, 0, 0] }, { unlit: true, color: [0, 0, 1] },
        ],
        meshes: [panel('wall', 4, 3), bed(-0.25), panel('red', 0.23, 0.23, 2), panel('blue', 0.32, 0.32, 3)],
        statics: [{ mesh: 0, position: [offset, 0, offset - 1] }, { mesh: 1, position: [offset, 0, offset] },
          { mesh: 2, position: [offset + 1.5, 0.91, offset - 0.99] }, { mesh: 3, position: [offset, 0.65, offset + 2.5] }],
      });
      const water = (await createWaters(scene, [pool])).list[0];
      lookAt(camera, offset, 2.5, offset + 5, offset, 0, offset + 0.5);
      const draw = () => { engine.frame(scene, camera, time += 17); errors += engine.stats.gpuErrors; };
      draw();
      const mirror = readCanvas(canvas);
      // The default optics: refraction, absorption and a weak reflection over the bed.
      water.height = 0; water.reach = 10; water.refraction = 0.65; water.reflectance = 0.0204;
      draw();
      const body = readCanvas(canvas);
      errors += await settle(draw, engine);
      keep(`${tier} far ${offset} mirror`, mirror);
      keep(`${tier} far ${offset} body`, body);
      shots.push([mirror, body]);
      scene.destroy();
    }
    for (const [n, label] of [[1, '1 km'], [2, '10 km']] as const) {
      for (const [k, kind] of [[0, 'mirror'], [1, 'body']] as const) {
        let moved = 0, largest = 0;
        const a = shots[0][k], b = shots[n][k];
        for (let i = 0; i < a.length; i += 4) {
          const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
          if (d > 2) moved++;
          largest = Math.max(largest, d);
        }
        // At most 1% of the pixels moved by more than 2 levels: edges of the raster and the hit test's own rounding.
        check(`${tier} ${kind} at ${label} equals the origin`, moved <= a.length / 400 && errors === 0, { moved, largest, errors });
      }
    }
  } finally { engine.destroy(); canvas.remove(); }
}

// `reach` is only how far the reflection looks. Two pairs that differ in nothing else must give the same image: the
// mirror scene of far() with every hit within 10 m, at reach 10 and 1000, and a bare bed under absorbing water with a
// black sky, which reflects nothing and shows only the light that the water lets through, at reach 0.05 and 1000.
async function reach(tier: 'low' | 'medium'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const camera = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    lookAt(camera, 0, 2.5, 5, 0, 0, 0.5);
    const materials = () => [
      { unlit: true, color: [0.018, 0.202, 0.093] }, { unlit: true, color: [0.45, 0.45, 0.45] },
      { unlit: true, color: [1, 0, 0] }, { unlit: true, color: [0, 0, 1] },
    ] as { unlit: boolean; color: [number, number, number] }[];
    let time = 0, errors = 0;
    const mirrorPool = { bounds: [-4, -0.5, 4, 8] as const, waves: 0, foam: 0, refraction: 0, reflectance: 1, reach: 10 };
    const barePool = { bounds: [-4, -1, 4, 8] as const, waves: 0, foam: 0, refraction: 0, reflectance: 0, reach: 0.05, sky: [0, 0, 0] as const };
    const mirror = await engine.createScene({
      textures: [], materials: materials(),
      meshes: [panel('wall', 4, 3), bed(-0.25), panel('red', 0.23, 0.23, 2), panel('blue', 0.32, 0.32, 3)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }, { mesh: 2, position: [1.5, 0.91, -0.99] },
        { mesh: 3, position: [0, 0.65, 2.5] }],
    });
    const bare = await engine.createScene({
      textures: [], materials: materials(), meshes: [bed(-0.25)], statics: [{ mesh: 0 }],
    });
    const mirrorWater = (await createWaters(mirror, [mirrorPool])).list[0];
    const bareWater = (await createWaters(bare, [barePool])).list[0];
    const shot = (scene: typeof mirror, water: Water, distance: number, reflectance: number): Uint8ClampedArray => {
      water.height = 0; water.reach = distance; water.refraction = 0; water.reflectance = reflectance;
      engine.frame(scene, camera, time += 17);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    const pairs = [
      ['mirror', shot(mirror, mirrorWater, 10, 1), shot(mirror, mirrorWater, 1000, 1)],
      ['body', shot(bare, bareWater, 0.05, 0), shot(bare, bareWater, 1000, 0)],
    ] as const;
    errors += await settle(() => engine.frame(bare, camera, time += 17), engine);
    // Red of the water over the bed; the rest of the view is the black clear colour.
    let darkest = 255, brightest = 0;
    const body = pairs[1][1];
    for (let i = 0; i < body.length; i += 4) {
      if (body[i] + body[i + 1] + body[i + 2] === 0) continue;
      darkest = Math.min(darkest, body[i]);
      brightest = Math.max(brightest, body[i]);
    }
    for (const [kind, near, distant] of pairs) {
      keep(`${tier} reach ${kind} near`, near);
      keep(`${tier} reach ${kind} distant`, distant);
      let moved = 0, largest = 0;
      for (let i = 0; i < near.length; i += 4) {
        const d = Math.max(Math.abs(near[i] - distant[i]), Math.abs(near[i + 1] - distant[i + 1]),
          Math.abs(near[i + 2] - distant[i + 2]));
        if (d > 2) moved++;
        largest = Math.max(largest, d);
      }
      // The body must show the absorption it compares: deeper water darker than shallow.
      const shows = kind === 'mirror' || brightest - darkest > 30;
      check(`${tier} reach leaves the ${kind} unchanged`, moved <= near.length / 4000 && shows && errors === 0,
        { moved, largest, darkest, brightest, errors });
    }
    mirror.destroy();
    bare.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

export async function march(): Promise<void> {
  if (query.has('images')) {
    // The images main.ts shows, in page order: single, bent and angled for medium, then for low.
    const shown = [...document.querySelectorAll('section canvas')] as HTMLCanvasElement[];
    shown.forEach((c, n) => keep(`shown ${n}`, cpuContext(c).getImageData(0, 0, c.width, c.height).data));
  }
  for (const tier of ['medium', 'low'] as const) await trunk(tier);
  for (const tier of ['medium', 'low'] as const) await far(tier);
  for (const tier of ['medium', 'low'] as const) await reach(tier);
  if (query.has('images')) harness.stats.images = images;
}
