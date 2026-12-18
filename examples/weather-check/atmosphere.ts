// A controlled handoff between near fog, a bank and a distant deck. Each covers 100 m of the same
// 300 m path. Compare independent controls, synchronised controls and their single-draw equivalent.
import type { Engine } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { toSrgbByte } from '../volume-check/reference.ts';
import { H, W, panel, ppm, type Capture, type Show } from './shared.ts';

const times = [39, 40, 41, 42, 43, 44, 45, 46, 52, 54, 57, 60];
const altitude = (t: number) => Math.min(205, 65 + 6 * (t - 39) + 0.58 * Math.max(0, t - 43) ** 2);
const wind = (t: number) => 4 * (t - 39);
const sun = (t: number) => 0.24 - 0.004 * (t - 39);

// Integrate 192 steps for a CPU control of the red channel, in linear radiance until output.
function reference(t: number, x: number, y: number): number {
  const u = (x + 0.5 - W / 2) / H, v = (H / 2 - y - 0.5) / H;
  const glow = Math.exp(-10 * ((u - sun(t)) ** 2 + (v - 0.13) ** 2));
  let light = 0, transmission = 1;
  for (let j = 0; j < 192; j++) {
    const d = 300 * (j + 0.5) / 192, h = altitude(t) + v * d;
    const weather = 0.62 + 0.36 * Math.sin(0.06 * (u * d - wind(t)) + d * 0.025);
    const k = 0.00045 + 0.021 * weather * Math.max(0, 1 - Math.abs(h - 137) / 49);
    const pass = Math.exp(-k * 300 / 192);
    light += transmission * (1 - pass) * (0.25 + 0.61 * glow);
    transmission *= pass;
  }
  return toSrgbByte(light + transmission * (0.085 + 0.8 * glow));
}

function deck(fused: boolean) {
  return {
    name: fused ? 'skyFull' : 'skyBand', params: { weather: 'vec4f' } as const,
    wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let ray = s.world.xy / 4.5;
  let p = s.params.weather;
  let delta = ray - vec2f(p.z, 0.13);
  let glow = exp(-10.0 * dot(delta, delta));
  var od = 0.0;
  for (var i = 0; i < ${fused ? 12 : 4}; i++) {
    let d = p.w + 25.0 * (f32(i) + 0.5);
    let h = p.x + ray.y * d;
    let field = 0.62 + 0.36 * sin(0.06 * (ray.x * d - p.y) + d * 0.025);
    od += 25.0 * (0.00045 + 0.021 * field * max(0.0, 1.0 - abs(h - 137.0) / 49.0));
  }
  let light = vec3f(0.25, 0.32, 0.43) + vec3f(0.61, 0.44, 0.2) * glow;
  let sky = vec3f(0.085, 0.19, 0.36) + vec3f(0.8, 0.52, 0.31) * glow;
  let trans = exp(-od);
  var o = s;
  o.base = light;
  o.alpha = 1.0 - trans;
  if (p.w >= 200.0${fused ? ' || p.w == 0.0' : ''}) {
    o.base = mix(light, sky, trans);
    o.alpha = 1.0;
  }
  return o;
}`,
  };
}

export async function atmosphere(engine: Engine, capture: Capture, show: Show): Promise<void> {
  const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm,
    position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 });
  const errors = [];
  const shared: Uint8ClampedArray[] = [];
  for (const mode of ['independent', 'shared', 'fused'] as const) {
    const fused = mode === 'fused', hook = deck(fused), bands = fused ? [0] : [0, 100, 200];
    const scene = await engine.createScene({
      meshes: [panel('sky', W / (2 * ppm), H / (2 * ppm))],
      materials: bands.map((_, i) => ({ unlit: true, hook: hook.name, hookParams: { weather: [0, 0, 0, 0] },
        alphaMode: i === bands.length - 1 ? 'opaque' : 'blend' })),
      statics: bands.map((_, i) => ({ mesh: 0, position: [0, 0, -i], materials: [i] })),
    }, { hooks: [hook], mergeStatics: false });
    let horizon = 0, above = 0, samples = 0, deckSamples = 0, maxDifference = 0;
    for (const [j, t] of times.entries()) {
      for (const [i, start] of bands.entries()) {
        // The middle and far layers in the independent control drift at 5 and 6 m/s with a
        // small difference in sun bearing. Keep the same density function and sample points.
        const offset = mode === 'independent' ? i : 0;
        scene.materials[i].params.weather = [altitude(t), wind(t) + offset * (t - 39), sun(t) + offset * 0.03, start];
      }
      if (!j) capture('', scene, camera);
      const frame = capture(mode, scene, camera);
      if (mode === 'shared') shared.push(frame);
      if (fused) for (let k = 0; k < frame.length; k++) maxDifference = Math.max(maxDifference, Math.abs(frame[k] - shared[j][k]));
      if (t === 46 || t === 57) show(mode + ' · ' + t + ' s', frame);
      const row = t <= 46 ? H / 2 : 3 * H / 4;
      for (let y = row - 8; y <= row + 8; y += 4) for (let x = 6; x < W; x += 8) {
        const error = Math.abs(frame[4 * (y * W + x)] - reference(t, x, y));
        if (t <= 46) { horizon += error; samples++; }
        else { above += error; deckSamples++; }
      }
    }
    const result = { horizon: horizon / samples, above: above / deckSamples, maxDifference };
    errors.push(result);
    check(mode + ' cloud layers', result.horizon < 20 && result.above < 20 && maxDifference <= 2, result);
    scene.destroy();
  }
  const [split, common] = errors;
  check('shared sun and advection', common.horizon < split.horizon && common.above < split.above,
    { horizon: common.horizon, above: common.above });
}
