// VolumeDesc.localLightShadows on both backends: a box of haze, a pillar across its whole depth and a spot, then a point
// light, seen side on by an orthographic camera. Surfaces are unlit black, so every lit pixel is scattered light.
// The haze behind the pillar is held against the same scene without the pillar; the option off, a light without a view
// and a tier without shadow maps must give the picture without the option byte for byte; glass and volumeFade see the
// same wedge; and a moving spot measures how many frames the temporal filter trails the wedge. The sun's shadow, which a
// march of 40 steps reads every fifth step, is held against the share of the ray that slabs above the box leave lit.
//   node tools/build.ts && node tools/shot.ts --page examples/volume-shadow-check/index.html [--url-params backend=webgl2]
import { box, plane } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type LightDesc, type Scene, type SceneContent, type Tier, type VolumeDesc } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** 80 pixels to the metre: the camera shows 6 by 4 metres around the origin. */
const W = 480, H = 320, PER_METRE = 80;
type Pixels = Uint8ClampedArray;

/** Mean red over a rectangle of the plane z = 0, in metres. */
function mean(pixels: Pixels, x0: number, x1: number, y0: number, y1: number): number {
  let sum = 0, n = 0;
  for (let y = Math.round(H / 2 - y1 * PER_METRE); y < H / 2 - y0 * PER_METRE; y++) {
    for (let x = Math.round(W / 2 + x0 * PER_METRE); x < W / 2 + x1 * PER_METRE; x++) {
      sum += pixels[(y * W + x) * 4];
      n++;
    }
  }
  return Math.round(sum / n * 100) / 100;
}

type Window = readonly [number, number, number, number];

// The spot stands at x = -2.8 on the axis; the pillar's top is the origin, so the line from the lamp over it is y = 0.
const SPOT: LightDesc = { kind: 'spot', position: [-2.8, 0, 0], direction: [1, 0, 0], color: [1, 1, 1], intensity: 60,
  range: 7, innerAngle: 0.14, outerAngle: 0.2, castShadows: true };
/** Behind the pillar and below its top: in the spot's wedge. */
const SPOT_WEDGE: Window = [1, 2, -0.3, -0.12];
/** Behind the pillar but above its top, and in front of the pillar: the beam as it is. */
const SPOT_OPEN: Window = [1, 2, 0.12, 0.3], SPOT_BEFORE: Window = [-1.4, -0.6, -0.2, -0.08];
// The point light hangs above and before the pillar: the line over its top falls 0.5 per metre.
const POINT: LightDesc = { kind: 'point', position: [-2, 1, 0], color: [1, 1, 1], intensity: 30, range: 7, castShadows: true };
const POINT_WEDGE: Window = [0.6, 1.4, -1.5, -1], POINT_OPEN: Window = [0.6, 1.4, 0.2, 0.7];

interface Case {
  readonly light: LightDesc;
  readonly pillar?: boolean;
  /** undefined: the volume does not name the option. */
  readonly shadows?: boolean;
  readonly front?: 'glass' | 'fade';
}

const pillarBox = box(0.3, 2, 4.4), pane = plane(6, 4);
const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });

async function scene(engine: Engine, { light, pillar = true, shadows, front }: Case): Promise<Scene> {
  const content: SceneContent = {
    meshes: [geometry('pillar', pillarBox), geometry('pane', pane)],
    materials: [
      { name: 'black', unlit: true, color: [0, 0, 0] },
      front === 'glass'
        ? { name: 'front', roughness: 0, ior: 1.01, glass: { transmission: 1 } }
        : { name: 'front', unlit: true, color: [0, 0, 0], alpha: 0.2, alphaMode: 'blend', volumeFade: true },
    ],
    statics: [
      // Without the pillar it stands outside the box and the picture, so both scenes draw the same kinds of work.
      { mesh: 0, materials: [0], position: pillar ? [0, -1, 0] : [0, -40, 0] },
      ...(front === undefined ? [] : [{ mesh: 1, materials: [1], position: [0, 0, 2.5] }]),
    ],
    lights: [light],
  };
  const volume: VolumeDesc = {
    size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), position: [0, 0, 0], halfSize: [3.5, 2.2, 2],
    medium: { scattering: [1, 1, 1], extinction: 0.12 }, localLights: true, localLightSteps: 48, glass: front === 'glass',
    ...(shadows === undefined ? {} : { localLightShadows: shadows }),
  };
  const result = await engine.createScene(content, { volumes: [volume] });
  result.clearColor.fill(0);
  result.envIntensity = 0;
  return result;
}

