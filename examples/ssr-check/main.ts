// GPU check of screen-space reflections (plan 0.6.0, "Temporal antialiasing and screen-space reflections"; 55's
// contract v1: engine.post.ssr, ssrSteps, ssrMaxDistance, ssrThickness, ssrResolution, engine.caps.ssr, stats.ssr).
// The expected reflections come from the CPU twin of the trace and composite (examples/support/ssr/ssr-math.ts) run on the same
// scenes cast exactly on the CPU (expected.ts, layout.ts), never from what the engine draws. Images use the linear tone
// mapper (toneMapper 'none') with dither 0, so a display byte decodes to the radiance drawn, and the SSR's share of a
// pixel is the linear difference D = on − off of one frame drawn both ways. In the twin, D = confidence × (weight ×
// hit − environment term); the floors are white metal (specular weight 1 at every angle) and the markers emit
// MARKER_RADIANCE, so D divided by its largest value on a patch is the twin's confidence of a marker.
//
// Reference sequences and tolerances, pinned before any tuning:
//   mirror        two props over a polished and a matte patch at heights 0.8 and 1.4, fixed oblique camera,
//                 ssrResolution 1. Visible: D reaches 0.25 on the polished patch (designed contrast 0.7 − at most the
//                 0.2 environment). Where: the pixels with D ≥ ½ of its largest value against the twin's pixels with
//                 confidence ≥ ½, IoU ≥ (A − P)/(A + P) for the twin's area A and boundary P (rasterisation moves a
//                 boundary by up to one pixel). At the mirror: the centroid inside the projection of the prop
//                 mirrored across y = 0. Moves: raising the props moves the centroid down by the twin's distance ±3 px.
//                 Matte (roughness above SSR_MAX_ROUGHNESS): within 1 step of SSR off (the twin leaves it exactly
//                 as it was; 1 step for another shader variant's rounding), its edge pixels left out.
//   resolution    stats.ssr.traceWidth/Height equal ssrTraceSize of the render size at 1 and 0.5, and 0 when off; the
//                 reflection at 0.5 against the twin traced at 0.5, the same IoU floor.
//   memory        targetBytes rises with SSR on, more at resolution 1 than 0.5, and returns to its value when off.
//   compiles      SSR on before the scene loads: lateCompiles 0 through every toggle, and on an engine allowed to
//                 draw straight into the canvas every frame with SSR on goes the HDR way (stats.direct false). Turned
//                 on later: no late compile after the first enabled frame. The other engines here draw the HDR way
//                 throughout, so on − off is the reflection alone.
//   map (e)       an orthographic strategy-map pan: towers behind three water patches (roughness 0.02, 0.4, 0.7) leave
//                 the top of the screen while the water stays. TAA off: the reflection's sum on the polished water,
//                 relative to the first frame, within 0.15 of the twin's at every second frame (the edge fade,
//                 SSR_EDGE_FADE, and the exit); roughness 0.4 against 0.02 within 0.25 of the twin's ratio (its
//                 environment term differs); roughness 0.7 within 1 step of SSR off; once the twin sees no tower, the
//                 water within 1 step of SSR off. TAA on: the reflection present after 16 frames (its sum ≥ 0.7 of
//                 the TAA-off frame's), and 40 frames after the pan the water within 2 steps of TAA with SSR off
//                 (history decays by 1 − TAA_ALPHA a frame: 0.9^55 of a full step range is below one step, plus one
//                 for rounding).
//   both          TAA and SSR on, still camera, 24 frames: the reflection against the twin, IoU floor with a two-pixel
//                 band (the temporal resolve's jitter widens a boundary by one more pixel); stats.taa and stats.ssr
//                 both live.
//   views         two half-screen views with SSR against single-camera engines of the half's size: equal to the bit.
//   transparent   a transparent canvas: alpha with SSR on equal to SSR off everywhere, 0 where nothing is drawn.
//   support       engine.caps.ssr: true on WebGPU and on WebGL 2 with float colour targets. On WebGL 2 without them
//                 (EXT_color_buffer_float off) it is false, turning SSR on is reported once through onError and the
//                 frame is the one without it.
// A case whose API is missing fails with the missing names. ?backend=webgl2 runs every case on WebGL 2.
// ?report=1 publishes every check with its numbers in __zorza.stats.checks without failing the page, and ?dry=1 runs
// the cases without the API check (examples/shared/temporal-page.ts). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/ssr-check/index.html --frames 3 [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { Camera, Engine, Scene, SceneContent } from '../../src/engine.ts';
import { TAA_ALPHA } from '../../src/render/taa-math.ts';
import { SSR_MAX_ROUGHNESS, ssrTraceSize } from '../support/ssr/ssr-math.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, harness } from '../lifecycle/harness.ts';
import {
  BACKEND, POST_DEFAULTS, capsOf, errorsOf, finish, isDirect, MissingApi, pendUnlessSupported, need, open, postOf, read, reportError, runCase, skipped, ssrStats, taaStats,
  tick, type Opened,
} from '../shared/temporal-page.ts';
import { centroid, countMask, decodeSrgbByte, iouFloor, maskIoU, pixelDiff, projectToPixels } from '../shared/temporal-measures.ts';
import { castFrame, expectedReflection, reflectionMask, type ExpectedScene } from './expected.ts';
import {
  ENV_INTENSITY, MAP_HEIGHT, MAP_HOLD_FRAMES, MAP_OFFSET, MAP_PAN_FRAMES, MARKER_RADIANCE, MIRROR_EYE, MIRROR_EYE_B, MIRROR_HEIGHTS,
  MIRROR_PROP_HALF, MIRROR_TARGET, mapScene, mapTarget, mirrorProps, mirrorScene, type Vec3,
} from './layout.ts';

