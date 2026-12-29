// A moving point (red) and a narrow spot (blue) cross an eight-metre column of constant density.
// Compare the tier's cadence and 24 local light samples against 64, keeping the density and sunlight
// samples fixed. Also integrate a pair of interior rays independently on the CPU.
// Run node tools/gpu-pass.ts --only volume-light-check --frames 3 after building.
import { createEngine, type Scene, type VolumeDesc } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { toSrgbByte } from '../volume-check/reference.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 300, H = 200, sigma = 0.16, inner = 0.12, outer = 0.235;
const positions = [0.55, 0.25, -0.2, -0.55];
type Pixels = Uint8ClampedArray;

// Orthographic ray at y = 0. The left reference crosses the point at a 40 cm offset. The right
// reference passes 1.35 m along the spotlight's axis. Integrate homogeneous single scattering.
function reference(spot: boolean, z: number): number {
  const ds = 8 / 1024, r = spot ? 3 : 1.15, x = spot ? 1.35 : 0.4;
  let sum = 0;
  for (let n = 0; n < 1024; n++) {
    const t = (n + 0.5) * ds, d2 = x * x + (4 - t - z) ** 2;
    if (d2 >= r * r) continue;
    const cone = spot ? Math.min(1, Math.max(0, (x / Math.sqrt(d2) - Math.cos(outer)) / (Math.cos(inner) - Math.cos(outer)))) : 1;
    const falloff = 1 - (d2 / (r * r)) ** 2;
    sum += Math.exp(-sigma * t) * (falloff * cone) ** 2 / d2;
  }
  return toSrgbByte(sum * (spot ? 25 : 2.2) * sigma * ds / (4 * Math.PI));
}

function measure(spot: boolean, images: Pixels[], high: Pixels[]) {
  let total = 0, samples = 0, worstRay = 0;
  for (const [k, image] of images.entries()) {
    // Stay clear of the point singularity and measure each source independently.
    const channel = spot ? 2 : 0;
    for (let y = -14; y <= 14; y++) for (let x = spot ? 40 : -75; x <= (spot ? 95 : -25); x++) {
      if (!spot && Math.hypot(x + 50, y) < 12) continue;
      const i = ((H / 2 + y) * W + W / 2 + x) * 4 + channel;
      total += Math.abs(image[i] - high[k][i]);
      samples++;
    }
    const ray = ((H / 2) * W + W / 2 + (spot ? 67 : -70)) * 4 + channel;
    worstRay = Math.max(worstRay, Math.abs(reference(spot, positions[k]) - image[ray]));
  }
  return { mean: total / samples, worstRay };
}