async function open(tier: Tier) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, toneMapper: 'none', autoExposure: false, taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 30, position: [0, 0, 9], target: [0, 0, 0] });
  let now = 0, errors = 0;
  const draw = (s: Scene): Pixels => {
    engine.frame(s, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    return readCanvas(canvas);
  };
  return {
    engine, draw, errors: () => errors,
    /** Two frames of a fresh scene without temporal history, and its volume capabilities. */
    async picture(c: Case) {
      const s = await scene(engine, c);
      draw(s);
      const pixels = draw(s), caps = s.volumeCaps;
      s.destroy();
      return { pixels, caps };
    },
    close(): void { engine.destroy(); canvas.remove(); },
  };
}

async function wedge(world: Awaited<ReturnType<typeof open>>, name: string, light: LightDesc, hidden: Window, beside: readonly Window[], front?: Case['front']): Promise<void> {
  const at = async (c: Partial<Case>) => (await world.picture({ light, front, ...c })).pixels;
  const bare = await at({ pillar: false, shadows: true }), on = await at({ shadows: true }), off = await at({});
  const measured = { withoutPillar: mean(bare, ...hidden), shadowed: mean(on, ...hidden), optionOff: mean(off, ...hidden) };
  check(`${name}: the haze behind the pillar is dark, and lit without the option`,
    measured.withoutPillar > 12 && measured.shadowed < measured.withoutPillar * 0.15 && Math.abs(measured.optionOff - measured.withoutPillar) < 2, measured);
  for (const [i, w] of beside.entries()) {
    check(`${name}: open haze ${i + 1} is as without the pillar`, mean(bare, ...w) > 12 && Math.abs(mean(on, ...w) - mean(bare, ...w)) < 2,
      { withoutPillar: mean(bare, ...w), shadowed: mean(on, ...w) });
  }
}

async function still(tier: Tier): Promise<void> {
  const world = await open(tier);
  try {
    const off = await world.picture({ light: SPOT }), explicit = await world.picture({ light: SPOT, shadows: false });
    const same = diffImages(off.pixels, explicit.pixels, W);
    check(`${tier}: the option false is the option unnamed`, same.pixels === 0, same);
    const on = await world.picture({ light: SPOT, shadows: true });
    check(`${tier}: volumeCaps says whether local lights cast in volumes`, on.caps?.localLightShadows === (tier !== 'low'), { caps: on.caps?.localLightShadows === true });
    if (tier === 'low') {
      const unchanged = diffImages(off.pixels, on.pixels, W);
      check('low: without shadow maps the option changes nothing and nothing fails', unchanged.pixels === 0, unchanged);
    } else {
      await wedge(world, `${tier} spot`, SPOT, SPOT_WEDGE, [SPOT_OPEN, SPOT_BEFORE]);
      await wedge(world, `${tier} point`, POINT, POINT_WEDGE, [POINT_OPEN]);
      const plain: LightDesc = { ...SPOT, castShadows: false };
      const a = await world.picture({ light: plain }), b = await world.picture({ light: plain, shadows: true });
      const unviewed = diffImages(a.pixels, b.pixels, W);
      check(`${tier}: a light without a shadow view is as it was`, unviewed.pixels === 0, unviewed);
    }
    check(`${tier}: no GPU errors`, world.errors() === 0, { errors: world.errors() });
  } finally { world.close(); }
}

