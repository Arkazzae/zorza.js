// GPU check of screen hooks (RFC 20 rung 1 `screen`; src/render/screen-hooks.ts): each case draws a scene with a
// screen hook and one that gets the same image without it, from fresh engines on canvases of their own, and the
// frames must agree to the bit unless a case says otherwise. The cases:
//   identity    distort, grade and display returning their input, with bloom, vignette, grain, dither, a LUT, depth of
//               field on tier high and the upscaled tap with sharpening on tier low, on an opaque and a transparent
//               canvas, against no hook;
//   grade       grade scaling the radiance by a parameter and by the frame's time (0.5 at the last frame, 2 s), against
//               Scene.exposure 0.5; and with the parameter changed by Scene.setScreenParam before the last frame;
//   display     display inverting the colour (1 − c), against 255 minus the plain frame's bytes (±1 for rounding);
//   distort     distort reading the scene 8 pixels to the right, with bloom and depth of field, against the plain
//               frame shifted (±1 for the uv's rounding);
//   combined    the shift, half-radiance grade and display inversion in one hook, against a half-exposed frame
//               shifted and inverted after readback (±1 for rounding);
//   scene read  grade returning sceneColorAt(c.uv) and display blacking the 16 pixel columns left of c.pixel.x = 16,
//               against the plain frame;
//   alternate   one engine drawing a hooked and a plain scene in turn across a canvas resize, against fresh engines.
// Every hooked frame also checks that nothing compiled late. ?backend=webgl2 runs every case on WebGL 2 (gl/screen-hooks.ts);
// a case it could not run would be listed in the harness's `skipped`. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/screen-hook-check/index.html --frames 3 [--url-params backend=webgl2]

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, generateLut, type Engine, type PostSettings, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { ScreenHookDesc } from '../../src/render/screen-hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.5, FRAMES = 4;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const skipped: string[] = [];
type Tier = 'low' | 'medium' | 'high';

const geometryMesh = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

const CONTENT = {
  textures: [],
  meshes: [
    buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] }),
    geometryMesh('box', box(1, 1, 1), 1), geometryMesh('ball', sphere(0.6, 24, 16), 2), geometryMesh('lamp', box(0.4, 0.4, 0.4), 3),
  ],
  materials: [
    { name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 },
    { name: 'red', baseColorFactor: [0.8, 0.2, 0.15, 1], roughnessFactor: 0.5 },
    { name: 'blue', baseColorFactor: [0.15, 0.3, 0.85, 1], roughnessFactor: 0.3, metallicFactor: 0.5 },
    { name: 'lamp', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [1, 0.8, 0.4], emissiveStrength: 8 },
  ],
  statics: [
    { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.2, 0.5, 0] }, { mesh: 2, position: [0.9, 0.6, -0.5] },
    { mesh: 3, position: [0.2, 1.6, 0.6] }, { mesh: 1, position: [2.4, 0.5, -2.5] },
  ],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
} as unknown as SceneContent;

interface Shot {
  readonly tier: Tier;
  readonly transparent?: boolean;
  readonly post?: Partial<PostSettings>;
  /** Give the engine a contrast LUT. */
  readonly lut?: boolean;
  readonly options?: SceneOptions;
  readonly exposure?: number;
  /** Called before each frame. */
  readonly frame?: (scene: Scene, frame: number) => void;
}

/** Plain post settings: no grain or dither, so a pixel's value is its own. */
const QUIET: Partial<PostSettings> = { dither: 0, grain: 0 };
/** Every output stage on. */
const BUSY: Partial<PostSettings> = { bloom: 0.05, vignette: 0.3, grain: 0.05, grainSeed: 7, dither: 1, lutStrength: 0.8, depthOfField: true, focusDistance: 4, aperture: 0.1, sharpen: 0.5 };

let late = 0;

function setPost(engine: Engine, post: Partial<PostSettings>): void {
  Object.assign(engine.post, post);
}

function contrastLut(): ReturnType<typeof generateLut> {
  return generateLut(16, (c) => { for (let k = 0; k < 3; k++) c[k] = c[k] * c[k] * (3 - 2 * c[k]); });
}

