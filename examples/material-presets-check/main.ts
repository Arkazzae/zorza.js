// GPU check of the ready-made looks of zorzajs/materials (src/materials/presets.ts) on WebGPU and, with
// ?backend=webgl2, on WebGL 2. The references come from each look's definition. The sphere model predicts the
// analytic image. The matcap probe also compares the preset and the expected ramp on the same interpolated surface.
// Tier medium (full render size, 4× MSAA, shadow maps), tone mapper 'none', no dither: a displayed code is the sRGB
// encoding of the linear colour. On WebGPU the HDR target is rgba16float (rg11b10ufloat would round the radiance to
// 6-bit mantissas first). Pixels whose 3 × 3 neighbourhood crosses a sphere's silhouette are left out where MSAA blends
// them with the background, and so are pixels within a small margin of a tone's edge. The cases:
//   matcap        an unlit sphere whose matcap is a ramp (R along u, G along v, B 200): every fully covered pixel
//                 (B 200), the outer 5% of the disc included, within 1 code of the texel at the definition's
//                 coordinate, at world offsets 0, 1 000 and 10 000 with a pixel footprint of about 1e-3 (near) and
//                 1e-2 (far), an off-centre sphere and a camera rolled by 30°. Reported beside it, not held: the same
//                 ramp read in a frame built from dpdxFine(world) instead of the camera's axes, and an unlit probe of
//                 the normal, the error of the drawn geometry itself;
//   toon bands    a sphere under one directional light in 2, 3 and 5 tones: each pixel is fill plus the tone of N·L,
//                 and the sphere shows exactly as many distinct levels as bands;
//   toon extras   the hard highlight and the lit rim where the definition puts them;
//   toon local    a directional and a point light: each pixel is the sum of their banded terms, the point light's
//                 falling off smoothly with distance inside its tones (so the sphere shows more levels than bands);
//   toon shadow   a toon floor under a box: in the box's shadow the darkest tone (fill alone), in the light the top one;
//   toon mask     an alpha-masked toon quad: its holes show the clear colour, the rest the tone of its N·L;
//   toon normal   a toon quad whose normal map turns the normal towards the light: the tone of the mapped normal;
//   rim           a black sphere with no light: color × (1 − N·V)^power; and a lit sphere whose rim colour is 0
//                 draws as the same sphere without the hook.
// Every frame checks that nothing compiled late. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/material-presets-check/index.html --frames 3
// and the same with --url-params backend=webgl2.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box, sphere } from '../../src/asset/primitives.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { matcap, rim, toon } from '../../src/materials/index.ts';
import { check, checks, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FRAMES = 2;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

type V3 = [number, number, number];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => mul(a, 1 / Math.sqrt(dot(a, a)));
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** sRGB code (0–255) to linear, and linear to the code the output pass writes before rounding. */
const decode = (code: number): number => { const c = code / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const encode = (l: number): number => { const c = clamp01(l); return 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055); };

/** The camera as the frame drew it: its position, its axes (the view matrix's rows) and its field of view. */
interface View { eye: V3; right: V3; up: V3; back: V3; tanY: number; aspect: number }

function viewOf(camera: Camera): View {
  const v = camera.view;
  return {
    eye: [camera.position[0], camera.position[1], camera.position[2]],
    right: [v[0], v[4], v[8]], up: [v[1], v[5], v[9]], back: [v[2], v[6], v[10]],
    tanY: Math.tan(camera.fovY / 2), aspect: camera.aspect,
  };
}

/** The unit direction of the ray through the centre of pixel (px, py), rows from the top. */
function rayAt(v: View, px: number, py: number): V3 {
  const x = ((px + 0.5) / W * 2 - 1) * v.tanY * v.aspect, y = (1 - (py + 0.5) / H * 2) * v.tanY;
  return norm(add(add(mul(v.back, -1), mul(v.right, x)), mul(v.up, y)));
}

/** The pixel (fractional, rows from the top) where a world point lands. */
function pixelOf(v: View, p: V3): [number, number] {
  const d = sub(p, v.eye), z = -dot(d, v.back);
  return [((dot(d, v.right) / (z * v.tanY * v.aspect)) + 1) / 2 * W - 0.5, (1 - dot(d, v.up) / (z * v.tanY)) / 2 * H - 0.5];
}

/** Distance along a unit ray to a sphere's near side, or NaN. */
function hitSphere(o: V3, d: V3, c: V3, r: number): number {
  const oc = sub(o, c), b = dot(oc, d), disc = b * b - (dot(oc, oc) - r * r);
  if (disc < 0) return Number.NaN;
  const t = -b - Math.sqrt(disc);
  return t > 0 ? t : Number.NaN;
}

/** Per pixel: the sphere's point and normal under the pixel centre, whether its ray hits, and whether all 3 × 3 do. */
interface SphereMap { readonly hit: Uint8Array; readonly inner: Uint8Array; readonly point: Float64Array; readonly normal: Float64Array; readonly view: View }

function sphereMap(v: View, c: V3, r: number): SphereMap {
  const hit = new Uint8Array(W * H), inner = new Uint8Array(W * H), point = new Float64Array(W * H * 3), normal = new Float64Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = rayAt(v, x, y), t = hitSphere(v.eye, d, c, r);
    if (Number.isNaN(t)) continue;
    const i = y * W + x, p = add(v.eye, mul(d, t)), n = mul(sub(p, c), 1 / r);
    hit[i] = 1;
    point.set(p, i * 3);
    normal.set(n, i * 3);
  }
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    let all = 1;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) all &= hit[(y + dy) * W + x + dx];
    inner[y * W + x] = all;
  }
  return { hit, inner, point, normal, view: v };
}