/**
 * The sun's shadow read in a march of 40 steps, which reads it every fifth step: plates above the box shade, along each
 * view ray, steps 1.25 to 4.25 of every five. 0.4 of the ray is lit. Reads held from fixed places missed every plate.
 */
async function sunSlabs(tier: Tier): Promise<void> {
  const world = await open(tier);
  try {
    const at = async (plates: boolean): Promise<number> => {
      const content: SceneContent = {
        meshes: [geometry('plate', box(8, 0.05, 0.3))],
        materials: [{ name: 'black', unlit: true, color: [0, 0, 0] }],
        statics: Array.from({ length: 8 }, (_, k) => ({ mesh: 0, materials: [0], position: [0, plates ? 3 : -40, 2 - 0.1 * (5 * k + 2.75)] })),
        lights: [{ kind: 'directional', direction: [0, -1, 0], intensity: 10, castShadows: true }],
      };
      const volume: VolumeDesc = {
        // Forty texels along the view: the march takes all 40 steps.
        size: { width: 4, height: 4, depth: 40 }, density: new Uint8Array(640).fill(255), position: [0, 0, 0],
        halfSize: [3.5, 2.2, 2], medium: { scattering: [1, 1, 1], extinction: 0.12 }, receiveShadows: true,
      };
      const s = await world.engine.createScene(content, { volumes: [volume] });
      s.clearColor.fill(0);
      s.envIntensity = 0;
      world.draw(s);
      const pixels = world.draw(s);
      s.destroy();
      // The mean in linear light: the scattered share is what the steps add up.
      let sum = 0, n = 0;
      for (let y = H / 4; y < H * 3 / 4; y++) for (let x = W / 4; x < W * 3 / 4; x++) {
        const v = pixels[(y * W + x) * 4] / 255;
        sum += v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        n++;
      }
      return sum / n;
    };
    const clear = await at(false), shaded = await at(true), lit = Math.round(shaded / clear * 1000) / 1000;
    check(`${tier}: the sun's shadow between two reads still shades the medium`, clear > 0.05 && lit > 0.3 && lit < 0.5 && world.errors() === 0,
      { open: Math.round(clear * 1000) / 1000, litShare: lit, errors: world.errors() });
  } finally { world.close(); }
}

async function through(): Promise<void> {
  const world = await open('high');
  try {
    const caps = (await world.picture({ light: SPOT, shadows: true, front: 'glass' })).caps;
    check('the pane carries the volume', caps?.glass === true && caps.fade !== undefined, { glass: caps?.glass === true });
    for (const front of ['glass', 'fade'] as const) await wedge(world, `through ${front}`, SPOT, SPOT_WEDGE, [SPOT_OPEN], front);
    check('glass and fade: no GPU errors', world.errors() === 0, { errors: world.errors() });
  } finally { world.close(); }
}

/** Behind the pillar, where the wedge's edge passes as the lamp climbs from 0 to 0.3 m: dark at 0, lit at the top. */
const EDGE: Window = [1.6, 2, -0.14, -0.04];
const STEPS = 30, CLIMB = 0.3;
/** The control: the upper rim of the beam itself, in open haze, which brightens as the lamp climbs without the option. */
const RIM: Window = [1.6, 2, 0.72, 0.86];

const place = (s: Scene, step: number): void => { s.lights[0].position.set(-2.8, step * CLIMB / STEPS, 0); };

/** A window's mean with the lamp held at each step, without temporal history: what a frame should show. */
async function stillCurve(window: Window, shadows: boolean): Promise<readonly number[]> {
  const world = await open('high');
  try {
    const s = await scene(world.engine, { light: SPOT, shadows });
    const curve: number[] = [];
    for (let step = 0; step <= STEPS; step++) {
      place(s, step);
      world.draw(s);
      curve.push(mean(world.draw(s), ...window));
    }
    s.destroy();
    return curve;
  } finally { world.close(); }
}

