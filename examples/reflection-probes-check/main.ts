// zorzajs/reflection-probes on both backends: a mirror floor that only the probes light (envIntensity 0, no lamps), seen
// at 45 degrees. Every probe's environment has one colour a cube face, so the colour of a pixel says which box it read,
// which wall of it the mirrored ray met and, where boxes overlap, in what shares. The expected colours are worked out
// here from the rule in the guide, not from the engine.
//   node tools/build.ts && node tools/shot.ts --page examples/reflection-probes-check/index.html [--url-params backend=webgl2]
//   --url-params cost=1 measures the GPU time of the worst cases at 1920 x 1080 instead.
import { plane } from '../../src/asset/geometry.ts';
import { createEngine, type Engine, type Environment, type Scene, type SceneInput, type SceneOptions } from '../../src/engine.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createCubeCapture } from '../../src/render/cube-capture.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { screenReflections } from '../../src/screen-effects/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Vec = [number, number, number];
/** Faces +X −X +Y −Y +Z −Z. */
type Faces = readonly Vec[];
const HALL: Faces = [[0.6, 0.1, 0.1], [0.1, 0.6, 0.1], [0.1, 0.1, 0.6], [0.3, 0.3, 0.3], [0.6, 0.6, 0.1], [0.6, 0.1, 0.6]];
const YARD: Faces = [[0.1, 0.6, 0.6], [0.5, 0.3, 0.1], [0.05, 0.5, 0.2], [0.3, 0.3, 0.3], [0.2, 0.2, 0.7], [0.7, 0.4, 0.4]];

const W = 640, H = 320, PX = 40;
const S = Math.SQRT1_2;
/** From the floor towards where the camera's rays go after the mirror. */
const REFLECTED: Vec = [0, S, -S];

interface Room { centre: Vec; half: Vec; fade: number; weight: number; faces: Faces; turn: number; contentTurn: number }

const smooth = (t: number): number => { const u = Math.max(0, Math.min(1, t)); return u * u * (3 - 2 * u); };
/** `v` turned about +Y by `angle`. */
const turned = (v: Vec, angle: number): Vec => [Math.cos(angle) * v[0] + Math.sin(angle) * v[2], v[1], -Math.sin(angle) * v[0] + Math.cos(angle) * v[2]];

/** The mirrored light at the floor point (x, 0, z): the guide's rule, smallest box first. */
function expected(rooms: readonly Room[], x: number, z: number): Vec {
  const sorted = [...rooms].sort((a, b) => a.half[0] * a.half[1] * a.half[2] - b.half[0] * b.half[1] * b.half[2]);
  let left = 1, covered = 0;
  const sum: Vec = [0, 0, 0];
  for (const room of sorted) {
    const local = turned([x - room.centre[0], -room.centre[1], z - room.centre[2]], -room.turn);
    const inside = Math.min(...room.half.map((h, i) => h - Math.abs(local[i])));
    if (inside <= 0 || left <= 0) continue;
    const amount = room.weight * smooth(inside / room.fade), share = left * amount;
    const ray = turned(REFLECTED, -room.turn);
    const t = Math.min(...ray.map((r, i) => (Math.abs(r) < 1e-6 ? Infinity : ((r > 0 ? room.half[i] : -room.half[i]) - local[i]) / r)));
    // The hit as seen from the centre; the light is held in the box's axes as they were when it was filled.
    const seen = turned(ray.map((r, i) => local[i] + r * t) as Vec, room.contentTurn);
    const axis = [0, 1, 2].reduce((a, b) => (Math.abs(seen[b]) > Math.abs(seen[a]) ? b : a));
    const colour = room.faces[axis * 2 + (seen[axis] < 0 ? 1 : 0)];
    for (let k = 0; k < 3; k++) sum[k] += share * colour[k];
    left -= share;
    covered += amount;
  }
  const scale = left < 1 ? Math.min(1, covered) / (1 - left) : 0;
  return [sum[0] * scale, sum[1] * scale, sum[2] * scale];
}