const W = 320, H = 240;
const TRACE = { steps: POST_DEFAULTS.ssrSteps, maxDistance: POST_DEFAULTS.ssrMaxDistance, thickness: POST_DEFAULTS.ssrThickness };

// ---- Content

const floorQuad = buildMesh({ name: 'floor', positions: [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5], indices: [0, 2, 1, 0, 3, 2] });
const unitBox = (() => { const g = box(1, 1, 1); return buildMesh({ name: 'box', positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices }); })();

/** The engine's content for an expected scene: its floor patches (white metal at their roughness) and marker boxes. */
function contentOf(s: ExpectedScene): SceneContent {
  const materials: Record<string, unknown>[] = s.floor.map((f, i) => ({ name: `floor${i}`, baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: f.roughness }));
  const marker = materials.length;
  materials.push({ name: 'marker', baseColorFactor: [0, 0, 0, 1], emissiveFactor: [1, 1, 1], emissiveStrength: MARKER_RADIANCE, roughnessFactor: 1, metallicFactor: 0 });
  const statics: Record<string, unknown>[] = s.floor.map((f, i) => ({
    mesh: 0, position: [(f.x0 + f.x1) / 2, 0, (f.z0 + f.z1) / 2], scale: [f.x1 - f.x0, 1, f.z1 - f.z0], materials: [i],
  }));
  for (const b of s.boxes) statics.push({ mesh: 1, position: [...b.center], scale: [b.half[0] * 2, b.half[1] * 2, b.half[2] * 2], materials: [marker] });
  return { textures: [], meshes: [floorQuad, unitBox], materials, statics, lights: [] } as unknown as SceneContent;
}

async function sceneFor(o: Opened, s: ExpectedScene): Promise<Scene> {
  o.engine.post.toneMapper = 'none';
  const scene = await o.engine.createScene(contentOf(s), { mergeStatics: false });
  scene.envIntensity = ENV_INTENSITY;
  return scene;
}

function mirrorCamera(engine: Engine, eye: Vec3 = MIRROR_EYE): Camera {
  const camera = engine.createCamera();
  lookAt(camera, eye[0], eye[1], eye[2], MIRROR_TARGET[0], MIRROR_TARGET[1], MIRROR_TARGET[2]);
  return camera;
}

function mapCamera(engine: Engine): Camera {
  return engine.createCamera({ projection: 'orthographic', height: MAP_HEIGHT, near: 0.1, far: 100 });
}

function aimMap(camera: Camera, f: number): void {
  const t = mapTarget(f);
  lookAt(camera, t[0] + MAP_OFFSET[0], t[1] + MAP_OFFSET[1], t[2] + MAP_OFFSET[2], t[0], t[1], t[2]);
}