/** The step of the still curve that shows `value`, between steps by linear interpolation. */
function stepOf(curve: readonly number[], value: number): number {
  for (let i = 1; i < curve.length; i++) {
    if (value <= curve[i]) return i - 1 + Math.max(0, value - curve[i - 1]) / Math.max(1e-6, curve[i] - curve[i - 1]);
  }
  return curve.length - 1;
}

/**
 * With temporal antialiasing on: the lamp climbs one step a frame, then descends, and each frame's edge window is read
 * back as a step of the still curve. The difference from the lamp's own step is how far the wedge trails, in frames.
 * Then the lamp jumps back to the top, and the picture is compared with the one it settles to.
 */
async function lag(curve: readonly number[], window: Window, shadows: boolean) {
  const world = await open('high');
  try {
    world.engine.post.taa = true;
    const s = await scene(world.engine, { light: SPOT, shadows });
    const hold = (step: number, frames: number): Pixels => {
      place(s, step);
      let pixels = world.draw(s);
      for (let i = 1; i < frames; i++) pixels = world.draw(s);
      return pixels;
    };
    const run = (from: number, to: number): number[] => {
      hold(from, 80);
      const trail: number[] = [];
      for (let i = 1; i <= STEPS; i++) {
        const step = from + Math.sign(to - from) * i;
        const seen = stepOf(curve, mean(hold(step, 1), ...window));
        // Only where the window changes with the lamp: at both ends of the curve it is flat and tells no time.
        const share = (curve[step] - curve[0]) / (curve[STEPS] - curve[0]);
        if (share > 0.1 && share < 0.9) trail.push(Math.round((step - seen) * Math.sign(to - from) * 100) / 100);
      }
      return trail;
    };
    const up = run(0, STEPS), down = run(STEPS, 0);
    hold(0, 80);
    place(s, STEPS);
    const after: Pixels[] = [];
    for (let i = 0; i < 24; i++) after.push(world.draw(s));
    const settled = hold(STEPS, 80);
    const differing = after.map(pixels => diffImages(pixels, settled, W, 8).pixels);
    s.destroy();
    return { up, down, differing };
  } finally { world.close(); }
}

async function main(): Promise<void> {
  await still('high');
  await still('medium');
  await still('low');
  await sunSlabs('high');
  await sunSlabs('medium');
  await through();
  const trail = await lag(await stillCurve(EDGE, true), EDGE, true);
  const control = await lag(await stillCurve(RIM, false), RIM, false);
  const worst = (frames: readonly number[]): number => Math.max(...frames);
  const average = (frames: readonly number[]): number => Math.round(frames.reduce((a, b) => a + b, 0) / frames.length * 100) / 100;
  const lagged = [...trail.up, ...trail.down], rim = [...control.up, ...control.down];
  check('a climbing and a descending spot: the wedge trails by under 3 frames on average and under 5 at worst',
    lagged.length > 10 && average(lagged) < 3 && worst(lagged) < 5,
    { measuredFrames: lagged.length, average: average(lagged), worst: worst(lagged) });
  check('the same filter on the rim of the beam without the option', rim.length > 10,
    { measuredFrames: rim.length, average: average(rim), worst: worst(rim) });
  check('a jumping spot: under 0.4 % of the pixels are unsettled after 4 frames and under 0.02 % after 16',
    trail.differing[3] < W * H * 0.004 && Math.max(...trail.differing.slice(15)) < W * H * 0.0002,
    { frame1: trail.differing[0], frame2: trail.differing[1], frame4: trail.differing[3], frame8: trail.differing[7], frame16: trail.differing[15] });
  harness.stats.lag = { wedge: trail, rim: control };
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  harness.stats.backend = backend;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
