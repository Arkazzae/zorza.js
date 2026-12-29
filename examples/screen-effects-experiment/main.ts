// Two measurements for docs/development/experiments/screen-space.md. No API: nothing here is in the package.
//   1. The contactLighting screen hook (src/materials/interior.ts) against zorzajs/screen-effects' ambientOcclusion at
//      the same radius: each picture's error against rays traced on the CPU, what it does to direct light, and its GPU
//      time and target bytes.
//   2. Screen-space global illumination as a screen hook, against the exact light a red panel casts on a white floor,
//      and how much a sky that is already counted would be counted twice.
// node tools/build.ts && node tools/shot.ts --page examples/screen-effects-experiment/index.html --frames 1
import { createEngine, lookAt, type Camera, type Engine, type SceneContent, type SceneOptions, type ScreenHookDesc, type ScreenPassDesc } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { contactLighting } from '../../src/materials/interior.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import { fail, finishChecks, harness, meanLuma, readCanvas } from '../lifecycle/harness.ts';

const query = new URLSearchParams(location.search);
const width = Number(query.get('width') ?? 1920), height = Number(query.get('height') ?? 1080);

const quad = (name: string, material: number, a: number[], b: number[], c: number[], d: number[]) =>
  buildMesh({ name, positions: [...a, ...b, ...c, ...d], indices: [0, 1, 2, 0, 2, 3], material });

const [BOX_X0, BOX_X1, BOX_Z0, BOX_Z1] = [-0.45, 0.45, -0.65, 0.25];

/** A floor, a wall at z = -2 meeting it and a box standing on the floor, as quads: the meshes and the ray tracer's. */
const ROOM: readonly (readonly [string, number[], number[], number[], number[]])[] = [
  ['floor', [-4, 0, 3], [4, 0, 3], [4, 0, -2], [-4, 0, -2]],
  ['wall', [-4, 0, -2], [4, 0, -2], [4, 3, -2], [-4, 3, -2]],
  ['front', [BOX_X0, 0, BOX_Z1], [BOX_X1, 0, BOX_Z1], [BOX_X1, 1, BOX_Z1], [BOX_X0, 1, BOX_Z1]],
  ['left', [BOX_X0, 0, BOX_Z0], [BOX_X0, 0, BOX_Z1], [BOX_X0, 1, BOX_Z1], [BOX_X0, 1, BOX_Z0]],
  ['right', [BOX_X1, 0, BOX_Z1], [BOX_X1, 0, BOX_Z0], [BOX_X1, 1, BOX_Z0], [BOX_X1, 1, BOX_Z1]],
  ['top', [BOX_X0, 1, BOX_Z1], [BOX_X1, 1, BOX_Z1], [BOX_X1, 1, BOX_Z0], [BOX_X0, 1, BOX_Z0]],
];

function room(): SceneContent {
  const meshes = ROOM.map(([name, a, b, c, d]) => quad(name, 0, a, b, c, d));
  return { materials: [{ name: 'grey', color: [0.7, 0.7, 0.7], roughness: 0.9, metallic: 0 }], meshes, statics: meshes.map((_, mesh) => ({ mesh })) };
}

const canvas = document.createElement('canvas');
canvas.width = width; canvas.height = height;
document.body.append(canvas);

const frame = (): Promise<number> => new Promise(requestAnimationFrame);

/** The pixel a world point falls on, from the camera's matrices after a frame. */
function pixelOf(camera: Camera, p: readonly number[]): [number, number] {
  const m = camera.viewProj, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w, y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
  return [Math.round((x * 0.5 + 0.5) * width), Math.round((0.5 - y * 0.5) * height)];
}
const around = (px: Uint8ClampedArray, at: readonly [number, number], r = 6): number => meanLuma(px, width, at[0] - r, at[1] - r, at[0] + r + 1, at[1] + r + 1);
const fixed = (v: number): number => Math.round(v * 100) / 100;
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? NaN;