// ---- Measures

const linearLuma = (px: Uint8ClampedArray, p: number): number => {
  const i = p * 4;
  return 0.2126 * decodeSrgbByte(px[i]) + 0.7152 * decodeSrgbByte(px[i + 1]) + 0.0722 * decodeSrgbByte(px[i + 2]);
};

/** D = on − off per pixel, in linear light. */
function linearDifference(on: Uint8ClampedArray, off: Uint8ClampedArray): Float32Array {
  const d = new Float32Array(W * H);
  for (let p = 0; p < W * H; p++) d[p] = linearLuma(on, p) - linearLuma(off, p);
  return d;
}

/** Pixels of the cast frame on floor whose roughness is in [lo, hi), eroded by `erode` pixels (their edges left out). */
function floorRegion(frame: ReturnType<typeof castFrame>, lo: number, hi: number, erode = 0): Uint8Array {
  const m = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) {
    const r = frame.surface[p * 4 + 2];
    if (frame.depth[p] > 0 && frame.surface[p * 4 + 3] > 0 && r >= lo && r < hi) m[p] = 1;
  }
  if (erode === 0) return m;
  const out = new Uint8Array(W * H);
  for (let y = erode; y < H - erode; y++) for (let x = erode; x < W - erode; x++) {
    let all = true;
    for (let dy = -erode; dy <= erode && all; dy++) for (let dx = -erode; dx <= erode; dx++) if (!m[(y + dy) * W + x + dx]) { all = false; break; }
    if (all) out[y * W + x] = 1;
  }
  return out;
}

/** Pixels of `region` where D ≥ half its largest value there, and that value. */
function halfMask(d: Float32Array, region: Uint8Array): { mask: Uint8Array; max: number } {
  let max = 0;
  for (let p = 0; p < d.length; p++) if (region[p] && d[p] > max) max = d[p];
  const mask = new Uint8Array(d.length);
  if (max > 0) for (let p = 0; p < d.length; p++) if (region[p] && d[p] >= 0.5 * max) mask[p] = 1;
  return { mask, max };
}

function maxStep(a: Uint8ClampedArray, b: Uint8ClampedArray, region: Uint8Array): number {
  let m = 0;
  for (let p = 0; p < region.length; p++) if (region[p]) m = Math.max(m, pixelDiff(a, b, p));
  return m;
}

/** The mirrored prop's projection, as a pixel rectangle. */
function mirrorRect(camera: Camera, center: Vec3): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const dx of [-1, 1]) for (const dy of [-1, 1]) for (const dz of [-1, 1]) {
    const q = projectToPixels(camera.viewProj, center[0] + dx * MIRROR_PROP_HALF, -center[1] + dy * MIRROR_PROP_HALF, center[2] + dz * MIRROR_PROP_HALF, W, H);
    if (q === null) continue;
    x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);
  }
  return [x0, y0, x1, y1];
}

const fix = (v: number, d = 3): number => +v.toFixed(d);

// ---- Cases

