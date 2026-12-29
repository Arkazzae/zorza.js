// zorzajs/probe-boxes on both backends: a white wall that only the boxes light (envIntensity 0, no lamps), seen head on.
// Every box holds one colour in all lobes unless said otherwise, so a pixel's linear value is that colour times a factor
// the wall has everywhere, and shares between boxes can be read off the picture.
//   node tools/build.ts && node tools/shot.ts --page examples/probe-boxes-check/index.html [--url-params backend=webgl2]
//   --url-params cost=1 measures the GPU time of the worst cases at 1920 x 1080 instead.
import { plane } from '../../src/asset/geometry.ts';
import { createEngine, type Engine, type Scene, type SceneInput, type SceneOptions } from '../../src/engine.ts';
import { probeBoxes, type ProbeBoxDesc } from '../../src/render/probe-boxes.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Rgb = readonly [number, number, number];
const RED: Rgb = [0.5, 0.05, 0.05], GREEN: Rgb = [0.05, 0.5, 0.05], BLUE: Rgb = [0.05, 0.05, 0.5];

/** Lobes of one colour; `lobe` gives one of the six (+X −X +Y −Y +Z −Z) a colour of its own. */
function colored(probes: number, color: Rgb, lobe = -1, other: Rgb = color): Float32Array {
  return Float32Array.from({ length: probes * 18 }, (_, i) => (((i / 3) | 0) % 6 === lobe ? other : color)[i % 3]);
}

function box(x: number, y: number, width: number, color: Rgb, over: Partial<ProbeBoxDesc> = {}): ProbeBoxDesc {
  return { position: [x, y, 0], size: [width, 1.4, 4], probes: [3, 2, 2], fade: 0.5, irradiance: colored(12, color), ...over };
}

const wall = (width: number, height: number): SceneInput => ({
  meshes: { wall: plane(width, height) }, materials: { white: { color: [1, 1, 1], metallic: 0, roughness: 1 } },
  statics: [{ mesh: 'wall', materials: ['white'] }],
});

async function open(width: number, height: number): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, toneMapper: 'none', autoExposure: false, taa: false });
  return { engine, canvas };
}

async function scene(engine: Engine, input: SceneInput, options: SceneOptions): Promise<Scene> {
  const made = await engine.createScene(input, options);
  made.envIntensity = 0;
  made.clearColor.fill(0);
  return made;
}