async function makeEngine(): Promise<{ engine: Engine; camera: Camera }> {
  const engine = await createEngine(canvas, { tier: 'high', fixedDt: 1 / 60, onError: fail, maxPixelRatio: 1 } as Parameters<typeof createEngine>[1]);
  engine.resize(width, height, 1);
  Object.assign(engine.post, { directOutput: false, autoExposure: false, dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  return { engine, camera: engine.createCamera() };
}

/** The picture of a settled scene and the median GPU time of `samples` frames. */
async function measure(engine: Engine, camera: Camera, content: SceneContent, options: SceneOptions, envIntensity = 1, samples = 60) {
  const scene = await engine.createScene(content, options);
  scene.envIntensity = envIntensity;
  const times: number[] = [];
  let last = 0, pixels!: Uint8ClampedArray;
  for (let i = 0; i < 400 && times.length < samples; i++) {
    await frame();
    engine.frame(scene, camera, i * 16);
    if (i > 30 && (engine.stats.gpuSampleFrame ?? 0) !== last) { last = engine.stats.gpuSampleFrame ?? 0; times.push(engine.stats.gpuMs.total); }
  }
  engine.frame(scene, camera, 7000);
  pixels = readCanvas(canvas);
  const bytes = engine.stats.targetBytes;
  if (engine.stats.gpuErrors > 0) fail('GPU errors');
  scene.destroy();
  return { pixels, gpuMs: fixed(median(times)), bytes };
}

/** The canvas is tone mapped: a panel drawn at known radiances gives the way back to the radiance behind a pixel. */
async function calibrate(engine: Engine, camera: Camera): Promise<(value: number) => number> {
  lookAt(camera, 0, 0.5, 3, 0, 0.5, -1);
  const curve: [number, number][] = [[0, 0]];
  for (const v of [0.01, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1, 1.25]) {
    const panel: SceneContent = { materials: [{ name: 'panel', unlit: true, color: [v, v, v] }], meshes: [quad('panel', 0, [-4, -2, -1], [4, -2, -1], [4, 3, -1], [-4, 3, -1])], statics: [{ mesh: 0 }] };
    const shot = await measure(engine, camera, panel, { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } }, 0, 3);
    curve.push([shot.pixels[((height >> 1) * width + (width >> 1)) * 4 + 1], v]);
  }
  return (value) => {
    const i = curve.findIndex(([seen]) => seen >= value);
    if (i <= 0) return i === 0 ? 0 : curve[curve.length - 1][1];
    const [a, x] = curve[i - 1], [b, y] = curve[i];
    return b === a ? y : x + (y - x) * (value - a) / (b - a);
  };
}

/** The room's surfaces for the ray tracer: a corner, two edges from it, and the normal. */
function surfaces(): { o: number[]; u: number[]; v: number[]; n: number[] }[] {
  const make = (o: number[], u: number[], v: number[]) => {
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...n);
    return { o, u, v, n: n.map((x) => x / l) };
  };
  return ROOM.map(([, a, b, , d]) => make(a, b.map((v, k) => v - a[k]), d.map((v, k) => v - a[k])));
}

/**
 * How much a surface found at `t` of the radius `r` counts, by three readings of "occluded within r": wholly; in full to
 * 0.4 r and not at all at r (the fade of zorzajs' ambientOcclusion); less in proportion to its distance (contactLighting).
 */
const FADES: readonly (readonly [string, (t: number, r: number) => number])[] = [
  ['any hit', () => 1],
  ['gtao fade', (t, r) => Math.min(1, Math.max(0, (r - t) / (0.6 * r)))],
  ['linear fade', (t, r) => 1 - t / r],
];

/**
 * The reference: every `step`th pixel's surface point found by a ray, then the cosine-weighted share of its hemisphere
 * that no surface closes within `radius`, from `rays` rays.
 */