async function support(): Promise<void> {
  await runCase('caps', async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine), stats = ssrStats(o.engine)!;
      const defaults = post.ssr === POST_DEFAULTS.ssr && post.ssrSteps === POST_DEFAULTS.ssrSteps && post.ssrMaxDistance === POST_DEFAULTS.ssrMaxDistance
        && post.ssrThickness === POST_DEFAULTS.ssrThickness && post.ssrResolution === POST_DEFAULTS.ssrResolution;
      check('caps.ssr and defaults', capsOf(o.engine).ssr === true && defaults && stats.traceWidth === 0 && stats.traceHeight === 0, {
        caps: String(capsOf(o.engine).ssr), ssr: post.ssr, steps: post.ssrSteps, maxDistance: post.ssrMaxDistance, thickness: post.ssrThickness,
        resolution: post.ssrResolution, traceWidth: stats.traceWidth, traceHeight: stats.traceHeight,
      });
    } finally { o.close(); }
  });
  if (BACKEND !== 'webgl2') { skipped.push('SDR support: WebGL 2 only (no EXT_color_buffer_float)'); return; }
  await runCase('SDR path: reported once, frame unchanged', async () => {
    const o = await open(W, H, { disable: ['EXT_color_buffer_float'] });
    try {
      // Only caps.ssr is needed here: a backend that does not draw SSR reports it and leaves the frame.
      if (typeof capsOf(o.engine).ssr !== 'boolean') throw new MissingApi(['engine.caps.ssr']);
      const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
      const camera = mirrorCamera(o.engine);
      // Settled first: what a first frame prepares (the environment) can change the image after it.
      for (let f = 0; f < 3; f++) o.engine.frame(scene, camera, f * 16);
      const off = read(o);
      postOf(o.engine).ssr = true;
      let on: Uint8ClampedArray | null = null;
      for (let f = 3; f <= 5; f++) { o.engine.frame(scene, camera, f * 16); on = read(o); }
      const said = o.reports.filter((m) => /ssr|screen-space reflection/i.test(m));
      const d = diffImages(on!, off, W);
      check('SDR path: reported once, frame unchanged', capsOf(o.engine).ssr === false && said.length === 1 && d.pixels === 0,
        { caps: String(capsOf(o.engine).ssr), reports: said.length, said: said.join(' | ').slice(0, 200), ...d });
      scene.destroy();
    } finally { o.close(); }
  });
}

/** SSR off by its setting draws what an engine that never mentions it draws. */
async function offIsStock(): Promise<void> {
  await runCase('off equals stock', async () => {
    const shots: { px: Uint8ClampedArray; direct: string }[] = [];
    for (const explicit of [false, true]) {
      const o = await open(W, H);
      try {
        // No API check: setting post.ssr off must cost nothing whether or not the backend draws SSR yet.
        if (explicit) postOf(o.engine).ssr = false;
        const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
        const camera = mirrorCamera(o.engine);
        const direct: boolean[] = [];
        for (let f = 0; f < 2; f++) { o.engine.frame(scene, camera, f * 16); direct.push(isDirect(o.engine)); }
        shots.push({ px: read(o), direct: direct.join() });
        scene.destroy();
      } finally { o.close(); }
    }
    const d = diffImages(shots[1].px, shots[0].px, W);
    check('off equals stock', d.pixels === 0 && shots[0].direct === shots[1].direct, { ...d, stock: shots[0].direct, off: shots[1].direct });
  });
}

/** The mirror scene at height h: reflection against the twin, the matte patch, compiles and the HDR way. */
async function mirror(h: number): Promise<{ gpu: [number, number] | null; twin: [number, number] | null } | null> {
  let result: { gpu: [number, number] | null; twin: [number, number] | null } | null = null;
  await runCase(`mirror ${h}`, async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine);
      post.ssrResolution = 1;
      const scene = await sceneFor(o, mirrorScene(h));
      const camera = mirrorCamera(o.engine);
      o.engine.frame(scene, camera, 0);
      o.engine.frame(scene, camera, 16);
      const off = read(o);
      post.ssr = true;
      o.engine.frame(scene, camera, 32);
      const late1 = o.engine.stats.lateCompiles;
      o.engine.frame(scene, camera, 48);
      const on = read(o);
      post.ssr = false; o.engine.frame(scene, camera, 64);
      post.ssr = true; o.engine.frame(scene, camera, 80);
      const late2 = o.engine.stats.lateCompiles;
      // The twin on the same camera (TAA off: the projection as drawn is the camera's own).
      const frame = castFrame(mirrorScene(h), camera, W, H);
      const expected = reflectionMask(expectedReflection(frame, camera.proj, TRACE, 1), 0.5);
      const polished = floorRegion(frame, 0, SSR_MAX_ROUGHNESS), matte = floorRegion(frame, SSR_MAX_ROUGHNESS, 2, 1);
      const d = linearDifference(on, off);
      const { mask, max } = halfMask(d, polished);
      const iou = maskIoU(mask, expected), floor = iouFloor(expected, W, H, 1);
      const gpuAt = centroid(mask, W), twinAt = centroid(expected, W);
      const rect = mirrorRect(camera, mirrorProps(h)[0]);
      const inRect = gpuAt !== null && gpuAt[0] >= rect[0] - 1 && gpuAt[0] <= rect[2] + 1 && gpuAt[1] >= rect[1] - 1 && gpuAt[1] <= rect[3] + 1;
      check(`mirror ${h}: visible`, max >= 0.25, { max: fix(max) });
      check(`mirror ${h}: where the twin puts it`, countMask(expected) >= 100 && iou >= floor, { iou: fix(iou), floor: fix(floor), gpuArea: countMask(mask), twinArea: countMask(expected) });
      check(`mirror ${h}: at the mirrored prop`, inRect, { at: gpuAt?.map((v) => fix(v, 1)).join() ?? 'none', rect: rect.map((v) => fix(v, 1)).join() });
      check(`mirror ${h}: matte keeps its environment`, maxStep(on, off, matte) <= 1, { maxStep: maxStep(on, off, matte), pixels: countMask(matte) });
      check(`mirror ${h}: no late compile after the first enable`, late2 === late1 && errorsOf(o.engine).gpu === 0,
        { lateAtFirstEnable: late1, lateAfter: late2, gpu: errorsOf(o.engine).gpu });
      result = { gpu: gpuAt, twin: twinAt };
      scene.destroy();
    } finally { o.close(); }
  });
  return result;
}