async function pictures(): Promise<void> {
  const W = 640, H = 320, PX = 40;
  const { engine, canvas } = await open(W, H);
  const camera = engine.createCamera({ projection: 'orthographic', height: H / PX, near: 0.1, far: 30, position: [0, 0, 9], target: [0, 0, 0] });
  // A quarter turn about +Y: the wall's normal (+Z) is the box's −X, and the box's depth lies along world X.
  const quarter: [number, number, number, number] = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
  const rooms = probeBoxes({
    maxBoxes: 16, maxProbes: 256, boxes: [
      // Two rooms that overlap by their fade width, and two that only touch.
      { id: 'a', ...box(-5.375, 2.5, 3.25, RED) }, { id: 'b', ...box(-2.625, 2.5, 3.25, GREEN) },
      { id: 'c', ...box(2.5, 2.5, 3, RED) }, { id: 'd', ...box(5.5, 2.5, 3, GREEN) },
      { id: 'hall', ...box(-4, 0, 6, GREEN) },
      { id: 'alcove', ...box(-4, 0, 2, RED, { size: [2, 1.4, 3] }) },
      { id: 'turned', ...box(3, 0, 3, RED, { rotation: quarter, size: [4, 1.4, 3], irradiance: colored(12, RED, 1, BLUE) }) },
      { id: 'lift', ...box(-40, -2.5, 3, BLUE) },
    ],
  });
  const world = await scene(engine, wall(16, 8), { irradianceGrid: rooms });
  let now = 0, errors = 0;
  let pixels: Uint8ClampedArray = new Uint8ClampedArray();
  const draw = (): void => {
    engine.frame(world, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    pixels = readCanvas(canvas);
  };
  const linear = (v: number): number => (v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  /** Linear RGB of the pixel at a world point of the wall. */
  const at = (x: number, y: number): number[] => {
    const i = (Math.round(H / 2 - y * PX) * W + Math.round(W / 2 + x * PX)) * 4;
    return [linear(pixels[i]), linear(pixels[i + 1]), linear(pixels[i + 2])];
  };
  const seen = (p: number[]): string => p.map(v => v.toFixed(3)).join(' ');
  const near = (a: number[], b: number[], by = 0.012): boolean => a.every((v, i) => Math.abs(v - b[i]) <= by);
  draw();
  draw();

  const red = at(-5.5, 2.5), green = at(-2.5, 2.5), whole = red[0] + red[1];
  check('each room shows its own colour', red[0] > 0.3 && red[1] < 0.1 && green[1] > 0.3 && green[0] < 0.1, { red: seen(red), green: seen(green) });
  check('outside every box nothing is added', near(at(-7.7, 1.2), [0, 0, 0], 0.001), { pixel: seen(at(-7.7, 1.2)) });
  check('a box fades from 0 at its outer face', near(at(-6.99, 2.5), [0, 0, 0], 0.02), { pixel: seen(at(-6.99, 2.5)) });
  /** The least and largest of red + green along the wall between two points, as parts of one room's. */
  const seam = (from: number, to: number): { least: number; most: number; step: number } => {
    let least = Infinity, most = 0, step = 0, last = -1;
    for (let x = from; x <= to; x += 1 / PX) {
      const p = at(x, 2.5), sum = (p[0] + p[1]) / whole;
      least = Math.min(least, sum); most = Math.max(most, sum);
      if (last >= 0) step = Math.max(step, Math.abs(p[0] - last) / red[0]);
      last = p[0];
    }
    return { least, most, step };
  };
  const overlapping = seam(-5.5, -2.5), touching = seam(2.5, 5.5);
  check('overlapping boxes change softly with no seam', overlapping.least > 0.94 && overlapping.most < 1.06 && overlapping.step < 0.1, overlapping);
  // The overlap runs from x −4.25 to −3.75. Room a comes first (equal volumes, earlier slot) and takes its weight, room b
  // that part of the rest; the two are then brought back to a whole. The pixel's centre lies half a pixel right of −4.
  const smooth = (t: number): number => t * t * (3 - 2 * t);
  const x = -4 + 0.5 / PX, a = smooth((-3.75 - x) / 0.5), b = (1 - a) * smooth((x + 4.25) / 0.5);
  const shared = red.map((v, i) => (a * v + b * green[i]) / (a + b));
  const middle = at(-4, 2.5);
  check('both rooms share the middle of the doorway by the stated rule', near(middle, shared), { pixel: seen(middle), expected: seen(shared) });
  check('boxes that only touch leave a dark line, as the guide says', touching.least < 0.1, touching);
  check('the smallest box around a point wins', near(at(-4, 0), red) && near(at(-6, 0), green), { alcove: seen(at(-4, 0)), hall: seen(at(-6, 0)) });
  const turned = at(3, 0);
  check('a turned box reads its own lobes', near(turned, [red[2], red[1], red[0]]), { pixel: seen(turned) });
  check('its turn also turns its sides', turned[2] > 0.3 && near(at(5.2, 0), [0, 0, 0], 0.001), { inside: seen(turned), beyond: seen(at(5.2, 0)) });
  const caps = () => world.irradianceGridCaps!;
  check('the caps count the boxes', caps().supported && caps().boxes === 8 && caps().crowdedCells === 0, { boxes: caps().boxes ?? -1, probes: caps().probes });

  check('a box that is away lights nothing', near(at(-4, -2.5), [0, 0, 0], 0.001), { pixel: seen(at(-4, -2.5)) });
  world.updateIrradianceGrid({ boxId: 'lift', position: [-4, -2.5, 0] });
  draw();
  check('a moved box takes its light with it', near(at(-4, -2.5), [red[2], red[1], red[0]]), { pixel: seen(at(-4, -2.5)) });
  world.updateIrradianceGrid({ boxId: 'alcove', box: null });
  draw();
  check('a removed box leaves the point to the next one', near(at(-4, 0), green), { pixel: seen(at(-4, 0)) });
  world.updateIrradianceGrid({ boxId: 'cellar', box: { position: [3, -2.5, 0], size: [3, 1.4, 4], probes: [3, 2, 2], fade: 0.5, weight: 0 } });
  world.updateIrradianceGrid({ boxId: 'cellar', firstProbe: 0, irradiance: colored(6, GREEN) });
  world.updateIrradianceGrid({ boxId: 'cellar', firstProbe: 6, irradiance: colored(6, GREEN) });
  draw();
  check('a box filled in ranges stays dark at weight 0', near(at(3, -2.5), [0, 0, 0], 0.001), { pixel: seen(at(3, -2.5)) });
  world.updateIrradianceGrid({ boxId: 'cellar', weight: 1 });
  draw();
  check('and shows when its weight is raised', near(at(3, -2.5), green), { pixel: seen(at(3, -2.5)) });
  check('no GPU errors and no late compiles', errors === 0 && engine.stats.lateCompiles === 0, { errors, late: engine.stats.lateCompiles });
  harness.stats.seams = { overlapping, touching };
}

/** GPU time of a frame at 1920 x 1080 with a wall over the whole canvas, for each way a pixel can walk the cells. */
async function cost(): Promise<void> {
  const { engine } = await open(1920, 1080);
  const camera = engine.createCamera({ projection: 'orthographic', height: 9, near: 0.1, far: 30, position: [0, 0, 9], target: [0, 0, 0] });
  const visibility = new Float32Array(12 * 12).fill(0.5);
  const whole = (i: number, over: Partial<ProbeBoxDesc> = {}): ProbeBoxDesc & { id: string } => ({
    id: `box${i}`, position: [0, 0, 0], size: [20 + i * 0.01, 12, 4], probes: [3, 2, 2], fade: 0.5,
    irradiance: colored(12, RED), visibility, maxRayDistance: 40, ...over,
  });
  const set = (boxes: (ProbeBoxDesc & { id: string })[]): SceneOptions => ({ irradianceGrid: probeBoxes({ maxBoxes: 8, maxProbes: 96, cellSize: 40, boxes }) });
  const eight = (over: Partial<ProbeBoxDesc>) => Array.from({ length: 8 }, (_, i) => whole(i, over));
  const cases: [string, SceneOptions][] = [
    ['no grid', {}],
    ['one plain grid', { irradianceGrid: { bounds: { min: [-10, -6, -2], max: [10, 6, 2] }, size: [3, 2, 2], irradiance: colored(12, RED), visibility, maxRayDistance: 40 } }],
    ['boxes, outside every box', set([whole(0, { position: [500, 0, 0] })])],
    ['boxes, inside one', set([whole(0)])],
    ['boxes, doorway of two', set([whole(0, { fade: 50 }), whole(1)])],
    ['8 in the cell, all missed', set(eight({ position: [0, 0, 8] }))],
    ['8 around the pixel (worst)', set(eight({ fade: 100 }))],
  ];
  const made: [string, Scene][] = [];
  for (const [name, options] of cases) made.push([name, await scene(engine, wall(16, 9), options)]);
  const samples = new Map<string, number[]>(cases.map(([name]) => [name, []]));
  const windows = new Map<string, Span[]>(cases.map(([name]) => [name, []]));
  let now = 0;
  // Two rounds over the cases, and several frames to each refresh: a GPU that idles between frames lowers its clock and
  // a light case then reads slower than a heavy one.
  for (let round = 0; round < 2; round++) {
    for (const [name, world] of made) {
      let last = engine.stats.gpuSamples;
      const count = span(windows.get(name)!);
      // At least 60 refreshes, and counted frames for half of ROW_MS in each of the two rounds.
      for (let refresh = 0, long = false; refresh < 60 || !long; refresh++) {
        for (let k = 0; k < 12; k++) {
          engine.frame(world, camera, now += 1000 / 60);
          const { gpuSamples, gpuMs } = engine.stats;
          if (refresh > 20) long = count() >= ROW_MS / 2;
          if (refresh > 20 && gpuSamples !== last) samples.get(name)!.push(gpuMs.total);
          last = gpuSamples;
        }
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    }
  }
  const measured: Record<string, number> = {};
  for (const [name, taken] of samples) {
    taken.sort((a, b) => a - b);
    measured[name] = taken.length ? Math.round(taken[taken.length >> 1] * 1000) / 1000 : -1;
    check(`${name}: timed`, taken.length > 20, { ms: measured[name], samples: taken.length });
  }
  harness.stats.gpuFrameMs = measured;
  harness.stats.rows = cases.map(([name]) => ({ name, ms: measured[name], samples: samples.get(name)!.length, windows: windows.get(name) }));
}

async function main(): Promise<void> {
  await (params.get('cost') ? cost() : pictures());
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