const at = (a: Float64Array, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];

let late = 0;

interface Setup { readonly eye: V3; readonly target: V3; readonly up?: V3; readonly env?: number }

/** FRAMES frames of a fresh engine at tier medium; the last frame's pixels and the camera that drew it. */
async function render(content: SceneContent, options: SceneOptions, setup: Setup): Promise<{ px: Uint8ClampedArray; view: View }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, {
    tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND,
    gpu: { disableFeatures: BACKEND === 'webgpu' ? ['rg11b10ufloat-renderable'] : [] },
  } as Parameters<typeof createEngine>[1]);
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  engine.post.directOutput = false;
  try {
    const scene = await engine.createScene(content, { mergeStatics: false, ...options });
    scene.exposure = 1;
    scene.clearColor.fill(0);
    if (setup.env !== undefined) scene.envIntensity = setup.env;
    const camera = engine.createCamera();
    if (setup.up) camera.up.set(setup.up);
    lookAt(camera, ...setup.eye, ...setup.target);
    let px: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      engine.frame(scene, camera, f * 1000 / 60);
      if (f === FRAMES - 1) px = readCanvas(canvas);
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    engine.frame(scene, camera, FRAMES * 1000 / 60);
    const { gpuErrors, lateCompiles } = engine.stats;
    if (gpuErrors > 0) throw new Error(`material check reported ${gpuErrors} GPU validation errors`);
    late = lateCompiles;
    const view = viewOf(camera);
    scene.destroy();
    return { px: px!, view };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

const meshOf = (name: string, g: ReturnType<typeof box>): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices });
const ballOf = (r: number): ReturnType<typeof buildMesh> => meshOf(`ball${r}`, sphere({ radius: r, widthSegments: 256, heightSegments: 128 }));
const BALL = ballOf(1), SMALL_BALL = ballOf(0.1);

// ---------------------------------------------------------------------------------------------------------- matcap

/** The ramp: 64 × 64, R rising along u, G along v (codes at texel centres), B 200 everywhere, so B tells coverage. */
const RAMP = 64, RAMP_B = 200;
const rampCode = (i: number): number => Math.round(255 * (i + 0.5) / RAMP);
const rampPixels = new Uint8Array(RAMP * RAMP * 4);
for (let y = 0; y < RAMP; y++) for (let x = 0; x < RAMP; x++) rampPixels.set([rampCode(x), rampCode(y), RAMP_B, 255], (y * RAMP + x) * 4);

/** The code a bilinear read of the ramp gives at coordinate u along one axis, clamped to the edge, filtered in linear. */
function rampAt(u: number): number {
  const f = u * RAMP - 0.5, i0 = Math.floor(f), w = f - i0;
  const a = decode(rampCode(Math.min(RAMP - 1, Math.max(0, i0)))), b = decode(rampCode(Math.min(RAMP - 1, Math.max(0, i0 + 1))));
  // The canvas readback holds integer sRGB codes, including for interpolated texels.
  return Math.round(encode(a + (b - a) * w));
}

/**
 * The comparison frame: the screen's x direction from dpdxFine(world), square to the view ray. Exact in arithmetic,
 * but it differentiates a float32 world position.
 */
const MATCAP_RAY: HookDesc = {
  name: 'matcapRay', surfaceFrame: true, castShadows: true, textures: ['matcap'],
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let dx = dpdxFine(s.world);
  let across = normalize(dx - s.view * dot(dx, s.view));
  let up = cross(s.view, across);
  let uv = vec2f(0.5 + 0.495 * dot(s.normal, across), 0.5 - 0.495 * dot(s.normal, up));
  var o = s;
  o.base = s.base * textureSample(matcap, hookSampler, uv).rgb;
  return o;
}`,
};
/** Runs the preset and an analytic ramp at the same fragment, so the two see identical MSAA interpolation. */
function matcapRampProbe(look: HookDesc, view: View): HookDesc {
  const up = view.up.map(value => value.toExponential(9)).join(', ');
  return {
    ...look, name: 'matcapRampProbe',
    wgsl: `${look.wgsl.replace('fn surface(', 'fn matcapSurface(')}