async function mirrors(): Promise<void> {
  const low = await mirror(MIRROR_HEIGHTS[0]), high = await mirror(MIRROR_HEIGHTS[1]);
  if (low === null || high === null || low.gpu === null || high.gpu === null || low.twin === null || high.twin === null) {
    check('mirror: moves with the prop', false, { reason: 'a height had no reflection' });
    return;
  }
  const gpuDy = high.gpu[1] - low.gpu[1], twinDy = high.twin[1] - low.twin[1];
  check('mirror: moves with the prop', Math.sign(gpuDy) === Math.sign(twinDy) && Math.abs(gpuDy - twinDy) <= 3, { gpuDy: fix(gpuDy, 1), twinDy: fix(twinDy, 1) });
}

async function resolution(): Promise<void> {
  await runCase('resolution', async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine);
      const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
      const camera = mirrorCamera(o.engine);
      o.engine.frame(scene, camera, 0);
      o.engine.frame(scene, camera, 8);
      const off = read(o), bytesOff = o.engine.stats.targetBytes, sizeOff = { ...ssrStats(o.engine)! };
      post.ssr = true; post.ssrResolution = 0.5;
      o.engine.frame(scene, camera, 16);
      const half = read(o), bytesHalf = o.engine.stats.targetBytes, sizeHalf = { ...ssrStats(o.engine)! };
      post.ssrResolution = 1;
      o.engine.frame(scene, camera, 32);
      const bytesFull = o.engine.stats.targetBytes, sizeFull = { ...ssrStats(o.engine)! };
      post.ssr = false;
      o.engine.frame(scene, camera, 48);
      const bytesAfter = o.engine.stats.targetBytes, sizeAfter = { ...ssrStats(o.engine)! };
      const [hw, hh] = ssrTraceSize(W, H, 0.5), [fw, fh] = ssrTraceSize(W, H, 1);
      check('resolution: trace sizes', sizeOff.traceWidth === 0 && sizeOff.traceHeight === 0 && sizeHalf.traceWidth === hw && sizeHalf.traceHeight === hh
        && sizeFull.traceWidth === fw && sizeFull.traceHeight === fh && sizeAfter.traceWidth === 0,
        { off: `${sizeOff.traceWidth}x${sizeOff.traceHeight}`, half: `${sizeHalf.traceWidth}x${sizeHalf.traceHeight}`, full: `${sizeFull.traceWidth}x${sizeFull.traceHeight}`, after: `${sizeAfter.traceWidth}x${sizeAfter.traceHeight}`, want: `${hw}x${hh}, ${fw}x${fh}` });
      check('memory: targetBytes', bytesHalf > bytesOff && bytesFull > bytesHalf && bytesAfter === bytesOff,
        { off: bytesOff, half: bytesHalf, full: bytesFull, after: bytesAfter, halfPerPixel: fix((bytesHalf - bytesOff) / (W * H), 2), fullPerPixel: fix((bytesFull - bytesOff) / (W * H), 2) });
      const frame = castFrame(mirrorScene(MIRROR_HEIGHTS[0]), camera, W, H);
      const expected = reflectionMask(expectedReflection(frame, camera.proj, TRACE, 0.5), 0.5);
      const { mask } = halfMask(linearDifference(half, off), floorRegion(frame, 0, SSR_MAX_ROUGHNESS));
      const iou = maskIoU(mask, expected), floor = iouFloor(expected, W, H, 1);
      check('resolution 0.5: where the twin puts it', countMask(expected) >= 100 && iou >= floor, { iou: fix(iou), floor: fix(floor), gpuArea: countMask(mask), twinArea: countMask(expected) });
      scene.destroy();
    } finally { o.close(); }
  });
}