async function run(tier: 'medium' | 'low'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 20,
    position: [0, 0, 6], target: [0, 0, 0] });
  const label = tier === 'low' ? 'quarter' : 'half';
  try {
    engine.post.dither = 0;
    engine.post.toneMapper = 'none';
    engine.post.taa = true;
    const field: VolumeDesc = { size: { width: 7, height: 5, depth: 3 }, density: new Uint8Array(105).fill(255),
      position: [0, 0, 0], halfSize: [2.4, 1.8, 4], medium: { scattering: [1, 1, 1], extinction: sigma },
      receiveShadows: true, localLights: true };
    async function scene(localLightSteps?: number): Promise<Scene> {
      const result = await engine.createScene({ meshes: [], lights: [
        { kind: 'point', position: [-1, 0, 0], color: [1, 0, 0], intensity: 2.2, range: 1.15, layer: 1 },
        { kind: 'spot', position: [0, 0, 0], direction: [1, 0, 0], color: [0, 0, 1], intensity: 25, range: 3,
          innerAngle: inner, outerAngle: outer, layer: 1 },
        { kind: 'directional', direction: [0, -1, 0], color: [0, 1, 0], intensity: 3, castShadows: true },
      ] }, { volumes: [{ ...field, localLightSteps }], lightCulling: 'clustered' });
      result.lightCulling = 'flat'; // Reserve a cluster grid up front for the later WebGPU comparison.
      result.clearColor.fill(0); result.envIntensity = 0;
      return result;
    }
    const baseline = await scene(), budget = await scene(24), high = await scene(64);
    engine.post.taa = false;
    let now = 0, errors = 0, late = 0;
    function frame(s: Scene, z: number): Pixels {
      s.lights[0].position.set(-1, 0, z);
      s.lights[1].position.set(0, 0, z);
      engine.frame(s, camera, now += 17);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      return readCanvas(canvas);
    }
    const runs = [baseline, budget, high];
    const images: Pixels[][] = [[], [], []], times: number[][] = [[], [], []];
    for (const s of runs) frame(s, 0);
    for (const z of positions) for (const [i, s] of runs.entries()) {
      const start = performance.now();
      images[i].push(frame(s, z));
      times[i].push(performance.now() - start);
    }
    // Includes readback, not a GPU timestamp.
    harness.stats[label + 'FrameAndReadbackMs'] = times;
    for (const spot of [false, true]) {
      const stock = measure(spot, images[0], images[2]), candidate = measure(spot, images[1], images[2]);
      const control = measure(spot, images[2], images[2]);
      check(label + (spot ? ' spot' : ' point'), candidate.mean < stock.mean * 0.5 && candidate.worstRay < 20 && control.worstRay < 12,
        { tierError: stock.mean, sampledError: candidate.mean, rayError: candidate.worstRay, referenceRayError: control.worstRay });
    }
    // Keep the measurements above on the tier's normal post path. Isolate sun radiance here. During
    // upscaling CAS divides all three channels by 1 + max(rgb), so a red flash changes green too.
    const sharpen = engine.post.sharpen;
    engine.post.sharpen = 0;
    const first = frame(baseline, positions[0]), sampled = frame(budget, positions[0]);
    let green = 0, sunDiff = 0;
    for (let i = 1; i < first.length; i += 4) {
      green = Math.max(green, first[i]);
      sunDiff = Math.max(sunDiff, Math.abs(first[i] - sampled[i]));
    }
    check(label + ' unchanged sun', green > 20 && sunDiff === 0, { green, sunDiff });
    engine.post.sharpen = sharpen;
    baseline.setLayerIntensity(1, 0);
    budget.setLayerIntensity(1, 0);
    const sun = diffImages(frame(baseline, positions[0]), frame(budget, positions[0]), W);
    check(label + ' sun alone with stock post', sun.pixels === 0, sun);
    budget.setLayerIntensity(1, 1);
    budget.lightCulling = 'clustered';
    const clusters = diffImages(frame(budget, positions[0]), images[1][0], W);
    check(label + ' clustered and flat', clusters.pixels === 0 && (backend === 'webgl2' || engine.stats.clustered === 1),
      { ...clusters, clustered: engine.stats.clustered });
    engine.post.taa = true;
    engine.cut();
    for (const z of positions) frame(budget, z);
    const history = engine.stats.taa.historyFrames;
    budget.setLayerIntensity(1, 0);
    const dark = frame(budget, 0);
    let trail = 0;
    for (let i = 0; i < dark.length; i += 4) trail = Math.max(trail, dark[i], dark[i + 2]);
    check(label + ' lights off after motion', history > 0 && trail === 0, { history, trail });
    check(label + ' backend and pipelines', engine.backend === backend && errors === 0 && late === 0, { backend: engine.backend, errors, late });
    for (const s of runs) s.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

/** VolumeDesc.lightMask: a masked light leaves the medium as a light whose layer is off does, at load and live. */
async function masks(tier: 'medium' | 'low'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { dither: 0, toneMapper: 'none', taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 20,
    position: [0, 0, 6], target: [0, 0, 0] });
  const label = (tier === 'low' ? 'quarter' : 'half') + ' lightMask';
  const POINT = 1, SPOT = 2, SUN = 4;
  try {
    let now = 0, errors = 0, late = 0;
    const frame = (s: Scene): Pixels => {
      engine.frame(s, camera, now += 17);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      return readCanvas(canvas);
    };
    const scene = async (volume: Partial<VolumeDesc>): Promise<Scene> => {
      const result = await engine.createScene({ meshes: [], lights: [
        { kind: 'point', position: [-1, 0, 0], color: [1, 0, 0], intensity: 2.2, range: 1.15, layer: 1, channels: POINT },
        { kind: 'spot', position: [0, 0, 0], direction: [1, 0, 0], color: [0, 0, 1], intensity: 25, range: 3,
          innerAngle: inner, outerAngle: outer, layer: 2, channels: SPOT },
        { kind: 'directional', direction: [0, -1, 0], color: [0, 1, 0], intensity: 3, layer: 3, channels: SUN },
      ] }, { volumes: [{ size: { width: 7, height: 5, depth: 3 }, density: new Uint8Array(105).fill(255),
        position: [0, 0, 0], halfSize: [2.4, 1.8, 4], medium: { scattering: [1, 1, 1], extinction: sigma }, ...volume }] });
      result.clearColor.fill(0); result.envIntensity = 0;
      return result;
    };
    const lit = await scene({ localLights: true });
    const all = frame(lit);
    /** The picture of the unmasked scene with the lights outside `mask` switched off. */
    const without = (mask: number): Pixels => {
      for (const [i, bit] of [POINT, SPOT, SUN].entries()) lit.setLayerIntensity(i + 1, mask & bit ? 1 : 0);
      return frame(lit);
    };
    const differs = (a: Pixels, b: Pixels): number => diffImages(a, b, W).pixels;
    const loaded = await scene({ localLights: true, lightMask: SPOT | SUN });
    const atLoad = differs(frame(loaded), without(SPOT | SUN));
    loaded.destroy();
    const live = await scene({ localLights: true, lightMask: 0xffffffff });
    const same = differs(frame(live), all);
    const changed: number[] = [], seen: number[] = [];
    for (const mask of [POINT | SPOT, POINT | SUN, SPOT, 0]) {
      live.volumes[0].lightMask = mask;
      changed.push(differs(frame(live), without(mask)));
      seen.push(differs(frame(live), all));
    }
    check(`${label}: point, spot and sun by channel`, atLoad === 0 && same === 0 && changed.every(n => n === 0) && seen.every(n => n > 500),
      { atLoad, everyChannel: same, live: changed.join(), againstAll: seen.join() });
    // A box without local lights needs nothing at load for the sun.
    const sunOnly = await scene({});
    const shining = frame(sunOnly);
    sunOnly.volumes[0].lightMask = POINT;
    const dark = frame(sunOnly);
    let green = 0, left = 0;
    for (let i = 1; i < dark.length; i += 4) { green = Math.max(green, shining[i]); left = Math.max(left, dark[i]); }
    check(`${label}: the sun of a box without local lights`, green > 20 && left === 0, { green, left });
    check(`${label}: no errors or late compiles`, errors === 0 && late === 0, { errors, late });
    for (const s of [lit, live, sunOnly]) s.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

/**
 * VolumeDesc.nearFade: an emissive box from 4 to 8 m before an orthographic eye, extinction 0, so the picture is the
 * emission times the metres of medium in linear light. A smooth start from 5 to 7 m leaves 1 + 1 of the 4 metres.
 */
async function near(tier: 'medium' | 'low'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { dither: 0, toneMapper: 'none', taa: false, sharpen: 0, bloom: 0, autoExposure: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 20,
    position: [0, 0, 6], target: [0, 0, 0] });
  const label = (tier === 'low' ? 'quarter' : 'half') + ' nearFade';
  try {
    let now = 0, errors = 0, late = 0;
    /** The mean linear red at the middle. */
    const frame = (s: Scene): number => {
      engine.frame(s, camera, now += 17);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      const pixels = readCanvas(canvas);
      let sum = 0, n = 0;
      for (let y = H / 4; y < H * 3 / 4; y++) for (let x = W / 4; x < W * 3 / 4; x++) {
        const v = pixels[(y * W + x) * 4] / 255;
        sum += v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        n++;
      }
      return Math.round(sum / n * 1000) / 1000;
    };
    const scene = async (nearFade?: [number, number]): Promise<Scene> => {
      const result = await engine.createScene({ meshes: [] }, { volumes: [{ size: { width: 4, height: 4, depth: 40 },
        density: new Uint8Array(640).fill(255), position: [0, 0, 0], halfSize: [3.5, 2.2, 2],
        medium: { scattering: [0, 0, 0], extinction: 0, emission: [0.1, 0.1, 0.1] }, ...(nearFade ? { nearFade } : {}) }] });
      result.clearColor.fill(0);
      return result;
    };
    const plain = await scene(), faded = await scene([5, 7]);
    const whole = frame(plain), half = frame(faded);
    faded.volumes[0].nearFade = null;
    const off = frame(faded);
    faded.volumes[0].nearFade = [0, 1];
    const passed = frame(faded);
    faded.volumes[0].nearFade = [8.5, 9];
    const beyond = frame(faded);
    check(`${label}: metres of medium before the eye`, whole > 0.3 && Math.abs(half / whole - 0.5) < 0.04 && Math.abs(off - whole) < 0.005
      && Math.abs(passed - whole) < 0.005 && beyond === 0 && errors === 0 && late === 0, { whole, half, off, passed, beyond, errors, late });
    for (const s of [plain, faded]) s.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

/**
 * LightDesc.radius: a point light inside the box, seen through it. A radius dims the middle, leaves the outer part of its
 * reach as it was, is the same live as at createScene, and at 0 is the light without one.
 */
async function sizes(tier: 'medium' | 'low'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { dither: 0, toneMapper: 'none', taa: false, sharpen: 0, bloom: 0, autoExposure: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 20,
    position: [0, 0, 6], target: [0, 0, 0] });
  const label = (tier === 'low' ? 'quarter' : 'half') + ' light radius';
  try {
    let now = 0, errors = 0, late = 0;
    const frame = (s: Scene): Pixels => {
      engine.frame(s, camera, now += 17);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      return readCanvas(canvas);
    };
    const scene = async (radius?: number): Promise<Scene> => {
      const result = await engine.createScene({ meshes: [], lights: [
        { kind: 'point', position: [0, 0, 0], color: [1, 0, 0], intensity: 1.5, range: 1.8, ...(radius === undefined ? {} : { radius }) },
      ] }, { volumes: [{ size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), position: [0, 0, 0],
        halfSize: [2.4, 1.8, 4], medium: { scattering: [1, 1, 1], extinction: sigma }, localLights: true, localLightSteps: 64 }] });
      result.clearColor.fill(0); result.envIntensity = 0;
      return result;
    };
    const plain = await scene(), small = await scene(0.001), sized = await scene(0.8);
    const without = frame(plain), tiny = frame(small), big = frame(sized);
    const middle = ((H / 2) * W + W / 2) * 4, outer = middle + 70 * 4;
    const differs = (a: Pixels, b: Pixels): number => diffImages(a, b, W).pixels;
    sized.lights[0].set({ radius: 0 });
    const off = differs(frame(sized), without);
    small.lights[0].set({ radius: 0.8 });
    const live = differs(frame(small), big);
    check(`${label}: caps the near field`, big[middle] < without[middle] - 20 && Math.abs(big[outer] - without[outer]) <= 1
      && differs(tiny, without) === 0 && off === 0 && live === 0 && errors === 0 && late === 0,
      { middle: `${without[middle]}>${big[middle]}`, outer: `${without[outer]}>${big[outer]}`, tiny: differs(tiny, without), off, live, errors, late });
    for (const s of [plain, small, sized]) s.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  await run('medium');
  await run('low');
  await masks('medium');
  await masks('low');
  await near('medium');
  await near('low');
  await sizes('medium');
  await sizes('low');
  harness.stats.checks = checks;
  harness.stats.backend = backend;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