function traced(camera: Camera, radius: number, step: number, rays: number): { at: number; open: number[] }[] {
  const quads = surfaces(), m = camera.invViewProj;
  const point = (x: number, y: number, z: number): number[] => {
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    return [0, 1, 2].map((k) => (m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k]) / w);
  };
  const hit = (o: number[], d: number[], far: number): { t: number; n: number[] } | null => {
    let best: { t: number; n: number[] } | null = null;
    for (const q of quads) {
      const facing = d[0] * q.n[0] + d[1] * q.n[1] + d[2] * q.n[2];
      if (Math.abs(facing) < 1e-9) continue;
      const t = ((q.o[0] - o[0]) * q.n[0] + (q.o[1] - o[1]) * q.n[1] + (q.o[2] - o[2]) * q.n[2]) / facing;
      if (t <= 1e-5 || t > far) continue;
      let inside = true;
      for (const e of [q.u, q.v]) {
        const along = (o[0] + d[0] * t - q.o[0]) * e[0] + (o[1] + d[1] * t - q.o[1]) * e[1] + (o[2] + d[2] * t - q.o[2]) * e[2];
        if (along < 0 || along > e[0] * e[0] + e[1] * e[1] + e[2] * e[2]) inside = false;
      }
      if (inside) { best = { t, n: facing < 0 ? q.n : q.n.map((x) => -x) }; far = t; }
    }
    return best;
  };
  const out: { at: number; open: number[] }[] = [];
  for (let py = step >> 1; py < height; py += step) {
    for (let px = step >> 1; px < width; px += step) {
      const x = (px + 0.5) / width * 2 - 1, y = 1 - (py + 0.5) / height * 2;
      const from = point(x, y, 1), to = point(x, y, 0.5), length = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
      const d = from.map((v, k) => (to[k] - v) / length), found = hit(from, d, 100);
      if (found === null) continue;
      const n = found.n, origin = from.map((v, k) => v + d[k] * found.t + n[k] * 1e-4);
      const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      let sx = a[1] * n[2] - a[2] * n[1], sy = a[2] * n[0] - a[0] * n[2], sz = a[0] * n[1] - a[1] * n[0];
      const l = Math.hypot(sx, sy, sz); sx /= l; sy /= l; sz /= l;
      const tx = n[1] * sz - n[2] * sy, ty = n[2] * sx - n[0] * sz, tz = n[0] * sy - n[1] * sx;
      const closed = FADES.map(() => 0);
      for (let i = 0; i < rays; i++) {
        const u = (i + 0.5) / rays, turn = 2.39996323 * i + px * 12.9898 + py * 78.233, r = Math.sqrt(u), up = Math.sqrt(1 - u);
        const c = r * Math.cos(turn), s = r * Math.sin(turn);
        const blocked = hit(origin, [sx * c + tx * s + n[0] * up, sy * c + ty * s + n[1] * up, sz * c + tz * s + n[2] * up], radius);
        if (blocked !== null) FADES.forEach(([, fade], k) => { closed[k] += fade(blocked.t, radius); });
      }
      out.push({ at: py * width + px, open: closed.map((v) => 1 - v / rays) });
    }
  }
  return out;
}

const RADIUS = 0.6;

async function occlusion(engine: Engine, camera: Camera, radiance: (value: number) => number): Promise<void> {
  lookAt(camera, 0, 2.2, 4.2, 0, 0.4, -0.5);
  const hook = contactLighting();
  // contact = radius in pixels, maximum world distance, obscurance gain, bounce gain.
  const contact = (radius: number, gain: number): SceneOptions => ({ screen: hook, screenParams: { contact: [radius, RADIUS, gain, 0] } });
  // The pixels RADIUS covers at the foot of the box.
  const reach = Math.round(RADIUS * camera.proj[5] * height / 2 / Math.hypot(0, 2.2, 4.2 - 0.25));
  const variants: [string, SceneOptions][] = [
    ['none', {}],
    // A ring of eight samples at one radius: at the full reach every sample is at the world distance where its weight
    // ends, so the ring goes inside it.
    ['contact 16px gain 1', contact(16, 1)],
    [`contact ${reach >> 2}px gain 1`, contact(reach >> 2, 1)],
    [`contact ${reach >> 2}px gain 2`, contact(reach >> 2, 2)],
    [`contact ${reach >> 1}px gain 2`, contact(reach >> 1, 2)],
    [`contact ${reach >> 1}px gain 4`, contact(reach >> 1, 4)],
    ['gtao', { screen: ambientOcclusion({ radius: RADIUS }) }],
    ['gtao half', { screen: ambientOcclusion({ radius: RADIUS, resolution: 0.5 }) }],
    ['reflections', { screen: screenReflections() }],
    ['gtao + reflections', { screen: [...ambientOcclusion({ radius: RADIUS }), ...screenReflections()] }],
  ];
  const sun: SceneContent = { ...room(), lights: [{ kind: 'directional', direction: [-0.3, -0.8, -0.5], color: [1, 1, 1], intensity: 2 }] };
  const black: SceneOptions = { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } };
  const even: SceneOptions = { ambient: { sky: [0.8, 0.8, 0.8], ground: [0.8, 0.8, 0.8] } };
  let plain: Uint8ClampedArray | null = null, plainLit: Uint8ClampedArray | null = null;
  let reference: { at: number; open: number[] }[] = [];
  for (const [name, options] of variants) {
    const ambient = await measure(engine, camera, room(), { ...even, ...options });
    const lit = await measure(engine, camera, sun, { ...black, ...options }, 0, 3);
    if (plain === null) reference = traced(camera, RADIUS, 6, 256);
    plain ??= ambient.pixels; plainLit ??= lit.pixels;
    // The share of the ambient light each pixel keeps, against what the rays find open. Closed and open pixels are the
    // same set for every reading of the radius: those where any hit closes over a tenth, and under a hundredth.
    const errors = FADES.map(() => ({ closed: [0, 0, 0], open: [0, 0, 0] }));
    for (const { at, open } of reference) {
      const base = radiance(plain[at * 4 + 1]);
      if (base <= 0.01) continue;
      const kept = radiance(ambient.pixels[at * 4 + 1]) / base;
      open.forEach((v, k) => {
        const set = open[0] < 0.9 ? errors[k].closed : open[0] > 0.99 ? errors[k].open : null;
        if (set === null) return;
        set[0] += Math.abs(kept - v); set[1] += kept - v; set[2]++;
      });
    }
    const summary = Object.fromEntries(FADES.map(([reading], k) => [reading, Object.entries(errors[k])
      .map(([where, [abs, bias, n]]) => `${where}: ${(abs / n).toFixed(3)} error ${(bias / n).toFixed(3)} bias ${n} px`).join('; ')]));
    // Direct light only, at the crease of floor and wall: what is taken from it was not occlusion's to take.
    const crease = pixelOf(camera, [1.6, 0.03, -1.96]);
    const directCrease = fixed(around(plainLit, crease) - around(lit.pixels, crease));
    harness.stats[`occlusion ${name}`] = JSON.stringify({ ...summary, directCrease, gpuMs: ambient.gpuMs, targetMB: fixed(ambient.bytes / 2 ** 20) });
  }
}