async function compiles(): Promise<void> {
  await runCase('on before load: no late compile', async () => {
    // Allowed to draw straight into the canvas: frames with SSR on must go the HDR way, the others may not.
    const o = await open(W, H, { direct: true });
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine);
      post.ssr = true;
      const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
      const camera = mirrorCamera(o.engine);
      const pattern = [true, true, false, true, false, false, true], ways: boolean[] = [];
      pattern.forEach((on, f) => { post.ssr = on; o.engine.frame(scene, camera, f * 16); ways.push(isDirect(o.engine)); });
      check('on before load: no late compile', errorsOf(o.engine).late === 0 && errorsOf(o.engine).gpu === 0, errorsOf(o.engine));
      check('SSR frames go the HDR way', pattern.every((on, f) => !on || !ways[f]) && ways.some((w) => w), { ssr: pattern.join(), direct: ways.join() });
      scene.destroy();
    } finally { o.close(); }
  });
}

/** The map pan (plan item e), TAA off then on. */
async function mapPan(): Promise<void> {
  const total = MAP_PAN_FRAMES + MAP_HOLD_FRAMES;
  const s = mapScene();
  let offEarly = 0;
  await runCase('map, TAA off', async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine);
      post.ssrResolution = 1;
      const scene = await sceneFor(o, s);
      const camera = mapCamera(o.engine);
      let worstCurve = 0, worstAt = -1, ratio = 0, twinRatio = 0, rough07 = 0, gone = -1, goneStep = 0, base = 0, twinBase = 0;
      for (let f = 0; f <= total; f++) {
        aimMap(camera, f);
        post.ssr = true;
        o.engine.frame(scene, camera, f * 32);
        const on = read(o);
        post.ssr = false;
        o.engine.frame(scene, camera, f * 32 + 16);
        const off = read(o);
        if (f % 2 !== 0 && f !== total) continue;
        const frame = castFrame(s, camera, W, H);
        const twin = expectedReflection(frame, camera.proj, TRACE, 1);
        const water = [floorRegion(frame, 0, 0.1), floorRegion(frame, 0.1, 0.5), floorRegion(frame, 0.5, 2, 1)];
        const d = linearDifference(on, off);
        let g0 = 0, g1 = 0, t0 = 0, t1 = 0;
        for (let p = 0; p < W * H; p++) {
          if (water[0][p]) { g0 += d[p]; t0 += twin[p]; }
          if (water[1][p]) { g1 += d[p]; t1 += twin[p]; }
        }
        rough07 = Math.max(rough07, maxStep(on, off, water[2]));
        if (f === 0) {
          base = g0; twinBase = t0;
          ratio = g0 > 0 ? g1 / g0 : 0; twinRatio = t0 > 0 ? t1 / t0 : 0;
        }
        if (f === 16) offEarly = g0;
        if (base > 0 && twinBase > 0) {
          const off = Math.abs(g0 / base - t0 / twinBase);
          if (off > worstCurve) { worstCurve = off; worstAt = f; }
        }
        if (t0 === 0 && t1 === 0) {
          if (gone < 0) gone = f;
          const lake = new Uint8Array(W * H);
          for (let p = 0; p < W * H; p++) lake[p] = water[0][p] | water[1][p];
          goneStep = Math.max(goneStep, maxStep(on, off, lake));
        }
      }
      check('map: roughness response', base > 0 && Math.abs(ratio - twinRatio) <= 0.25 && rough07 <= 1, { ratio: fix(ratio), twinRatio: fix(twinRatio), rough07 });
      check('map: edge fade follows the twin', base > 0 && twinBase > 0 && worstCurve <= 0.15, { worst: fix(worstCurve), at: worstAt });
      check('map: back to the environment once the towers leave', gone >= 0 && goneStep <= 1, { goneAt: gone, maxStep: goneStep });
      check('map: compiles', errorsOf(o.engine).gpu === 0, errorsOf(o.engine));
      scene.destroy();
    } finally { o.close(); }
  });
  await runCase('map, TAA on', async () => {
    // Two engines in step, both with TAA: SSR on and SSR off.
    const runs = await Promise.all([open(W, H), open(W, H)]);
    try {
      for (const o of runs) { need(o.engine, 'ssr'); need(o.engine, 'taa'); }
      const scenes = await Promise.all(runs.map((o) => sceneFor(o, s)));
      const cams = runs.map((o) => mapCamera(o.engine));
      runs.forEach((o, i) => { const p = postOf(o.engine); p.taa = true; p.ssr = i === 0; p.ssrResolution = 1; });
      let early = 0, endStep = -1;
      for (let f = 0; f <= total; f++) {
        const shots = runs.map((o, i) => { aimMap(cams[i], f); o.engine.frame(scenes[i], cams[i], f * 16); return read(o); });
        if (f === 16 || f === total) {
          const frame = castFrame(s, cams[0], W, H);
          const water = floorRegion(frame, 0, 0.1);
          if (f === 16) { const d = linearDifference(shots[0], shots[1]); for (let p = 0; p < W * H; p++) if (water[p]) early += d[p]; }
          else { const lake = floorRegion(frame, 0, 0.5); endStep = maxStep(shots[0], shots[1], lake); }
        }
      }
      check('map with TAA: reflection present', offEarly > 0 && early >= 0.7 * offEarly, { early: fix(early, 1), taaOff: fix(offEarly, 1) });
      check('map with TAA: back to the environment after the pan', endStep >= 0 && endStep <= 2, { maxStep: endStep, alpha: TAA_ALPHA });
      scenes.forEach((sc) => sc.destroy());
    } finally { runs.forEach((o) => o.close()); }
  });
}