const environment = (engine: Engine, faces: Faces): Promise<Environment> => {
  const images = faces.map((colour) => ({ width: 64, height: 64, data: Float32Array.from({ length: 64 * 64 * 3 }, (_, i) => colour[i % 3]) }));
  return engine.createEnvironment({ faces: images as never }, { size: 128 });
};

const floor = (width: number, depth: number, roughness: number): SceneInput => ({
  meshes: { floor: plane(width, depth) }, materials: { mirror: { color: [1, 1, 1], metallic: 1, roughness } },
  statics: [{ mesh: 'floor', materials: ['mirror'], rotation: [-S, 0, 0, S] }],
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

async function scene(engine: Engine, input: SceneInput, options?: SceneOptions): Promise<Scene> {
  const made = await engine.createScene(input, options);
  made.envIntensity = 0;
  made.clearColor.fill(0);
  return made;
}

const addRoom = (probes: Awaited<ReturnType<typeof createReflectionProbes>>, room: Room, light: Environment) => probes.add({
  position: room.centre, rotation: [0, Math.sin(room.turn / 2), 0, Math.cos(room.turn / 2)],
  size: [room.half[0] * 2, room.half[1] * 2, room.half[2] * 2], fade: room.fade, weight: room.weight, environment: light,
});

async function pictures(): Promise<void> {
  const { engine, canvas } = await open(W, H);
  const camera = engine.createCamera({ projection: 'orthographic', height: H / PX, near: 0.1, far: 60, position: [0, 12, 12], target: [0, 0, 0] });
  const world = await scene(engine, floor(16, 8, 0));
  const hallLight = await environment(engine, HALL), yardLight = await environment(engine, YARD);
  const probes = await createReflectionProbes(world, { max: 8, size: 128 });
  // Two rooms that overlap by their fade width, centred on x −5 and x 0, and a turned one on the right.
  const hall: Room = { centre: [-5, 1, 0], half: [2.75, 2, 2], fade: 0.5, weight: 1, faces: HALL, turn: 0, contentTurn: 0 };
  const yard: Room = { centre: [0, 1, 0], half: [2.75, 2, 2], fade: 0.5, weight: 1, faces: YARD, turn: 0, contentTurn: 0 };
  const side: Room = { centre: [5.5, 1, 0], half: [2, 2, 2], fade: 0.5, weight: 1, faces: HALL, turn: Math.PI / 2, contentTurn: Math.PI / 2 };
  const rooms = [hall, yard, side];
  const handles = [addRoom(probes, hall, hallLight), addRoom(probes, yard, yardLight), addRoom(probes, side, hallLight)];

  let now = 0, errors = 0;
  let pixels: Uint8ClampedArray = new Uint8ClampedArray();
  const draw = (): void => {
    engine.frame(world, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    pixels = readCanvas(canvas);
  };
  const linear = (v: number): number => (v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  /** Linear RGB of the pixel that shows the floor point (x, 0, z). */
  const at = (x: number, z: number): Vec => {
    const i = (Math.round(H / 2 + z * S * PX) * W + Math.round(W / 2 + x * PX)) * 4;
    return [linear(pixels[i]), linear(pixels[i + 1]), linear(pixels[i + 2])];
  };
  const show = (p: number[]): string => p.map((v) => v.toFixed(3)).join(' ');
  draw();
  draw();

  // The mirror's own reflectance at this angle, from one pixel: every other pixel has the same.
  const reference = expected(rooms, -5, -1), measured = at(-5, -1);
  const gain = measured.reduce((a, v) => a + v, 0) / reference.reduce((a, v) => a + v, 0);
  check('a metal mirror returns nearly all of the light', gain > 0.85 && gain < 1.05, { gain, pixel: show(measured) });
  const same = (name: string, x: number, z: number, by = 0.035): void => {
    const seen = at(x, z), want = expected(rooms, x, z).map((v) => v * gain);
    check(name, seen.every((v, i) => Math.abs(v - want[i]) <= by), { pixel: show(seen), expected: show(want) });
  };
  same('the ray from the back of a room meets its far wall', -5, -1);
  same('the ray from the front of the same room meets its ceiling', -5, 1.4);
  same('the other room shows its own walls', 0.6, -1);
  same('and its own ceiling', 0.6, 1.4);
  same('the doorway blends the two rooms by the stated shares, far wall', -2.5, -1, 0.05);
  same('the doorway blends the two rooms, ceiling', -2.5, 1.4, 0.05);
  same('a turned box is corrected to its own walls', 5.5, -0.8);
  check('outside every box, with no environment light, nothing is reflected', at(-7.9, 0).every((v) => v < 0.005), { pixel: show(at(-7.9, 0)) });
  check('a box fades from nothing at its face', at(-7.72, 0).every((v) => v < 0.06), { pixel: show(at(-7.72, 0)) });

  // Live changes.
  handles[2].rotation = [0, 0, 0, 1];
  side.turn = 0;
  draw();
  same('a box turned back takes its light round with it', 5.5, -0.8);
  handles[1].weight = 0.5;
  yard.weight = 0.5;
  draw();
  same('a weight leaves the rest to the environment, which is dark here', 0.6, 1.4);
  handles[1].weight = 1;
  yard.weight = 1;
  handles[1].replace(hallLight);
  yard.faces = HALL;
  draw();
  same('a probe filled again shows the new light', 0.6, -1);
  handles[0].position = [-5, 1, 40];
  hall.centre = [-5, 1, 40];
  draw();
  check('a moved box leaves its place', at(-5.5, 0).every((v) => v < 0.005), { pixel: show(at(-5.5, 0)) });
  handles[0].remove();
  rooms.splice(0, 1);
  draw();
  same('a removed box leaves the point to the other', -2.5, 1.4, 0.05);

  // A probe filled from a cube capture: the capture sees nothing but the clear colour.
  const capture = await createCubeCapture(engine, { position: [0, 1, 0], size: 64 });
  await capture.attach(world);
  world.clearColor.set([0.5, 0.2, 0.4]);
  capture.update();
  world.clearColor.fill(0);
  handles[2].replace(capture.environment);
  draw();
  const captured = at(5.5, 0), want = [0.5, 0.2, 0.4].map((v) => v * gain);
  check('a probe takes a cube capture', captured.every((v, i) => Math.abs(v - want[i]) < 0.05), { pixel: show(captured), expected: show(want) });

  // The environment takes what no box does.
  world.envIntensity = 1;
  draw();
  const outside = at(-7.9, 0);
  check('outside every box the environment is reflected as before', outside.reduce((a, v) => a + v, 0) > 0.05, { pixel: show(outside) });
  world.envIntensity = 0;
  probes.intensity = 0.5;
  draw();
  const scaled = at(0.6, -1), full = expected(rooms, 0.6, -1);
  check('intensity scales the probes', Math.abs(scaled[0] - full[0] * gain * 0.5) < 0.035, { pixel: show(scaled) });
  check('no GPU errors and no late compiles', errors === 0 && engine.stats.lateCompiles === 0, { errors, late: engine.stats.lateCompiles });

  // Roughness reads a blurrier level: at 1 the floor no longer shows one wall's colour.
  const rough = await scene(engine, floor(16, 8, 1));
  const roughProbes = await createReflectionProbes(rough, { max: 1, size: 128 });
  addRoom(roughProbes, { ...hall, centre: [0, 1, 0], half: [8, 2, 4] }, hallLight);
  engine.frame(rough, camera, now += 1000 / 60);
  engine.frame(rough, camera, now += 1000 / 60);
  pixels = readCanvas(canvas);
  const blurred = at(0, -1);
  check('a rough floor reads a blurred mix of the walls', Math.min(...blurred) > 0.04 && Math.max(...blurred) - Math.min(...blurred) < 0.3, { pixel: show(blurred) });

  // A black lacquered floor: what it shows comes from the coat and the base's thin specular layer, in the room's colours.
  const coated = await scene(engine, { ...floor(16, 8, 0), materials: { mirror: { color: [0, 0, 0], roughness: 0, clearcoat: { strength: 1, roughness: 0 } } } });
  const coatProbes = await createReflectionProbes(coated, { max: 1, size: 128 });
  const lacquer: Room = { ...hall, centre: [-5, 1, 0] };
  addRoom(coatProbes, lacquer, hallLight);
  engine.frame(coated, camera, now += 1000 / 60);
  engine.frame(coated, camera, now += 1000 / 60);
  pixels = readCanvas(canvas);

  const lacquered = at(-5, -1), wall = expected([lacquer], -5, -1);
  const share = (v: Vec, i: number): number => v[i] / (v[0] + v[1] + v[2]);
  check('the coat of a black floor reflects the same room', lacquered[0] > 0.02 && [0, 1, 2].every((i) => Math.abs(share(lacquered, i) - share(wall, i)) < 0.05),
    { pixel: show(lacquered), room: show(wall) });

  // One scene with probe boxes, decals and reflection probes: all three at once.
  const boxes = probeBoxes({ maxBoxes: 1, maxProbes: 8, boxes: [{
    id: 'hall', position: [-5, 1, 0], size: [5.5, 4, 4], probes: [2, 2, 2], fade: 0.5, irradiance: new Float32Array(8 * 18),
  }] });
  const marked = await scene(engine, floor(16, 8, 0), { irradianceGrid: boxes });
  const marks = await createDecals(marked, { materials: [{ name: 'soot', color: [0, 0, 0, 1], roughness: 1 }], textureSize: 4 });
  const markedProbes = await createReflectionProbes(marked, { max: 1, size: 128 });
  addRoom(markedProbes, lacquer, hallLight);
  marks.add({ material: 'soot', position: [-5, 0, -1], normal: [0, 1, 0], size: [1.2, 1.2, 0.5] });
  engine.frame(marked, camera, now += 1000 / 60);
  engine.frame(marked, camera, now += 1000 / 60);
  pixels = readCanvas(canvas);
  const sooted = at(-5, -1), beside = at(-5, 1.4), mirrored = expected([lacquer], -5, 1.4).map((v) => v * gain);
  check('a decal marks a floor that reflects the probes', sooted.every((v) => v < 0.08), { pixel: show(sooted) });
  check('beside it the probes show, with probe boxes in the scene too', beside.every((v, i) => Math.abs(v - mirrored[i]) < 0.04),
    { pixel: show(beside), expected: show(mirrored) });
  check('no GPU errors and no late compiles with all three', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, { errors: engine.stats.gpuErrors });

  // Screen-space reflections (WebGPU): where the ray finds a surface on screen, it takes the place of the probe's light,
  // and where it finds none, the probe's light stays, not the sky's.
  if (backend === 'webgpu') {
    const mirrorFloor = floor(16, 8, 0);
    const walled = await scene(engine, {
      meshes: { ...mirrorFloor.meshes, wall: plane(2, 1.5) },
      materials: { ...mirrorFloor.materials, red: { color: [0.9, 0.05, 0.05], unlit: true } },
      statics: [...mirrorFloor.statics!, { mesh: 'wall', materials: ['red'], position: [-5, 0.75, -1.5] }],
    }, { screen: screenReflections({ resolution: 1 }) });
    walled.envIntensity = 1;
    const walledProbes = await createReflectionProbes(walled, { max: 1, size: 128 });
    addRoom(walledProbes, lacquer, hallLight);
    for (let i = 0; i < 3; i++) engine.frame(walled, camera, now += 1000 / 60);
    pixels = readCanvas(canvas);
    const hit = at(-5, -0.8), missed = at(-3.2, -0.8), room = expected([lacquer], -3.2, -0.8).map((v) => v * gain);
    check('a screen-space hit takes the place of the probe\'s light', hit[0] > 0.7 && hit[1] < 0.15 && hit[2] < 0.15, { pixel: show(hit) });
    check('a ray that leaves the screen keeps the probe\'s colour', missed.every((v, i) => Math.abs(v - room[i]) < 0.04), { pixel: show(missed), expected: show(room) });
    check('no GPU errors with screen-space reflections', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, { errors: engine.stats.gpuErrors });
  }

  // The rooms again, for the picture.
  draw();
}

/** GPU time of a frame at 1920 x 1080 with a mirror floor over the whole canvas, for each way a pixel can walk the boxes. */
async function cost(): Promise<void> {
  const { engine } = await open(1920, 1080);
  const camera = engine.createCamera({ projection: 'orthographic', height: 9, near: 0.1, far: 60, position: [0, 12, 12], target: [0, 0, 0] });
  const light = await environment(engine, HALL);
  const room = (i: number, over: Partial<Room> = {}): Room =>
    ({ centre: [0, 1, 0], half: [10 + i * 0.01, 2, 8], fade: 0.5, weight: 1, faces: HALL, turn: 0, contentTurn: 0, ...over });
  // `count` rooms side by side over the floor, each overlapping its neighbours by the fade.
  const level = (columns: number, rows: number): Room[] => Array.from({ length: columns * rows }, (_, i) => room(0, {
    centre: [((i % columns) + 0.5) * (16 / columns) - 8, 1, (((i / columns) | 0) + 0.5) * (12.8 / rows) - 6.4],
    half: [8 / columns + 0.25, 2, 6.4 / rows + 0.25],
  }));
  // The cells a box covers list it, eight at most, so the levels use cells about the size of a room.
  const cases: [string, Room[] | null, number][] = [
    ['no probes', null, 4],
    ['1 probe', [room(0)], 40],
    ['8 probes, a room each', level(4, 2), 4],
    ['32 probes, a room each', level(8, 4), 2],
    ['doorway of two', [room(0, { fade: 50 }), room(1)], 40],
    ['8 around the pixel (worst)', Array.from({ length: 8 }, (_, i) => room(i, { fade: 100 })), 40],
  ];
  const made: [string, Scene][] = [];
  for (const [name, rooms, cellSize] of cases) {
    const world = await scene(engine, floor(20, 16, 0));
    if (rooms !== null) {
      const probes = await createReflectionProbes(world, { max: rooms.length, size: 256, cellSize });
      for (const r of rooms) addRoom(probes, r, light);
    }
    made.push([name, world]);
  }
  const samples = new Map<string, number[]>(cases.map(([name]) => [name, []]));
  const windows = new Map<string, Span[]>(cases.map(([name]) => [name, []]));
  let now = 0;
  // Two rounds, several frames to each refresh: a GPU that idles lowers its clock.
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
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }
  }
  const timed: Record<string, number> = {};
  for (const [name, taken] of samples) {
    taken.sort((a, b) => a - b);
    timed[name] = taken.length ? Math.round(taken[taken.length >> 1] * 1000) / 1000 : -1;
    check(`${name}: timed`, taken.length > 20, { ms: timed[name], samples: taken.length });
  }
  harness.stats.gpuFrameMs = timed;
  harness.stats.rows = cases.map(([name]) => ({ name, ms: timed[name], samples: samples.get(name)!.length, windows: windows.get(name) }));

  // Filling rooms as a level does at its start: one capture moved from room to room, its environment copied into each
  // probe. Wall clock, to the pixels of the frame after the last fill being readable.
  const [, world] = made[1];
  const canvas = document.querySelector('canvas')!;
  const probes = await createReflectionProbes(await scene(engine, floor(20, 16, 0)), { max: 30, size: 128 });
  const capture = await createCubeCapture(engine, { position: [0, 1, 0], size: 128 });
  await capture.attach(world);
  capture.update();
  const handles = level(6, 5).map((r) => addRoom(probes, r, capture.environment));
  engine.frame(world, camera, now += 1000 / 60);
  readCanvas(canvas);
  const fill = (name: string, each: (i: number) => void): void => {
    const start = performance.now();
    for (let i = 0; i < handles.length; i++) each(i);
    engine.frame(world, camera, now += 1000 / 60);
    readCanvas(canvas);
    harness.stats[name] = Math.round((performance.now() - start) / handles.length * 100) / 100;
  };
  fill('msPerProbeFilled', (i) => { handles[i].replace(capture.environment); });
  fill('msPerCaptureAndFill', (i) => { capture.update(); handles[i].replace(capture.environment); });
}

async function main(): Promise<void> {
  await (params.get('cost') ? cost() : pictures());
  harness.stats.measured = checks.map((c) => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch((error) => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