/** FRAMES frames of a fresh engine, the canvas read after the last. */
async function shot(s: Shot): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: s.tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND, ...(s.transparent ? { transparent: true } : {}) } as Parameters<typeof createEngine>[1]);
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  try {
    setPost(engine, s.post ?? {});
    if (s.lut) engine.setColorLut(contrastLut());
    const scene = await engine.createScene(CONTENT, { mergeStatics: false, ...s.options });
    if (s.exposure !== undefined) scene.exposure = s.exposure;
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      s.frame?.(scene, f);
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

const IDENTITY: ScreenHookDesc = {
  name: 'identity',
  wgsl: `fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }
fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }`,
};
// The time at the last frame is FRAMES × FIXED_DT = 2 s (the clock steps before a frame draws): × 0.5 there.
const GRADE: ScreenHookDesc = {
  name: 'grade', params: { gain: 'vec3f' },
  wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.gain * (c.time * 0.25); }',
};
const INVERT: ScreenHookDesc = { name: 'invert', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return 1.0 - color; }' };
const SHIFT = 8;
const DISTORT: ScreenHookDesc = { name: 'shift', wgsl: `fn distort(c: ScreenHookIn) -> vec2f { return c.uv + vec2f(${SHIFT}.0 / c.size.x, 0.0); }` };
const READ: ScreenHookDesc = {
  name: 'read',
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return sceneColorAt(c.uv); }
fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return select(color, vec3f(0.0), c.pixel.x < 16.0); }`,
};

/** Each pixel of `a` against `expect(x, y, channel)` over the columns [x0, x1). */
function compareWith(a: Uint8ClampedArray, expect: (x: number, y: number, k: number) => number, x0: number, x1: number, tolerance: number): { pixels: number; maxDiff: number; at: string } {
  let pixels = 0, maxDiff = 0, at = '';
  for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4;
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a[i + k] - expect(x, y, k)));
    if (d > maxDiff) maxDiff = d;
    if (d > tolerance) { pixels++; if (at.length < 200) at += `${x},${y}:${a[i]},${a[i + 1]},${a[i + 2]} `; }
  }
  return { pixels, maxDiff, at };
}

/** Distinct colours in an image: a check that it is a scene and not a cleared canvas. */
function colours(a: Uint8ClampedArray): number {
  const seen = new Set<number>();
  for (let i = 0; i < a.length; i += 4) seen.add((a[i] << 16) | (a[i + 1] << 8) | a[i + 2]);
  return seen.size;
}

/** One engine drawing `first` and `second` in turn, resized between the turns; the frames read at each. */
async function alternate(tier: Tier, sizes: readonly (readonly [number, number])[]): Promise<Uint8ClampedArray[]> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  try {
    setPost(engine, { ...QUIET, bloom: 0.05 });
    const plain = await engine.createScene(CONTENT, { mergeStatics: false });
    const hooked = await engine.createScene(CONTENT, { mergeStatics: false, screen: INVERT });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    const out: Uint8ClampedArray[] = [];
    let t = 0;
    for (const [w, h] of sizes) {
      engine.resize(w, h, 1);
      for (const scene of [hooked, plain]) {
        for (let f = 0; f < 2; f++) engine.frame(scene, camera, (t++) * 1000 * FIXED_DT);
        out.push(readCanvas(canvas));
      }
    }
    late = engine.stats.lateCompiles;
    hooked.destroy(); plain.destroy();
    return out;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  // identity: every stage on, both canvas variants, the three tiers (sharpened upscale on low, depth of field on high).
  for (const tier of ['low', 'medium', 'high'] as const) {
    for (const transparent of [false, true]) {
      const base: Shot = { tier, transparent, post: BUSY, lut: true };
      const plain = await shot(base);
      const hooked = await shot({ ...base, options: { screen: IDENTITY } });
      // On WebGL 2 the hooked output program is compiled on its own, and below full scale its filtered scene tap can land
      // an ulp away from the engine program's: hardware filtering's sub-texel weights turn that into 1 LSB on a few
      // pixels (about 0.1%; it happens with the distort stage left out too). Everywhere else the frames agree to the bit.
      const loose = BACKEND === 'webgl2' && tier === 'low';
      const d = diffImages(hooked, plain, W, loose ? 1 : 0), off = loose ? diffImages(hooked, plain, W).pixels : 0;
      check(`identity ${tier}${transparent ? ' transparent' : ''}`, d.pixels === 0 && off < W * H / 100 && late === 0 && colours(plain) > 1000, { ...d, off, late, colours: colours(plain) });
    }
  }
  for (const tier of ['medium', 'high'] as const) {
    // grade: a parameter and the time, against the exposure halved.
    const post = { ...QUIET, bloom: 0.05, vignette: 0.3 };
    const halved = await shot({ tier, post, exposure: 0.5 });
    const graded = await shot({ tier, post, options: { screen: GRADE, screenParams: { gain: [1, 1, 1] } } });
    const dg = diffImages(graded, halved, W);
    check(`grade ${tier}`, dg.pixels === 0 && late === 0, { ...dg, late });
    if (tier === 'medium') {
      // The gain starts at 2 and Scene.setScreenParam sets it to 1 before the last frame.
      const set = await shot({
        tier, post, options: { screen: GRADE, screenParams: { gain: [2, 2, 2] } },
        frame: (scene, f) => { if (f === FRAMES - 1) scene.setScreenParam('gain', 1, 1, 1); },
      });
      const dset = diffImages(set, halved, W);
      check('grade set', dset.pixels === 0 && late === 0, { ...dset, late });
    }
    // distort: the scene 8 pixels to the right, bloom and depth of field with it.
    const wide = { ...QUIET, bloom: 0.05, depthOfField: true, focusDistance: 4, aperture: 0.1 };
    const plain = await shot({ tier, post: wide });
    const shifted = await shot({ tier, post: wide, options: { screen: DISTORT } });
    const ds = compareWith(shifted, (x, y, k) => plain[(y * W + x + SHIFT) * 4 + k], 0, W - SHIFT, 1);
    check(`distort ${tier}`, ds.pixels === 0 && late === 0 && diffImages(shifted, plain, W).pixels > 1000, { ...ds, late });
  }
  for (const tier of ['low', 'medium'] as const) {
    // display: 1 − colour, against the plain bytes inverted.
    const plain = await shot({ tier, post: QUIET, lut: true });
    const inverted = await shot({ tier, post: QUIET, lut: true, options: { screen: INVERT } });
    const di = compareWith(inverted, (x, y, k) => 255 - plain[(y * W + x) * 4 + k], 0, W, 1);
    check(`display ${tier}`, di.pixels === 0 && late === 0, { ...di, late });
  }
  {
    // Use the ordinary renderer for the HDR reference. Shift and invert its bytes
    // after tone mapping and the LUT, keeping the clamped right edge out of the comparison.
    const screen: ScreenHookDesc = {
      name: 'combined', params: GRADE.params, wgsl: [DISTORT.wgsl, GRADE.wgsl, INVERT.wgsl].join('\n'),
    };
    const base: Shot = { tier: 'medium', post: { ...QUIET, bloom: 0.05, vignette: 0 }, lut: true };
    const plain = await shot({ ...base, exposure: 0.5 });
    const combined = await shot({ ...base, options: { screen, screenParams: { gain: [1, 1, 1] } } });
    const d = compareWith(combined, (x, y, k) => 255 - plain[(y * W + x + SHIFT) * 4 + k], 0, W - SHIFT, 1);
    check('combined', d.pixels === 0 && late === 0 && colours(plain) > 1000, { ...d, late });
  }
  {
    // scene read: sceneColorAt(c.uv) for the radiance, and the pixel centre.
    const post = { ...QUIET, sharpen: 0 };
    const plain = await shot({ tier: 'medium', post });
    const read = await shot({ tier: 'medium', post, options: { screen: READ } });
    const right = compareWith(read, (x, y, k) => plain[(y * W + x) * 4 + k], 16, W, 0);
    const left = compareWith(read, () => 0, 0, 16, 0);
    check('scene read', right.pixels === 0 && left.pixels === 0 && late === 0, { right: right.pixels, rightAt: right.at, left: left.pixels, leftAt: left.at, late });
  }
  {
    // alternate: a hooked and a plain scene in one engine, across a resize, against fresh engines at the size.
    const sizes = [[W, H], [W / 2, H / 2], [W, H]] as const;
    const frames = await alternate('medium', sizes);
    const lateAlternate = late;
    const plain = await shot({ tier: 'medium', post: { ...QUIET, bloom: 0.05 } });
    const inverted = await shot({ tier: 'medium', post: { ...QUIET, bloom: 0.05 }, options: { screen: INVERT } });
    // The frames at full size, before and after the half-size turn (which only has to draw without errors).
    const results = [frames[0], frames[1], frames[4], frames[5]].map((f, i) => diffImages(f, i % 2 === 0 ? inverted : plain, W, 1));
    check('alternate', results.every((r) => r.pixels === 0) && lateAlternate === 0 && frames[2].length === (W / 2) * (H / 2) * 4, { results: results.map((r) => `${r.pixels}/${r.maxDiff} ${r.at}`).join('; '), late: lateAlternate });
  }
  const z = (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza;
  z.stats.backend = BACKEND;
  z.stats.skipped = skipped;
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