async function both(): Promise<void> {
  await runCase('TAA and SSR together', async () => {
    const runs = await Promise.all([open(W, H), open(W, H)]);
    try {
      for (const o of runs) { need(o.engine, 'ssr'); need(o.engine, 'taa'); }
      const h = MIRROR_HEIGHTS[0];
      const scenes = await Promise.all(runs.map((o) => sceneFor(o, mirrorScene(h))));
      const cams = runs.map((o) => mirrorCamera(o.engine));
      runs.forEach((o, i) => { const p = postOf(o.engine); p.taa = true; p.ssr = i === 0; p.ssrResolution = 1; });
      let shots: Uint8ClampedArray[] = [];
      for (let f = 0; f < 24; f++) shots = runs.map((o, i) => { o.engine.frame(scenes[i], cams[i], f * 16); return read(o); });
      const frame = castFrame(mirrorScene(h), cams[1], W, H);
      const expected = reflectionMask(expectedReflection(frame, cams[1].proj, TRACE, 1), 0.5);
      const { mask } = halfMask(linearDifference(shots[0], shots[1]), floorRegion(frame, 0, SSR_MAX_ROUGHNESS));
      const iou = maskIoU(mask, expected), floor = iouFloor(expected, W, H, 2);
      const t = taaStats(runs[0].engine)!, r = ssrStats(runs[0].engine)!;
      check('TAA and SSR together', iou >= floor && t.historyFrames > 0 && r.traceWidth === W && !isDirect(runs[0].engine) && errorsOf(runs[0].engine).gpu === 0,
        { iou: fix(iou), floor: fix(floor), historyFrames: t.historyFrames, traceWidth: r.traceWidth, direct: isDirect(runs[0].engine), ...errorsOf(runs[0].engine) });
      scenes.forEach((sc) => sc.destroy());
    } finally { runs.forEach((o) => o.close()); }
  });
}