fn rampTexel(i: f32) -> f32 {
  let code = floor(255.0 * (clamp(i, 0.0, ${RAMP - 1}.0) + 0.5) / ${RAMP}.0 + 0.5) / 255.0;
  return select(code / 12.92, pow((code + 0.055) / 1.055, 2.4), code > 0.04045);
}
fn rampFiltered(uv: f32) -> f32 {
  let texel = uv * ${RAMP}.0 - 0.5;
  let base = floor(texel);
  return mix(rampTexel(base), rampTexel(base + 1.0), fract(texel));
}
fn outputCode(value: vec2f) -> vec2f {
  let rgb = clamp(value, vec2f(0.0), vec2f(1.0));
  let srgb = select(rgb * 12.92, 1.055 * pow(rgb, vec2f(1.0 / 2.4)) - 0.055, rgb > vec2f(0.0031308));
  return floor(srgb * 255.0 + 0.5);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let up = vec3f(${up});
  let rayUp = normalize(up - dot(up, s.view) * s.view);
  let rayAcross = cross(rayUp, s.view);
  let u = 0.5 + 0.495 * dot(s.normal, rayAcross);
  let v = 0.5 - 0.495 * dot(s.normal, rayUp);
  let expected = vec2f(rampFiltered(u), rampFiltered(v));
  let actual = matcapSurface(s).base.rg;
  let mismatch = abs(outputCode(actual) - outputCode(expected));
  let codes = max(mismatch.x, mismatch.y);
  var o = s;
  // Red detects any shaded sample outside the one-code bound, even after MSAA resolve. Green reports the measured
  // error (up to eight codes), while blue independently identifies pixels covered by the probe.
  o.base = vec3f(select(0.0, 1.0, codes > 1.0), min(codes, 8.0) / 8.0, ${decode(RAMP_B).toFixed(10)});
  return o;
}`,
  };
}

/** The drawn normal, n × 0.5 + 0.5, on an unlit material: what the geometry gives the looks at each offset. */
const NORMAL_PROBE: HookDesc = {
  name: 'normalProbe', castShadows: true,
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.normal * 0.5 + 0.5; return o; }',
};

/** The matcap frame of the definition (the camera's up and the direction to the eye), or the comparison's. */
function matcapUv(frame: 'axes' | 'ray', v: View, p: V3, n: V3): [number, number] {
  const V = norm(sub(v.eye, p));
  const across = frame === 'axes' ? norm(cross(v.up, V)) : norm(sub(v.right, mul(V, dot(V, v.right))));
  const up = cross(V, across);
  return [0.5 + 0.495 * dot(n, across), 0.5 - 0.495 * dot(n, up)];
}

interface MatcapCase { readonly name: string; readonly centre: V3; readonly radius: number; readonly eye: V3; readonly target: V3; readonly up?: V3 }

const VIEW_DIR = norm([0.45, 0.35, 0.82]);
function centred(name: string, offset: number, near: boolean): MatcapCase {
  const centre: V3 = [Math.fround(offset), Math.fround(0.3 * offset), Math.fround(-0.7 * offset)];
  // A pixel footprint of 1e-3 at the sphere (near: radius 0.1 from 0.257) or 1e-2 (far: radius 1 from 2.57).
  const radius = near ? 0.1 : 1, distance = near ? 0.257 : 2.57;
  return { name, centre, radius, eye: add(centre, mul(VIEW_DIR, distance)), target: centre };
}

const MATCAP_CASES: readonly MatcapCase[] = [
  centred('origin near', 0, true), centred('origin far', 0, false),
  centred('1 km near', 1000, true), centred('1 km far', 1000, false),
  centred('10 km near', 10000, true), centred('10 km far', 10000, false),
  { name: 'off centre', centre: [0, 0, 0], radius: 1, eye: [1.2, 1.4, 6], target: [-1.6, -0.9, 0] },
  { name: 'rolled', centre: [0, 0, 0], radius: 1, eye: mul(VIEW_DIR, 2.57), target: [0, 0, 0], up: [0.5, 0.866, 0] },
];

function matcapContent(c: MatcapCase, hook: string): SceneContent {
  return {
    meshes: [c.radius === 1 ? BALL : SMALL_BALL],
    textures: [{ usage: 'baseColor', image: { width: RAMP, height: RAMP, data: rampPixels }, mipmaps: false }],
    // A single level can still be anisotropically filtered. Select linear filtering within that level without
    // anisotropy, so the two-texel ramp calculation models the fixture's sampler even at grazing angles.
    materials: [{ name: 'clay', unlit: true, hook, ...(hook !== 'normalProbe' ? { hookTextures: { matcap: 0 } } : {}),
      wrap: 'clamp', sampler: { minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'nearest' } }],
    statics: [{ mesh: 0, position: c.centre }],
    lights: [],
  } as unknown as SceneContent;
}

/**
 * Where pixel i lies on the disc: 'ring' when its 3 × 3 neighbourhood crosses the silhouette (MSAA shades such a pixel's
 * triangles at its centre, extrapolating their normals past their edges), 'outer' in the outer 5% of the disc's radius
 * on the screen (the ray's tangent of the angle to the centre at least 0.95 of the silhouette's), else 'interior'.
 */
function regionOf(map: SphereMap, c: MatcapCase, i: number): 'ring' | 'outer' | 'interior' {
  if (!map.inner[i]) return 'ring';
  const toCentre = norm(sub(c.centre, map.view.eye)), d = norm(sub(at(map.point, i), map.view.eye));
  const cos = Math.min(1, dot(d, toCentre)), D = Math.hypot(...sub(c.centre, map.view.eye));
  const tanEdge = c.radius / Math.sqrt(D * D - c.radius * c.radius);
  return Math.sqrt(1 - cos * cos) / cos >= 0.95 * tanEdge ? 'outer' : 'interior';
}

type Regions = Record<'interior' | 'outer' | 'ring', { pixels: number; worst: number; at: string }>;

/** Worst code error per region over the covered pixels (`covered`, from the matcap's B 200), by `error(i)`. */
function regions(map: SphereMap, c: MatcapCase, covered: Uint8Array, error: (i: number) => number, show: (i: number) => string): Regions {
  const r: Regions = { interior: { pixels: 0, worst: 0, at: '' }, outer: { pixels: 0, worst: 0, at: '' }, ring: { pixels: 0, worst: 0, at: '' } };
  for (let i = 0; i < W * H; i++) {
    if (!covered[i]) continue;
    const g = r[regionOf(map, c, i)], e = error(i);
    g.pixels++;
    if (e > g.worst) { g.worst = e; g.at = `${i % W},${Math.floor(i / W)}: ${show(i)}`; }
  }
  for (const g of Object.values(r)) g.worst = +g.worst.toFixed(3);
  return r;
}

/** The code error of the R and G channels against the definition's texel, for the frame `frame`. */
const matcapCodeError = (px: Uint8ClampedArray, map: SphereMap, frame: 'axes' | 'ray') => (i: number): number => {
  const [u, v] = matcapUv(frame, map.view, at(map.point, i), at(map.normal, i));
  return Math.max(Math.abs(px[i * 4] - rampAt(u)), Math.abs(px[i * 4 + 1] - rampAt(v)));
};
const matcapShow = (px: Uint8ClampedArray, map: SphereMap, frame: 'axes' | 'ray') => (i: number): string => {
  const [u, v] = matcapUv(frame, map.view, at(map.point, i), at(map.normal, i));
  return `${px[i * 4]},${px[i * 4 + 1]} for ${rampAt(u).toFixed(2)},${rampAt(v).toFixed(2)}`;
};
/** The code error of the drawn normal, n × 0.5 + 0.5 encoded, in its three channels. */
const normalCodeError = (px: Uint8ClampedArray, map: SphereMap) => (i: number): number => {
  const n = at(map.normal, i);
  let e = 0;
  for (let k = 0; k < 3; k++) e = Math.max(e, Math.abs(px[i * 4 + k] - encode(n[k] * 0.5 + 0.5)));
  return e;
};

/** Measured matcap errors, by case and backend, published as the harness's `matcap` for the hand-back. */
const matcapTable: Record<string, unknown>[] = [];

async function matcapChecks(): Promise<void> {
  const look = matcap();
  for (const c of MATCAP_CASES) {
    const setup = { eye: c.eye, target: c.target, ...(c.up ? { up: c.up } : {}) };
    const shot = await render(matcapContent(c, 'matcap'), { hooks: [look] }, setup);
    const lateLook = late;
    const map = sphereMap(shot.view, c.centre, c.radius);
    const covered = new Uint8Array(W * H);
    let disc = 0;
    for (let i = 0; i < W * H; i++) {
      disc += map.hit[i];
      covered[i] = map.hit[i] && Math.abs(shot.px[i * 4 + 2] - RAMP_B) <= 1 ? 1 : 0;
    }
    const ray = await render(matcapContent(c, 'matcapRay'), { hooks: [MATCAP_RAY] }, setup);
    const probe = await render(matcapContent(c, 'normalProbe'), { hooks: [NORMAL_PROBE] }, setup);
    const ramp = matcapRampProbe(look, shot.view);
    const comparison = await render(matcapContent(c, ramp.name), { hooks: [ramp] }, setup);
    const compared = Uint8Array.from(map.hit, (hit, i) => hit && Math.abs(comparison.px[i * 4 + 2] - RAMP_B) <= 1 ? 1 : 0);
    const rampError = regions(map, c, compared, i => {
      const p = i * 4, codes = Math.round(decode(comparison.px[p + 1]) * 8);
      return comparison.px[p] > 0 ? Math.max(2, codes) : codes;
    }, i => `violation code ${comparison.px[i * 4]}, error code ${comparison.px[i * 4 + 1]}`);
    const axes = regions(map, c, covered, matcapCodeError(shot.px, map, 'axes'), matcapShow(shot.px, map, 'axes'));
    const dpdx = regions(map, c, covered, matcapCodeError(ray.px, map, 'ray'), matcapShow(ray.px, map, 'ray'));
    const drawn = regions(map, c, covered, normalCodeError(probe.px, map), (i) => `${probe.px[i * 4]},${probe.px[i * 4 + 1]},${probe.px[i * 4 + 2]}`);
    const coveredCount = axes.interior.pixels + axes.outer.pixels + axes.ring.pixels;
    matcapTable.push({
      case: c.name, disc, covered: coveredCount,
      interior: axes.interior.worst, outer: axes.outer.worst, ring: axes.ring.worst,
      dpdxInterior: dpdx.interior.worst, dpdxOuter: dpdx.outer.worst, dpdxRing: dpdx.ring.worst,
      normalInterior: drawn.interior.worst, normalOuter: drawn.outer.worst, normalRing: drawn.ring.worst,
    });
    // The analytic sphere diagnoses geometry interpolation. The fragment probe tests the look even where different
    // pipelines need not interpolate a position far from the origin identically.
    const surfaceExact = drawn.interior.worst <= 1 && drawn.outer.worst <= 1;
    const geometryMatch = !surfaceExact || (axes.interior.worst <= 1 && axes.outer.worst <= 1);
    const probeCount = rampError.interior.pixels + rampError.outer.pixels + rampError.ring.pixels;
    check(`matcap ${c.name}`, geometryMatch && rampError.interior.worst <= 1 && rampError.outer.worst <= 1
      && coveredCount > 0.95 * disc && axes.outer.pixels > 100 && probeCount > 0.95 * disc
      && rampError.outer.pixels > 100 && lateLook === 0 && late === 0, {
      disc, covered: coveredCount, outerPixels: axes.outer.pixels, ringPixels: axes.ring.pixels, surfaceExact,
      probeCount, rampInterior: rampError.interior.worst, rampOuter: rampError.outer.worst, rampWorstAt: rampError.outer.at || rampError.interior.at,
      interior: axes.interior.worst, outer: axes.outer.worst, ring: axes.ring.worst, worstAt: axes.outer.worst > axes.interior.worst ? axes.outer.at : axes.interior.at,
      dpdxInterior: dpdx.interior.worst, dpdxOuter: dpdx.outer.worst, dpdxRing: dpdx.ring.worst,
      normalInterior: drawn.interior.worst, normalOuter: drawn.outer.worst, normalRing: drawn.ring.worst, late: lateLook,
    });
  }
}

// ------------------------------------------------------------------------------------------------------------ toon

const BASE: V3 = [0.8, 0.5, 0.3], FILL: V3 = [0.06, 0.07, 0.09];
const TO_LIGHT = norm([-0.5, 0.6, 0.62]);
const SPHERE_SETUP: Setup = { eye: mul(norm([0.3, 0.35, 0.88]), 3.6), target: [0, 0, 0] };

/** Tone k / (bands − 1) of step k = ⌊x · bands⌋ (the last step closed), x = N·L × shadow in [0, 1]. */
const tone = (x: number, bands: number): number => Math.min(Math.floor(clamp01(x) * bands), bands - 1) / (bands - 1);
/** Within `margin` of a step's edge, where the drawn and the analytic normal may fall on different sides. */
const nearEdge = (x: number, bands: number, margin = 0.004): boolean => {
  if (x <= 0) return false;
  const k = Math.round(x * bands);
  return k > 0 && k < bands && Math.abs(x - k / bands) < margin;
};

interface ToonLight { readonly kind: 'directional' | 'point'; readonly toLight?: V3; readonly position?: V3; readonly intensity: number; readonly color: V3; readonly range?: number }

function lightDescs(lights: readonly ToonLight[], shadows = false): unknown[] {
  return lights.map(l => l.kind === 'directional'
    ? { kind: 'directional', direction: mul(l.toLight!, -1), intensity: l.intensity, color: l.color, castShadows: shadows }
    : { kind: 'point', position: l.position, range: l.range, intensity: l.intensity, color: l.color });
}

function toonContent(hook: string, params: Record<string, number | number[]>, lights: readonly ToonLight[]): SceneContent {
  return {
    meshes: [BALL],
    materials: [{ name: 'cel', baseColorFactor: [...BASE, 1], roughnessFactor: 0.5, hook, hookParams: params }],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
    lights: lightDescs(lights),
  } as unknown as SceneContent;
}

/**
 * The definition at one point: fill × base plus, for each light reaching it, (base × tone + highlight + rim) × the
 * light / π; null where a normal on the other side of an edge would draw otherwise.
 */
function toonAt(p: V3, n: V3, eye: V3, lights: readonly ToonLight[], bands: number, extras: { highlight: number; rim: number; size: number; width: number }): V3 | null {
  const out: V3 = [BASE[0] * FILL[0], BASE[1] * FILL[1], BASE[2] * FILL[2]];
  const V = norm(sub(eye, p)), NoV = Math.max(dot(n, V), 1e-4);
  for (const l of lights) {
    let L: V3, radiance: V3;
    if (l.kind === 'directional') {
      L = l.toLight!;
      radiance = mul(l.color, l.intensity);
    } else {
      const to = sub(l.position!, p), d2 = Math.max(dot(to, to), 1e-4), r2 = l.range! * l.range!;
      if (d2 >= r2) continue;
      const window = clamp01(1 - (d2 / r2) ** 2);
      L = mul(to, 1 / Math.sqrt(d2));
      radiance = mul(l.color, l.intensity * window * window / d2);
    }
    const NoL = dot(n, L);
    if (NoL <= 0) continue;
    if (nearEdge(NoL, bands)) return null;
    const t = tone(NoL, bands), lit = Math.floor(clamp01(NoL) * bands) > 0;
    const NoH = dot(n, norm(add(L, V)));
    if (extras.highlight > 0 && Math.abs(NoH - (1 - extras.size)) < 0.002) return null;
    if (extras.rim > 0 && Math.abs(NoV - extras.width) < 0.004) return null;
    const extra = (lit && NoH >= 1 - extras.size ? extras.highlight : 0) + (lit && NoV <= extras.width ? extras.rim : 0);
    for (let k = 0; k < 3; k++) out[k] += (BASE[k] * t + extra) * radiance[k] / Math.PI;
  }
  return out;
}

const NO_EXTRAS = { highlight: 0, rim: 0, size: 0.02, width: 0.3 };

/** Pixels off the definition by more than a code, over the inner pixels not near an edge; and how many were compared. */
function compareToon(px: Uint8ClampedArray, map: SphereMap, lights: readonly ToonLight[], bands: number, extras = NO_EXTRAS): { compared: number; off: number; worst: number; at: string; highlight: number; rim: number } {
  let compared = 0, off = 0, worst = 0, where = '', highlight = 0, rimCount = 0;
  for (let i = 0; i < W * H; i++) {
    if (!map.inner[i]) continue;
    const p = at(map.point, i), n = at(map.normal, i);
    const e = toonAt(p, n, map.view.eye, lights, bands, extras);
    if (e === null) continue;
    compared++;
    const V = norm(sub(map.view.eye, p));
    if (extras.highlight > 0 && dot(n, norm(add(lights[0].toLight!, V))) >= 1 - extras.size && dot(n, lights[0].toLight!) * bands >= 1) highlight++;
    if (extras.rim > 0 && dot(n, V) <= extras.width && dot(n, lights[0].toLight!) * bands >= 1) rimCount++;
    const d = Math.max(Math.abs(px[i * 4] - encode(e[0])), Math.abs(px[i * 4 + 1] - encode(e[1])), Math.abs(px[i * 4 + 2] - encode(e[2])));
    if (d > worst) worst = d;
    if (d > 1) {
      off++;
      if (where.length < 160) where += `${i % W},${Math.floor(i / W)}:${px[i * 4]},${px[i * 4 + 1]},${px[i * 4 + 2]}/${encode(e[0]).toFixed(1)},${encode(e[1]).toFixed(1)},${encode(e[2]).toFixed(1)} `;
    }
  }
  return { compared, off, worst: +worst.toFixed(3), at: where, highlight, rim: rimCount };
}

/** Distinct levels of the red channel over the inner pixels: runs of neighbouring codes, each held by ≥ 20 pixels. */
function levels(px: Uint8ClampedArray, map: SphereMap): number {
  const counts = new Uint32Array(256);
  for (let i = 0; i < W * H; i++) if (map.inner[i]) counts[px[i * 4]]++;
  let runs = 0, run = 0;
  for (let c = 0; c <= 256; c++) {
    if (c < 256 && counts[c] > 0) { run += counts[c]; continue; }
    if (run >= 20) runs++;
    run = 0;
  }
  return runs;
}

async function toonChecks(): Promise<void> {
  const key: ToonLight = { kind: 'directional', toLight: TO_LIGHT, intensity: 2.4, color: [1, 1, 1] };
  for (const bands of [2, 3, 5]) {
    const name = `toon${bands}`;
    const shot = await render(toonContent(name, { fill: FILL }, [key]), { hooks: [toon({ name, bands })] }, SPHERE_SETUP);
    const map = sphereMap(shot.view, [0, 0, 0], 1);
    const r = compareToon(shot.px, map, [key], bands), count = levels(shot.px, map);
    check(`toon ${bands} bands`, r.off === 0 && r.compared > 10000 && count === bands && late === 0, { ...r, levels: count, late });
  }

  // The highlight and the rim, with a softer light so that nothing clips.
  const soft: ToonLight = { ...key, intensity: 1.5 };
  const extras = { highlight: 0.6, rim: 0.4, size: 0.02, width: 0.3 };
  {
    const shot = await render(toonContent('toon', { fill: FILL, highlight: extras.highlight, rim: extras.rim }, [soft]), { hooks: [toon()] }, SPHERE_SETUP);
    const r = compareToon(shot.px, sphereMap(shot.view, [0, 0, 0], 1), [soft], 3, extras);
    check('toon highlight and rim', r.off === 0 && r.highlight > 20 && r.rim > 20 && late === 0, { ...r, late });
  }

  // A point light beside the directional one: their banded terms add, the point light's falling off with distance.
  const lamp: ToonLight = { kind: 'point', position: [1.6, 1.2, 1.4], range: 8, intensity: 4, color: [1, 0.8, 0.6] };
  const pair = [{ ...key, intensity: 1.2 }, lamp];
  {
    const shot = await render(toonContent('toon', { fill: FILL }, pair), { hooks: [toon()] }, SPHERE_SETUP);
    const map = sphereMap(shot.view, [0, 0, 0], 1);
    const r = compareToon(shot.px, map, pair, 3), count = levels(shot.px, map);
    check('toon point and directional light', r.off === 0 && r.compared > 10000 && count > 3 && late === 0, { ...r, levels: count, late });
  }
}

// A floor in the shadow of a box, a masked quad and a normal-mapped quad.
const FLOOR = buildMesh({
  name: 'floor', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
});
const QUAD = buildMesh({
  name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
});
const CRATE = meshOf('crate', box(1, 1, 1));

/** The code of one pixel nearest a world point, and its distance from the definition's colour. */
function codeAt(px: Uint8ClampedArray, v: View, p: V3, expected: V3): { x: number; y: number; got: string; want: string; off: number } {
  const [fx, fy] = pixelOf(v, p), x = Math.round(fx), y = Math.round(fy), i = (y * W + x) * 4;
  const off = Math.max(...[0, 1, 2].map(k => Math.abs(px[i + k] - encode(expected[k]))));
  return { x, y, got: `${px[i]},${px[i + 1]},${px[i + 2]}`, want: expected.map(e => encode(e).toFixed(1)).join(','), off: +off.toFixed(3) };
}

/** Whether the segment from a to b passes through the box centred at c with half-size h. */
function segmentHitsBox(a: V3, b: V3, c: V3, h: number): boolean {
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    const d = b[k] - a[k], lo = c[k] - h - a[k], hi = c[k] + h - a[k];
    if (Math.abs(d) < 1e-12) { if (lo > 0 || hi < 0) return false; continue; }
    const ta = Math.min(lo / d, hi / d), tb = Math.max(lo / d, hi / d);
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

async function toonSurfaceChecks(): Promise<void> {
  // The floor: lit, N·L = 0.857, the top tone of 3; in the box's shadow, x = 0, fill alone.
  {
    const grey: V3 = [0.7, 0.7, 0.7], toLight = norm([0.6, 1, 0]), boxCentre: V3 = [0, 2, 0], intensity = 2.5;
    const content = {
      meshes: [FLOOR, CRATE],
      materials: [
        { name: 'floor', baseColorFactor: [...grey, 1], hook: 'toon', hookParams: { fill: [0.1, 0.1, 0.1] } },
        { name: 'crate', baseColorFactor: [0.5, 0.5, 0.5, 1] },
      ],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: boxCentre, materials: [1] }],
      lights: [{ kind: 'directional', direction: mul(toLight, -1), intensity, castShadows: true }],
    } as unknown as SceneContent;
    const setup: Setup = { eye: [3, 5, 6], target: [-0.3, 0, 0] };
    const shot = await render(content, { hooks: [toon()] }, setup);
    // Where the box's centre casts its shadow on the floor, and a point well in the light.
    const shadowed = add(boxCentre, mul(toLight, -boxCentre[1] / toLight[1])), lit: V3 = [1.5, 0, 1.5];
    const inShadow = codeAt(shot.px, shot.view, shadowed, mul(grey, 0.1));
    const inLight = codeAt(shot.px, shot.view, lit, grey.map(g => g * 0.1 + g * intensity / Math.PI) as V3);
    const seen = !segmentHitsBox(shot.view.eye, shadowed, boxCentre, 0.5) && !segmentHitsBox(shot.view.eye, lit, boxCentre, 0.5);
    check('toon shadow', seen && inShadow.off <= 1 && inLight.off <= 1 && late === 0, {
      seen, shadow: `${inShadow.x},${inShadow.y}: ${inShadow.got} for ${inShadow.want}`, light: `${inLight.x},${inLight.y}: ${inLight.got} for ${inLight.want}`, late,
    });
  }

  // A camera facing the quads square on; the light at N·L = 0.8 (mask) or 0.5 (normal map) on the quad's own normal.
  const quadSetup: Setup = { eye: [0, 0, 3.2], target: [0, 0, 0] };
  const quadPoint = (u: number, v: number): V3 => [-1 + 2 * u, 1 - 2 * v, 0];
  const toonQuad = (toLight: V3, n: V3, intensity: number): V3 => {
    const t = tone(dot(n, toLight), 3);
    return BASE.map((b, k) => b * FILL[k] + b * t * intensity / Math.PI) as V3;
  };

  // Alpha mask: a 4 × 4 checker, solid where i + j is even.
  {
    const checker = new Uint8Array(4 * 4 * 4);
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) checker.set([255, 255, 255, (i + j) % 2 === 0 ? 255 : 0], (j * 4 + i) * 4);
    const toLight = norm([0.6, 0, 0.8]), intensity = 2;
    const content = {
      meshes: [QUAD],
      textures: [{ usage: 'baseColor', image: { width: 4, height: 4, data: checker }, mipmaps: false }],
      materials: [{
        name: 'cutout', baseColorFactor: [...BASE, 1], baseColorTexture: 0, alphaMode: 'mask', hook: 'toon', hookParams: { fill: FILL },
        sampler: { magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'none' },
      }],
      statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: mul(toLight, -1), intensity }],
    } as unknown as SceneContent;
    const shot = await render(content, { hooks: [toon()] }, quadSetup);
    const solid = toonQuad(toLight, [0, 0, 1], intensity);
    let worst = 0, where = '';
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const r = codeAt(shot.px, shot.view, quadPoint((i + 0.5) / 4, (j + 0.5) / 4), (i + j) % 2 === 0 ? solid : [0, 0, 0]);
      if (r.off > worst) { worst = r.off; where = `cell ${i},${j} at ${r.x},${r.y}: ${r.got} for ${r.want}`; }
    }
    check('toon alpha mask', worst <= 1 && late === 0, { worst, at: where, late });
  }

  // Normal map: one texel turning the normal 40° about the tangent's bitangent, towards the light, which lies 60° off the
  // quad's normal: N·L 0.94 with the map (the top tone of 3), 0.5 without (the middle one).
  {
    const texel = [210, 128, 255, 255];
    const map = new Uint8Array(4 * 4 * 4);
    for (let k = 0; k < 16; k++) map.set(texel, k * 4);
    const toLight = norm([Math.sin(Math.PI / 3), 0, Math.cos(Math.PI / 3)]), intensity = 2;
    const tx = texel[0] / 255 * 2 - 1, ty = texel[1] / 255 * 2 - 1;
    const mapped = norm([tx, ty, Math.sqrt(1 - tx * tx - ty * ty)]);
    const content = {
      meshes: [QUAD],
      textures: [{ usage: 'normal', image: { width: 4, height: 4, data: map }, mipmaps: false }],
      materials: [{ name: 'bumpy', baseColorFactor: [...BASE, 1], normalTexture: 0, hook: 'toon', hookParams: { fill: FILL } }],
      statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: mul(toLight, -1), intensity }],
    } as unknown as SceneContent;
    const shot = await render(content, { hooks: [toon()] }, quadSetup);
    const want = toonQuad(toLight, mapped, intensity);
    let worst = 0, where = '';
    for (let j = 1; j < 8; j++) for (let i = 1; i < 8; i++) {
      const r = codeAt(shot.px, shot.view, quadPoint(i / 8, j / 8), want);
      if (r.off > worst) { worst = r.off; where = `${r.x},${r.y}: ${r.got} for ${r.want}`; }
    }
    check('toon normal map', worst <= 1 && tone(dot(mapped, toLight), 3) === 1 && tone(toLight[2], 3) === 0.5 && late === 0, { worst, at: where, mappedNoL: +dot(mapped, toLight).toFixed(4), late });
  }
}

// ------------------------------------------------------------------------------------------------------------- rim

async function rimChecks(): Promise<void> {
  const look = rim({ power: 2 }), color: V3 = [0.3, 0.6, 0.9];
  // A black sphere with no light and no environment: its colour is the glow alone.
  {
    const content = {
      meshes: [BALL],
      materials: [{ name: 'glow', baseColorFactor: [0, 0, 0, 1], roughnessFactor: 1, hook: 'rim', hookParams: { color } }],
      statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [],
    } as unknown as SceneContent;
    const shot = await render(content, { hooks: [look] }, { ...SPHERE_SETUP, env: 0 });
    const map = sphereMap(shot.view, [0, 0, 0], 1);
    let compared = 0, worst = 0, where = '';
    for (let i = 0; i < W * H; i++) {
      if (!map.inner[i]) continue;
      const p = at(map.point, i), n = at(map.normal, i), edge = (1 - clamp01(dot(n, norm(sub(map.view.eye, p))))) ** 2;
      const d = Math.max(...[0, 1, 2].map(k => Math.abs(shot.px[i * 4 + k] - encode(color[k] * edge))));
      compared++;
      if (d > worst) { worst = d; where = `${i % W},${Math.floor(i / W)}: ${shot.px[i * 4]},${shot.px[i * 4 + 1]},${shot.px[i * 4 + 2]}`; }
    }
    check('rim glow', worst <= 1 && compared > 10000 && late === 0, { compared, worst: +worst.toFixed(3), at: where, late });
  }
  // A lit sphere: a rim of colour 0 adds nothing to the stock surface.
  {
    const content = (hooked: boolean): SceneContent => ({
      meshes: [BALL],
      materials: [{ name: 'stone', baseColorFactor: [0.6, 0.55, 0.5, 1], roughnessFactor: 0.5, ...(hooked ? { hook: 'rim' } : {}) }],
      statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: mul(TO_LIGHT, -1), intensity: 2 }],
    } as unknown as SceneContent);
    const hooked = await render(content(true), { hooks: [look] }, SPHERE_SETUP);
    const lateHooked = late;
    const plain = await render(content(false), {}, SPHERE_SETUP);
    const d = diffImages(hooked.px, plain.px, W);
    check('rim over the stock surface', d.maxDiff <= 1 && lateHooked === 0, { ...d, late: lateHooked });
  }
}

async function main(): Promise<void> {
  await matcapChecks();
  await toonChecks();
  await toonSurfaceChecks();
  await rimChecks();
  const stats = (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats;
  stats.backend = BACKEND;
  stats.matcap = matcapTable;
  stats.checks = checks.map((c) => ({ name: c.name, pass: c.pass, ...c.measured }));
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