/**
 * One bounce from what the screen shows: cosine-weighted rays over the surface's hemisphere marched against the depth.
 * The albedo is not known to a screen pass, so it is a parameter. `gather.x` radius, `.y` thickness, `.z` albedo,
 * `.w` 1 writes the share of rays that hit instead of adding light.
 */
const SSGI: ScreenHookDesc = {
  name: 'screenBounce', depth: true, params: { gather: 'vec4f' },
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let d = sceneDepthAt(c.uv);
  let origin = sceneWorldAt(c.uv, max(d, 0.000001));
  var n = normalize(cross(dpdy(origin), dpdx(origin)));
  if (dot(n, sceneWorldAt(c.uv, 1.0) - origin) < 0.0) { n = -n; }
  if (d <= 0.0) { return hdr; }
  let g = c.params.gather;
  let side = normalize(cross(n, select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.x) > 0.9)));
  let up = cross(n, side);
  var sum = vec3f(0.0);
  var hits = 0.0;
  for (var i = 0; i < 64; i++) {
    let u = (f32(i) + 0.5) / 64.0;
    let turn = 2.39996323 * f32(i);
    let ray = side * sqrt(u) * cos(turn) + up * sqrt(u) * sin(turn) + n * sqrt(1.0 - u);
    for (var s = 1; s <= 48; s++) {
      let at = origin + n * 0.01 + ray * (g.x * f32(s) / 48.0);
      let clip = sceneProject(at);
      let uv = clip.xy / clip.w;
      if (clip.w <= 0.0 || uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0) { break; }
      let depth = sceneDepthAt(uv);
      if (depth <= 0.0) { continue; }
      let seen = sceneWorldAt(uv, depth);
      let eye = sceneWorldAt(uv, 1.0);
      let behind = length(at - eye) - length(seen - eye);
      if (behind > 0.0 && behind < g.y) { sum += sceneColorAt(uv); hits += 1.0; break; }
    }
  }
  if (g.w > 0.5) { return vec3f(hits / 64.0); }
  return hdr + g.z * sum / 64.0;
}`,
};

/** The share of a floor point's cosine hemisphere a standing panel of half-width `a` and height `b` covers, `c` away. */
const formFactor = (a: number, b: number, c: number): number =>
  2 * (Math.atan(a / c) - (c / Math.hypot(b, c)) * Math.atan(a / Math.hypot(b, c))) / (2 * Math.PI);

async function bounce(engine: Engine, camera: Camera, radiance: (value: number) => number): Promise<void> {
  lookAt(camera, 0, 2.6, 2.6, 0, 0, -0.4);
  const albedo = 0.8;
  const panel = (red: number): SceneContent => ({
    materials: [{ name: 'white', color: [albedo, albedo, albedo], roughness: 1, metallic: 0 }, { name: 'panel', unlit: true, color: [red, 0, 0] }],
    meshes: [
      quad('floor', 0, [-4, 0, 3], [4, 0, 3], [4, 0, -1], [-4, 0, -1]),
      quad('panel', 1, [-1, 0, -1], [1, 0, -1], [1, 1, -1], [-1, 1, -1]),
    ],
    statics: [{ mesh: 0 }, { mesh: 1 }],
  });
  const black: SceneOptions = { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } };
  /** A 9 × 9 mean of the red channel as radiance. */
  const red = (px: Uint8ClampedArray, at: readonly [number, number]): number => {
    let sum = 0;
    for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) sum += radiance(px[((at[1] + y) * width + at[0] + x) * 4]);
    return sum / 81;
  };
  const pass = (share: number): ScreenPassDesc[] => [{ name: 'screenBounce', hook: SSGI, params: { gather: [6, 0.3, albedo, share] } }];
  const lit = await measure(engine, camera, panel(1), black, 0);
  const gathered = await measure(engine, camera, panel(1), { ...black, screen: pass(0) }, 0);
  const rows = [0.25, 0.5, 1, 1.5].map((distance) => {
    const at = pixelOf(camera, [0, 0, -1 + distance]);
    const exact = albedo * formFactor(1, 1, distance);
    return { distance, exact: fixed(exact), screen: fixed(red(gathered.pixels, at) - red(lit.pixels, at)) };
  });
  harness.stats['bounce against exact'] = JSON.stringify(rows);
  harness.stats['bounce cost'] = JSON.stringify({ gpuMs: gathered.gpuMs, without: lit.gpuMs });

  // Diffuse GI as good as it can be: a probe grid whose upward lobe holds the panel's exact light (E/π) at its distance,
  // written from the form factor. The screen pass then gathers the same light from the picture again.
  const emitting: SceneContent = { ...panel(1), materials: [panel(1).materials![0], { name: 'panel', color: [0, 0, 0], emissive: [1, 0, 0] }] };
  const size: [number, number, number] = [2, 2, 32];
  const min: [number, number, number] = [-4, -0.5, -0.99], max: [number, number, number] = [4, 0.5, 3.01];
  const irradiance = new Float32Array(size[0] * size[1] * size[2] * 18);
  for (let z = 0; z < size[2]; z++) {
    const distance = min[2] + (max[2] - min[2]) * z / (size[2] - 1) + 1;
    for (let k = 0; k < 4; k++) irradiance[(z * 4 + k) * 18 + 2 * 3] = formFactor(1, 1, distance);
  }
  const grid = { bounds: { min, max }, size, irradiance };
  const probes = await measure(engine, camera, emitting, { ...black, irradianceGrid: grid }, 1e-4);
  const doubled = await measure(engine, camera, emitting, { ...black, irradianceGrid: grid, screen: pass(0) }, 1e-4);
  harness.stats['bounce beside diffuse GI'] = JSON.stringify([0.25, 0.5, 1, 1.5].map((distance) => {
    const at = pixelOf(camera, [0, 0, -1 + distance]);
    return { distance, exact: fixed(albedo * formFactor(1, 1, distance)), gi: fixed(red(probes.pixels, at)), both: fixed(red(doubled.pixels, at)) };
  }));

  // The same floor under a white sky of radiance 0.5 and no lit panel: the panel is black, so whatever a ray that hits
  // it should bring is nothing, and the sky the floor already counts from that direction is counted anyway.
  const sky: SceneOptions = { ambient: { sky: [0.5, 0.5, 0.5], ground: [0.5, 0.5, 0.5] } };
  const open = await measure(engine, camera, panel(0), sky);
  const added = await measure(engine, camera, panel(0), { ...sky, screen: pass(0) });
  harness.stats['sky counted twice'] = JSON.stringify([0.25, 0.5, 1].map((distance) => {
    const at = pixelOf(camera, [0, 0, -1 + distance]);
    const f = formFactor(1, 1, distance), seen = red(open.pixels, at);
    return { distance, floor: fixed(seen), withBounce: fixed(red(added.pixels, at)), right: fixed(seen * (1 - f)), tooMuch: fixed(seen * f) };
  }));
}

async function main(): Promise<void> {
  const { engine, camera } = await makeEngine();
  harness.stats.size = `${width}x${height}, msaa ${engine.stats.msaa}, pixels of the reach at 1080p`;
  const radiance = await calibrate(engine, camera);
  if (query.get('only') !== 'bounce') await occlusion(engine, camera, radiance);
  await bounce(engine, camera, radiance);
  engine.destroy();
  finishChecks();
}

const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
main().catch((e: unknown) => fail(String(e instanceof Error ? e.stack : e)));