async function views(): Promise<void> {
  await runCase('views against isolated renders', async () => {
    const half = W / 2;
    const refs: Uint8ClampedArray[] = [];
    for (const eye of [MIRROR_EYE, MIRROR_EYE_B]) {
      const o = await open(half, H);
      try {
        need(o.engine, 'ssr');
        // Views always draw the HDR way (direct-pass.ts): the single-camera references do too.
        o.engine.post.directOutput = false;
        Object.assign(postOf(o.engine), { ssr: true, ssrResolution: 1 });
        const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
        const camera = mirrorCamera(o.engine, eye);
        o.engine.frame(scene, camera, 0); o.engine.frame(scene, camera, 16);
        refs.push(read(o));
        scene.destroy();
      } finally { o.close(); }
    }
    const o = await open(W, H);
    try {
      need(o.engine, 'ssr');
      o.engine.post.directOutput = false;
      Object.assign(postOf(o.engine), { ssr: true, ssrResolution: 1 });
      const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
      const a = mirrorCamera(o.engine), b = mirrorCamera(o.engine, MIRROR_EYE_B);
      const list = await o.engine.prepareViews(scene, [{ camera: a, rect: { x: 0, y: 0, width: half, height: H } }, { camera: b, rect: { x: half, y: 0, width: half, height: H } }]);
      o.engine.frameViews(scene, list, 0); o.engine.frameViews(scene, list, 16);
      const p = read(o);
      const sub = (x0: number): Uint8ClampedArray => {
        const out = new Uint8ClampedArray(half * H * 4);
        for (let y = 0; y < H; y++) out.set(p.subarray((y * W + x0) * 4, (y * W + x0 + half) * 4), y * half * 4);
        return out;
      };
      const da = diffImages(sub(0), refs[0], half), db = diffImages(sub(half), refs[1], half);
      check('views: left equals its isolated render', da.pixels === 0, da);
      check('views: right equals its isolated render', db.pixels === 0 && errorsOf(o.engine).late === 0 && errorsOf(o.engine).gpu === 0, { ...db, ...errorsOf(o.engine) });
      list.release(); scene.destroy();
    } finally { o.close(); }
  });
}

async function transparent(): Promise<void> {
  await runCase('transparent canvas', async () => {
    const o = await open(W, H, { transparent: true });
    try {
      need(o.engine, 'ssr');
      const post = postOf(o.engine);
      post.ssrResolution = 1;
      const scene = await sceneFor(o, mirrorScene(MIRROR_HEIGHTS[0]));
      const camera = mirrorCamera(o.engine);
      o.engine.frame(scene, camera, 0);
      o.engine.frame(scene, camera, 8);
      const off = read(o);
      post.ssr = true;
      o.engine.frame(scene, camera, 16);
      const on = read(o);
      const frame = castFrame(mirrorScene(MIRROR_HEIGHTS[0]), camera, W, H);
      let alphaDiff = 0, emptyAlpha = 0, floorAlpha = 255;
      const solid = floorRegion(frame, 0, 2, 1);
      for (let p = 0; p < W * H; p++) {
        alphaDiff = Math.max(alphaDiff, Math.abs(on[p * 4 + 3] - off[p * 4 + 3]));
        // Nothing drawn at this pixel or its neighbours: coverage 0.
        let empty = true;
        for (let dy = -1; dy <= 1 && empty; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = (p % W) + dx, y = ((p / W) | 0) + dy;
          if (x >= 0 && y >= 0 && x < W && y < H && frame.depth[y * W + x] > 0) { empty = false; break; }
        }
        if (empty) emptyAlpha = Math.max(emptyAlpha, on[p * 4 + 3]);
        if (solid[p]) floorAlpha = Math.min(floorAlpha, on[p * 4 + 3]);
      }
      check('transparent canvas: coverage kept', alphaDiff === 0 && emptyAlpha === 0 && floorAlpha === 255, { alphaDiff, emptyAlpha, floorAlpha });
      scene.destroy();
    } finally { o.close(); }
  });
}

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  // Until a backend draws SSR (engine.caps.ssr), its checks wait, except what holds without it.
  await pendUnlessSupported('ssr', ['SDR path', 'off equals stock']);
  await support();
  await offIsStock();
  await mirrors();
  await resolution();
  await compiles();
  await mapPan();
  await both();
  await views();
  await transparent();
  finish();
  tick();
}

main().catch(reportError);
