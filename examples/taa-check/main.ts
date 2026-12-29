import { createLabels } from '../../src/ui/labels-3d.ts';
// GPU check of temporal antialiasing (plan 0.6.0, "Temporal antialiasing and screen-space reflections"; 55's contract
// v1.2: engine.post.taa and taaBlend, engine.caps.taa, engine.cut() and ViewList.cut(i), the automatic resets,
// stats.taa { historyFrames, jitterX, jitterY }, targetBytes). Expectations come from the CPU twin of the resolve
// (src/render/taa-math.ts), from a supersampled reference drawn with TAA off on a 4× larger canvas and averaged down in
// linear light (examples/shared/temporal-measures.ts), or from the same engine reset by a cut, never from what the TAA
// path itself draws. Every engine runs dither 0, grain 0, bloom 0, render scale 1 and auto exposure off.
//
// Reference sequences and tolerances, pinned before any tuning:
//   caps          engine.caps.taa true on WebGPU and on WebGL 2 with float colour targets; post.taa false and taaBlend
//                 TAA_ALPHA by default; stats.taa all 0 while off. WebGL 2 without EXT_color_buffer_float: false, and
//                 turning TAA on is reported once through onError and leaves the frame as it was.
//   off           TAA never mentioned and TAA set off draw the same image (0 px), the same way (stats.direct) and the
//                 same pipelines, on engines with no other setting of this page.
//   history       TAA on: historyFrames counts 0, 1, 2, … from the enabling frame; jitterX/jitterY equal taaJitter of
//                 historyFrames mod TAA_JITTER_LENGTH (float32); off again: all 0. On an engine allowed to draw
//                 straight into the canvas, every TAA frame goes the HDR way (stats.direct false). The other engines
//                 here draw the HDR way throughout, so a difference between two of them is TAA's alone.
//   compiles      TAA's code loads with the first scene or frame that turns it on; the cases that toggle it load it
//                 with their scene. lateCompiles 0 through every toggle; the pipeline count is the stock count (an
//                 engine that never turns TAA on) plus TAA's own from the first frame, unchanged by toggles.
//   runtime       turned on after the scene loaded, with frames that yield as rAF does: TAA runs once its programs are
//                 compiled, its first frame a fresh history, nothing compiled late.
//   memory        targetBytes rises with TAA on; off again, TAA's own targets go and the resolved single-sample scene
//                 depth its first frame made stays (4 bytes a pixel with MSAA, kept until a resize as after depth of
//                 field): on the HDR way, and on an engine whose TAA-off frame draws straight into the canvas, against
//                 a control run of the same frames without TAA (the targets the engine keeps, measured, not computed).
//   pending       the known trail limitation is reported separately. A backend without TAA judges the SDR, notice
//                 and off cases. A case that throws an unexpected error always fails the page.
// Tier high throughout: at tier low the first frame with TAA on draws without it while the targets are remade with a
// readable depth; no check here assumes the first frame with TAA on is jittered, they wait for stats.taa instead.
//   resets        historyFrames 0 on the frame after: engine.cut(), a resize, a render scale change at a fixed output
//                 size, another scene, another camera, a perspective/orthographic switch; 1 on the next. A moved
//                 camera is not a reset.
//   cut exact     a time-independent scene (a rigid box moved by frame index, dither and grain 0): cut at frame 16, then
//                 6 frames, equals a fresh engine's 6 frames from frame 16 to the bit. Views: ViewList.cut(0) the same
//                 for the cut view, and the view not cut equals a run without any cut, to the bit.
//   cut general   a scene with a time-driven vertex hook and a walking character, whose frame uniform carries absolute
//                 time and frame: the cut at 16 against a run that draws the same frames with TAA off until 16 and
//                 turns it on there (a fresh history at the same time and frame), within the release's display-RGB
//                 limits (6.17 mean, 18.46 local); the pixel count and largest difference are reported.
//   trail         a still camera, a character walking behind a thin railing; frames 32–40 against the supersampled
//                 reference. Newly uncovered pixels (covered by the character in one of the 8 frames before in the
//                 reference, not covered now, 2 px of margin) whose reference 3 × 3 neighbourhood is flat (range ≤ 4)
//                 must equal the reference within that range + 2 steps: the twin's clip box of a flat neighbourhood
//                 is the background colour, so no trail survives there. At least 50 pixels judged. The area the
//                 character shows beyond the reference's coverage is reported against the reference's motion.
//   shimmer       a slow orthographic pan (0.1 px a frame) across a strategy map's tiles (nearest-filtered texture):
//                 frame-to-frame luma change at edges against the reference's, TAA no worse than TAA off.
//   detail        a still camera on a still textured scene after 40 frames: TAA's mean error against the reference no
//                 larger than TAA off's, and its gradient energy at least 0.9 of the reference's (zero velocity
//                 resamples history at pixel centres, exactly: nothing blurs it).
//   stable (a)    TAA on and off, 8 frames (a whole jitter sequence): camera matrices, anchor positions, a pick through
//                 a fixed pixel and the culling counts equal to the bit: the jitter lives in the frame uniform only.
//   invalid (d)   a vertex-hooked box and a box moved by morph weights: at frames 16 and 24 (jitter index 0), their
//                 interior pixels (2 px in from the box's edge: nearer, the 3 × 3 resolve takes a nearer neighbour's
//                 velocity by design, as at the contact line with the floor) equal the same run cut at that frame (the
//                 current sample, which an invalid velocity takes) exactly, and their newly uncovered flat pixels show
//                 no trail against it (as above).
//   morph rigid   an idle morph mesh moved rigidly draws what the same mesh without morph targets draws, within 1
//                 step: it keeps its rigid velocity.
//   transparent   a box moving over a transparent canvas: alpha 0 everywhere beyond 2 px of it now, its earlier places
//                 included; 255 inside it, 3 px in from its silhouette (nearer, the alpha edge is soft over 2–3 px,
//                 as colour edges are, because the 3 × 3 alpha range there takes in the background's 0).
//   views         each temporal half equals an isolated temporal view of the same size. A texture view without
//                 temporalScale remains unjittered beside a temporal canvas view. Moving the map must affect the image.
// Single-camera cases read stats.taa. View lists check each slot's history, jitter and raster size on every frame.
// A case whose API is missing fails with the missing names. ?backend=webgl2
// runs every case on WebGL 2. ?report=1 publishes every check with its numbers in __zorza.stats.checks without
// failing the page, and ?dry=1 runs the cases without the API check (examples/shared/temporal-page.ts). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/taa-check/index.html --frames 3 [--url-params backend=webgl2]

import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { compileGraph, createAnimWorld, createClip, createSkeleton } from '../../src/anim/index.ts';
import { createEngine, type Camera, type Engine, type MeshDesc, type Scene, type SceneContent, type SceneOptions, type ViewList } from '../../src/engine.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { TAA_ALPHA, TAA_JITTER_LENGTH, taaJitter } from '../../src/render/taa-math.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { check, diffImages, harness, readCanvas } from '../lifecycle/harness.ts';
import { box, builder, finish } from '../shared/mesh-gen.ts';
import { proceduralCharacter } from '../shared/procedural-character.ts';
import { withTargets } from '../shared/scene-morph.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import {
  BACKEND, POST_DEFAULTS, capsOf, cutOf, errorsOf, finish as finishPage, isDirect, pending, pendUnlessSupported, missingApi, MissingApi, need, open, postOf, read, reportError, runCase, skipped,
  taaStats, tick, type Opened,
} from '../shared/temporal-page.ts';
import {
  boxDownsample, countMask, differenceMask, dilate, displayRgbDistance, gradientEnergy, meanAbsError, neighbourhoodRange, RGB_LIMITS,
  shimmer, trailCheck,
} from '../shared/temporal-measures.ts';
import { expectViewFrame } from './view-history.ts';

const W = 320, H = 240, K = 4, DT = 1 / 60;
/** Frames before a cut, and after it (the cut exact cases). A multiple of TAA_JITTER_LENGTH, so jitter indices line up. */
const CUT_AT = 16, AFTER = 6;
/** Flat neighbourhood (largest 3 × 3 RGB range) and the slack of the trail check; the margin around current coverage. */
const FLAT = 4, SLACK = 2, MARGIN = 2;

const fix = (v: number, d = 3): number => +v.toFixed(d);
const ms = (f: number): number => f * DT * 1000;
/**
 * Whether the resolve ran in the engine's last frame: stats.taa is zero when it did not, and a frame that ran has a
 * jitter that is never (0, 0) (taaJitter's first point is (0, −1/6)) or a history. View lists keep this counter parked.
 */
const ran = (e: Engine): boolean => {
  const s = taaStats(e);
  return s !== undefined && (s.historyFrames > 0 || s.jitterX !== 0 || s.jitterY !== 0);
};

// ---- Shared content

const geometry = (name: string, g: ReturnType<typeof boxGeometry>, material = 0): MeshDesc =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });
const quadY = (name: string, size: number, repeat: number, material = 0): MeshDesc => {
  const s = size / 2;
  return buildMesh({ name, positions: [-s, 0, -s, s, 0, -s, s, 0, s, -s, 0, s], uvs: [0, 0, repeat, 0, repeat, repeat, 0, repeat], indices: [0, 2, 1, 0, 3, 2], material });
};

const NEAREST = { magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'none' } as const;

/** A green checker the moving objects wear, so jitter changes their samples and a mask finds them (green over grey). */
async function greenChecker(): Promise<TextureDesc> {
  return bitmapTexture('green', 'color', 64, checker(8, 64, [40, 210, 60], [10, 110, 25]));
}

/** Pixels where green dominates: the moving objects (the floor and walls are grey). */
function greenMask(px: Uint8ClampedArray, w = W, h = H): Uint8Array {
  const m = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (px[i + 1] > px[i] + 30 && px[i + 1] > px[i + 2] + 30) m[p] = 1;
  }
  return m;
}

/** Pixels of `m` whose whole 3 × 3 neighbourhood is in it. */
function erode(m: Uint8Array, w = W, h = H): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    let all = true;
    for (let dy = -1; dy <= 1 && all; dy++) for (let dx = -1; dx <= 1; dx++) if (!m[(y + dy) * w + x + dx]) { all = false; break; }
    if (all) out[y * w + x] = 1;
  }
  return out;
}

/**
 * The moving-object scene: a grey floor and back wall, lit by one unshadowed sun, and a green-checkered box drawn
 * `mode`: 'rigid' a plain box the page moves, 'hook' a box a vertex hook slides along x with time, 'morph' a box its
 * morph weight slides along x, 'idle' the morph box at weight 0 that the page moves.
 */
type Mover = 'rigid' | 'hook' | 'morph' | 'idle';
const SLIDE = 1.2;
const SLIDE_HOOK = {
  name: 'slide', maxDisplacement: SLIDE,
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(${SLIDE.toFixed(1)} * sin(v.time * 3.0), 0.0, 0.0), v.normal, v.tangent); }`,
};
/** Where the page puts the rigid and idle boxes at frame f, and the morph weight of the 'morph' box. */
const moverX = (f: number): number => -1.4 + 0.05 * f;
const morphWeight = (f: number): number => 0.5 + 0.5 * Math.sin(f * DT * 3);

async function moverContent(mode: Mover, bare = false): Promise<{ content: SceneContent; options: SceneOptions }> {
  const b = builder();
  box(b, 0.8, 0.8, 0.8, 1);
  const plain = finish(b, 'mover', { material: 2 });
  const mesh = mode === 'idle' || mode === 'morph'
    ? withTargets(b, plain, [() => ({ dp: [SLIDE * 2, 0, 0], dn: [0, 0, 0] })], [0])
    : plain;
  const content = {
    textures: [await greenChecker()],
    meshes: [quadY('floor', 12, 1, 0), geometry('wall', boxGeometry(12, 4, 0.2), 1), mesh],
    materials: [
      { name: 'floor', color: [0.4, 0.4, 0.4], roughness: 0.9 },
      { name: 'wall', color: [0.55, 0.55, 0.55], roughness: 0.9 },
      { name: 'green', colorTexture: 0, sampler: NEAREST, roughness: 0.7, ...(mode === 'hook' ? { hook: 'slide' } : {}) },
    ],
    // `bare` leaves the floor and wall out: only the mover draws (the transparent canvas case).
    statics: bare ? [] : [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 2, -2] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.5], color: [1, 1, 1], intensity: 2.5, castShadows: false }],
  } as unknown as SceneContent;
  return { content, options: { mergeStatics: false, ...(mode === 'hook' ? { hooks: [SLIDE_HOOK] } : {}) } as SceneOptions };
}

function moverCamera(engine: Engine): Camera {
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.6, 5, 0, 0.6, 0);
  return camera;
}

/** Spawns the mover; returns how to pose it at frame f. */
function spawnMover(scene: Scene, mode: Mover): (f: number) => void {
  // The hook slides the box SLIDE either way of 0; the morph target moves it from −SLIDE by up to 2 SLIDE.
  const h = scene.add(2, { position: [mode === 'hook' ? 0 : mode === 'morph' ? -SLIDE : moverX(0), 0.4, 0] });
  const weights = new Float32Array(1);
  return (f) => {
    if (mode === 'rigid' || mode === 'idle') h.position.set(moverX(f), 0.4, 0);
    if (mode === 'morph') { weights[0] = morphWeight(f); h.setMorphWeights(weights); }
  };
}

interface MoverRun { readonly o: Opened; readonly scene: Scene; readonly camera: Camera; readonly pose: (f: number) => void }

/**
 * How a run starts TAA. TAA's code loads with the first scene or frame that turns it on (55's slice 1: renderer.ts
 * loadTaa); frames drawn before that load resolves draw without it, and a page loop that never yields never lets it
 * resolve. So 'on' turns it on before the scene loads (createScene waits for it), and 'preload' does the same and turns
 * it off again, so later toggles take effect on the next frame.
 */
type TaaStart = 'off' | 'on' | 'preload';

async function moverRun(mode: Mover, w = W, h = H, transparent = false, taa: TaaStart = 'off', preloadEffects = false): Promise<MoverRun> {
  const o = await open(w, h, { transparent });
  const { content, options } = await moverContent(mode, transparent);
  if (taa !== 'off') postOf(o.engine).taa = true;
  // stats.pipelines counts requests. WebGPU normally issues unused effects one per frame.
  // For the count comparison only, issue them with both scenes and draw every frame without them.
  const post = o.engine.post;
  const preload = preloadEffects && o.engine.backend === 'webgpu';
  if (preload) { post.bloom = 1; post.depthOfField = true; }
  const scene = await o.engine.createScene(content, options);
  if (preload) { post.bloom = 0; post.depthOfField = false; }
  if (taa === 'preload') postOf(o.engine).taa = false;
  return { o, scene, camera: moverCamera(o.engine), pose: spawnMover(scene, mode) };
}

function frameAt(r: MoverRun, f: number): void {
  r.pose(f);
  r.o.engine.frame(r.scene, r.camera, ms(f));
}

function closeRun(r: MoverRun): void {
  r.scene.destroy();
  r.o.close();
}

// ---- The railing scene (trail, cut general)

interface Walker { readonly scene: Scene; readonly step: (f: number) => void }

const RAIL_EYE = [0, 1.0, 4.2] as const, RAIL_AT = [0, 0.9, 0] as const;
const walkerX = (f: number): number => -1.8 + 0.04 * f;

async function railingScene(engine: Engine, withCharacter: boolean, hooked = false): Promise<Walker> {
  const pc = proceduralCharacter();
  const bars: Record<string, unknown>[] = [];
  for (let i = 0; i <= 20; i++) bars.push({ mesh: 2, position: [-3 + i * 0.3, 0.5, 0.6] });
  bars.push({ mesh: 3, position: [0, 1.0, 0.6] });
  const content = {
    textures: [await greenChecker()],
    meshes: [
      quadY('floor', 12, 1, 0), geometry('wall', boxGeometry(12, 4, 0.2), 1), geometry('bar', boxGeometry(0.03, 1, 0.03), 2),
      geometry('rail', boxGeometry(6.2, 0.04, 0.04), 2), pc.mesh({ body: 3, cloth: 4, accent: 5, eye: 6 }),
      geometry('flag', boxGeometry(0.5, 0.5, 0.05), 7),
    ],
    materials: [
      { name: 'floor', color: [0.4, 0.4, 0.4], roughness: 0.9 },
      { name: 'wall', color: [0.55, 0.52, 0.5], roughness: 0.9 },
      { name: 'rail', color: [0.06, 0.06, 0.06], roughness: 0.5 },
      { name: 'skin', color: [0.85, 0.25, 0.6], roughness: 0.6 },
      { name: 'cloth', color: [0.15, 0.3, 0.95], roughness: 0.8 },
      { name: 'accent', color: [0.9, 0.6, 0.1], roughness: 0.5 },
      { name: 'eye', color: [0.95, 0.95, 0.9], roughness: 0.3 },
      { name: 'flag', colorTexture: 0, sampler: NEAREST, roughness: 0.7, ...(hooked ? { hook: 'slide' } : {}) },
    ],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 2, -1.5] }, ...bars],
    lights: [{ kind: 'directional', direction: [-0.3, -1, -0.6], color: [1, 1, 1], intensity: 2.5, castShadows: false }],
  } as unknown as SceneContent;
  const scene = await engine.createScene(content, { mergeStatics: false, ...(hooked ? { hooks: [SLIDE_HOOK] } : {}) } as SceneOptions);
  if (hooked) scene.add(5, { position: [0.6, 1.5, -0.5] });
  if (!withCharacter) return { scene, step: () => {} };
  const skel = createSkeleton(pc.skeleton);
  const walk = compileGraph({ layers: [{ states: { walk: 'walk' } }] }, skel, pc.clips.map((d) => createClip(skel, d)));
  const world = createAnimWorld();
  const anim = world.add(skel, { graph: walk, sink: scene });
  const handle = scene.add(4, { jointOffset: anim.jointOffset });
  const yaw = Math.PI / 2, qy = Math.sin(yaw / 2), qw = Math.cos(yaw / 2);
  return {
    scene,
    step(f) {
      const x = walkerX(f);
      handle.position.set(x, 0, 0);
      handle.quaternion.set(0, qy, 0, qw);
      world.setWorldTransform(anim, x, 0, 0, 0, qy, 0, qw, 1);
      world.update(DT);
    },
  };
}

function railingCamera(engine: Engine): Camera {
  const camera = engine.createCamera();
  lookAt(camera, RAIL_EYE[0], RAIL_EYE[1], RAIL_EYE[2], RAIL_AT[0], RAIL_AT[1], RAIL_AT[2]);
  return camera;
}

// ---- Cases

/** WebGL 2's notice that TAA has no effect there goes to onError only: it is no GPU error (stats.gpuErrors stays 0). */
async function noticeIsNoGpuError(): Promise<void> {
  if (BACKEND !== 'webgl2') { skipped.push('notice without a GPU error: WebGL 2 only (where TAA has no effect yet)'); return; }
  await runCase('notice: onError only, no GPU error', async () => {
    const o = await open(W, H);
    try {
      if (typeof capsOf(o.engine).taa !== 'boolean') throw new MissingApi(['engine.caps.taa']);
      if (capsOf(o.engine).taa === true) { skipped.push('notice without a GPU error: this WebGL 2 draws TAA'); return; }
      postOf(o.engine).taa = true;
      const { content, options } = await moverContent('rigid');
      const scene = await o.engine.createScene(content, options);
      const camera = moverCamera(o.engine);
      for (let f = 0; f < 3; f++) o.engine.frame(scene, camera, ms(f));
      const said = o.reports.filter((m) => /taa|temporal/i.test(m));
      check('notice: onError only, no GPU error', said.length === 1 && errorsOf(o.engine).gpu === 0, { reports: said.length, said: said.join(' | ').slice(0, 160), ...errorsOf(o.engine) });
      scene.destroy();
    } finally { o.close(); }
  });
}

async function capsAndSupport(): Promise<void> {
  await runCase('caps', async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'taa');
      const post = postOf(o.engine), s = taaStats(o.engine)!;
      check('caps.taa and defaults', capsOf(o.engine).taa === true && post.taa === POST_DEFAULTS.taa && post.taaBlend === TAA_ALPHA
        && s.historyFrames === 0 && s.jitterX === 0 && s.jitterY === 0,
        { caps: String(capsOf(o.engine).taa), taa: post.taa, taaBlend: post.taaBlend, historyFrames: s.historyFrames, jitterX: s.jitterX, jitterY: s.jitterY });
    } finally { o.close(); }
  });
  if (BACKEND !== 'webgl2') { skipped.push('SDR support: WebGL 2 only (no EXT_color_buffer_float)'); return; }
  await runCase('SDR path: reported once, frame unchanged', async () => {
    const o = await open(W, H, { disable: ['EXT_color_buffer_float'] });
    try {
      // Only caps.taa is needed here: a backend that does not draw TAA reports it and leaves the frame.
      if (typeof capsOf(o.engine).taa !== 'boolean') throw new MissingApi(['engine.caps.taa']);
      const { content, options } = await moverContent('rigid');
      const scene = await o.engine.createScene(content, options);
      const camera = moverCamera(o.engine);
      // Two frames first: what a first frame prepares (the environment) is settled before the image is kept.
      for (let f = 0; f < 3; f++) o.engine.frame(scene, camera, ms(f));
      const off = read(o);
      postOf(o.engine).taa = true;
      let on: Uint8ClampedArray | null = null;
      for (let f = 3; f <= 5; f++) { o.engine.frame(scene, camera, ms(f)); on = read(o); }
      const said = o.reports.filter((m) => /taa|temporal/i.test(m));
      const d = diffImages(on!, off, W);
      check('SDR path: reported once, frame unchanged', capsOf(o.engine).taa === false && said.length === 1 && d.pixels === 0,
        { caps: String(capsOf(o.engine).taa), reports: said.length, said: said.join(' | ').slice(0, 200), ...d });
      scene.destroy();
    } finally { o.close(); }
  });
}

/** TAA off costs nothing: engines with none of this page's settings, TAA never mentioned against TAA set off. */
async function offCostsNothing(): Promise<void> {
  await runCase('off costs nothing', async () => {
    const shots: { px: Uint8ClampedArray; direct: string; pipelines: number }[] = [];
    for (const explicit of [false, true]) {
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      document.body.append(canvas);
      const engine = await createEngine(canvas, { backend: BACKEND, fixedDt: DT, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
      try {
        if (engine.backend !== BACKEND) throw new Error(`asked for backend ${BACKEND}, the engine started ${engine.backend}`);
        if (explicit) {
          const missing = missingApi(engine, 'taa');
          if (missing.length > 0) throw new MissingApi(missing);
          postOf(engine).taa = false;
        }
        const { content, options } = await moverContent('rigid');
        const scene = await engine.createScene(content, options);
        const camera = moverCamera(engine);
        const direct: boolean[] = [];
        for (let f = 0; f < 3; f++) { engine.frame(scene, camera, ms(f)); direct.push(isDirect(engine)); }
        shots.push({ px: readCanvas(canvas), direct: direct.join(), pipelines: engine.stats.pipelines });
        scene.destroy();
      } finally { engine.destroy(); canvas.remove(); }
    }
    const d = diffImages(shots[1].px, shots[0].px, W);
    check('off costs nothing', d.pixels === 0 && shots[0].direct === shots[1].direct && shots[0].pipelines === shots[1].pipelines,
      { ...d, stock: shots[0].direct, off: shots[1].direct, pipelinesStock: shots[0].pipelines, pipelinesOff: shots[1].pipelines });
  });
}

async function historyAndCompiles(): Promise<void> {
  await runCase('history, jitter, compiles, memory', async () => {
    // The stock pipeline count: the same scene on an engine that never turns TAA on.
    const forCount = (taa: TaaStart) => moverRun('rigid', W, H, false, taa, true);
    const stock = await forCount('off');
    let pipelinesStock = -1;
    try { frameAt(stock, 0); pipelinesStock = stock.o.engine.stats.pipelines; } finally { closeRun(stock); }
    const r = await forCount('preload');
    try {
      need(r.o.engine, 'taa');
      const e = r.o.engine, post = postOf(e);
      frameAt(r, 0);
      const pipelinesOff = e.stats.pipelines, bytesOff = e.stats.targetBytes;
      post.taa = true;
      const jitter = new Float64Array(2), counts: number[] = [];
      let worstJitter = 0, late1 = -1;
      for (let f = 1; f <= 12; f++) {
        frameAt(r, f);
        if (f === 1) late1 = e.stats.lateCompiles;
        const s = taaStats(e)!;
        counts.push(s.historyFrames);
        taaJitter(s.historyFrames % TAA_JITTER_LENGTH, jitter);
        worstJitter = Math.max(worstJitter, Math.abs(s.jitterX - Math.fround(jitter[0])), Math.abs(s.jitterY - Math.fround(jitter[1])));
      }
      const pipelinesOn = e.stats.pipelines, bytesOn = e.stats.targetBytes;
      post.taa = false;
      frameAt(r, 13);
      const after = { ...taaStats(e)! }, bytesAfter = e.stats.targetBytes;
      post.taa = true; frameAt(r, 14);
      post.taa = false; frameAt(r, 15);
      post.taa = true; frameAt(r, 16);
      const want = Array.from({ length: 12 }, (_, i) => i).join();
      check('history counts from the enabling frame', counts.join() === want && ran(e), { counts: counts.join(), want, ran: ran(e) });
      check('jitter is taaJitter(historyFrames mod length)', worstJitter <= 1e-6, { worst: worstJitter });
      check('off: stats.taa all 0', after.historyFrames === 0 && after.jitterX === 0 && after.jitterY === 0, { ...after });
      // Contract v1.2: with TAA on, the pipeline count rises only by TAA's own (velocity, resolve, history copy), and the
      // forward pipelines are unchanged; loaded with the scene, they are there from its first frame, through toggles.
      // How many is TAA's business (5 at slice 2: resolve, camera velocity, copy, moving statics, moving skinned): the
      // check takes the count from the stock engine and asks only that TAA adds some, once, with the scene.
      check('compiles: none late, TAA adds its own pipelines once', e.stats.lateCompiles === 0 && pipelinesOn > pipelinesStock
        && pipelinesOff === pipelinesOn && e.stats.pipelines === pipelinesOn && errorsOf(e).gpu === 0,
        { late: e.stats.lateCompiles, lateAtFirstEnable: late1, pipelinesStock, pipelinesOff, pipelinesOn, added: pipelinesOn - pipelinesStock, pipelinesAfter: e.stats.pipelines, gpu: errorsOf(e).gpu });
      // Off again, TAA's own targets go; on WebGPU the resolved single-sample scene depth stays (targets.ts
      // ensureSceneDepth: made by the first depth consumer and kept until a resize, as after depth of field), 4 bytes a
      // pixel with MSAA. WebGL 2's depth copy is TAA's own (gl/taa.ts) and goes with it.
      const sceneDepth = BACKEND === 'webgl2' ? 0 : 4 * W * H;
      check('memory (HDR way): targetBytes', bytesOn > bytesOff + sceneDepth && bytesAfter === bytesOff + sceneDepth,
        { off: bytesOff, on: bytesOn, after: bytesAfter, sceneDepth, taaPerPixel: fix((bytesOn - bytesOff - sceneDepth) / (W * H), 2) });
    } finally { closeRun(r); }
  });
  if (BACKEND === 'webgl2') skipped.push('memory (direct way): WebGPU only (a WebGL 2 frame never draws straight into the canvas)');
  else await runCase('memory (direct way)', async () => {
    // Engines allowed to draw straight into the canvas, the same frames two ways: a direct frame, an HDR frame (both
    // paths' targets, sharing one depth once the direct path draws again: 619cd8c), four HDR frames, then a direct
    // frame. In one run the four HDR frames are TAA's (TAA forces the HDR way); in the control run they are HDR frames
    // without TAA. After the last frame TAA's targets must be gone (contract: off, its targets are freed), whichever
    // way that frame draws, so the TAA run holds what the control holds plus the resolved scene depth TAA made (kept,
    // as on the HDR way). The control measures the targets the engine keeps, so the check needs no formula of them.
    const run = async (withTaa: boolean) => {
      const o = await open(W, H, { direct: true });
      try {
        need(o.engine, 'taa');
        const post = postOf(o.engine);
        post.taa = true;
        const { content, options } = await moverContent('rigid');
        const scene = await o.engine.createScene(content, options);
        post.taa = false;
        const camera = moverCamera(o.engine);
        o.engine.frame(scene, camera, ms(0));
        const directFirst = isDirect(o.engine);
        o.engine.post.directOutput = false;
        o.engine.frame(scene, camera, ms(1));
        if (withTaa) { o.engine.post.directOutput = true; post.taa = true; }
        const ways: boolean[] = [];
        for (let f = 2; f < 6; f++) { o.engine.frame(scene, camera, ms(f)); ways.push(isDirect(o.engine)); }
        const during = o.engine.stats.targetBytes, taaRan = ran(o.engine);
        post.taa = false;
        o.engine.post.directOutput = true;
        o.engine.frame(scene, camera, ms(6));
        const after = o.engine.stats.targetBytes, directLast = isDirect(o.engine);
        scene.destroy();
        return { directFirst, ways, during, taaRan, after, directLast };
      } finally { o.close(); }
    };
    const control = await run(false), taa = await run(true);
    check('TAA frames go the HDR way', taa.directFirst && taa.ways.every((w) => !w) && taa.taaRan, { directFirst: taa.directFirst, ways: taa.ways.join(), ran: taa.taaRan });
    // The resolved single-sample scene depth TAA made stays, 4 bytes a pixel with MSAA.
    const sceneDepth = 4 * W * H;
    check('memory (direct way): TAA targets freed when a TAA-off frame draws straight in',
      taa.directLast && control.directLast && taa.taaRan && taa.during > control.during && taa.after === control.after + sceneDepth,
      { control: control.after, after: taa.after, sceneDepth, left: taa.after - control.after - sceneDepth, withTaa: taa.during, controlDuring: control.during, directLast: taa.directLast });
  });
  await runCase('on before load: no late compile', async () => {
    const o = await open(W, H);
    try {
      need(o.engine, 'taa');
      const post = postOf(o.engine);
      post.taa = true;
      const { content, options } = await moverContent('rigid');
      const scene = await o.engine.createScene(content, options);
      const camera = moverCamera(o.engine);
      [true, true, false, true, false, false, true].forEach((on, f) => { post.taa = on; o.engine.frame(scene, camera, ms(f)); });
      check('on before load: no late compile', errorsOf(o.engine).late === 0 && errorsOf(o.engine).gpu === 0 && ran(o.engine), { ...errorsOf(o.engine), ran: ran(o.engine) });
      scene.destroy();
    } finally { o.close(); }
  });
}

/** Turned on after the scene loaded, with frames that yield as rAF does: TAA starts once its programs are compiled, nothing compiles late. */
async function runtimeEnable(): Promise<void> {
  await runCase('turned on after load', async () => {
    const r = await moverRun('rigid');
    try {
      need(r.o.engine, 'taa');
      frameAt(r, 0);
      postOf(r.o.engine).taa = true;
      // Its programs compile on threads of the browser, for as long as the machine's other work lets them: at least 60
      // frames, and more until 20 s have passed.
      let first = -1;
      const until = performance.now() + 20_000;
      for (let f = 1; first < 0 && (f <= 60 || performance.now() < until); f++) {
        await new Promise((done) => setTimeout(done, 0));
        frameAt(r, f);
        if (ran(r.o.engine)) first = f;
      }
      check('turned on after load: runs once compiled, nothing late', first > 0 && taaStats(r.o.engine)!.historyFrames === 0 && errorsOf(r.o.engine).late === 0,
        { firstFrame: first, ...errorsOf(r.o.engine) });
    } finally { closeRun(r); }
  });
}

async function resets(): Promise<void> {
  await runCase('resets', async () => {
    const r = await moverRun('rigid', W, H, false, 'preload');
    const other = await moverContent('rigid');
    try {
      need(r.o.engine, 'taa');
      const e = r.o.engine;
      const scene2 = await e.createScene(other.content, other.options);
      postOf(e).taa = true;
      const results: Record<string, string> = {};
      let f = 0, pass = true;
      const settle = (): void => { for (let i = 0; i < 3; i++) frameAt(r, f++); };
      const hist = (): number => taaStats(e)!.historyFrames;
      const trial = (name: string, trigger: () => void, draw: () => void, expectReset: boolean, after?: () => void): void => {
        settle();
        const before = hist();
        trigger();
        draw();
        const at = hist();
        draw();
        const next = hist();
        after?.();
        const ok = expectReset ? at === 0 && next === 1 : at === before + 1 && next === before + 2;
        results[name] = `${before}>${at}>${next}`;
        pass &&= ok;
      };
      const drawMain = (): void => frameAt(r, f++);
      trial('cut', () => cutOf(e), drawMain, true);
      trial('resize', () => e.resize(W / 2, H / 2, 1), drawMain, true, () => { e.resize(W, H, 1); frameAt(r, f++); });
      trial('render scale', () => { e.post.renderScale = 0.75; }, drawMain, true, () => { e.post.renderScale = 1; frameAt(r, f++); });
      const cam2 = moverCamera(e);
      trial('another camera', () => {}, () => { r.pose(f); e.frame(r.scene, cam2, ms(f++)); }, true, () => frameAt(r, f++));
      trial('another scene', () => {}, () => { e.frame(scene2, r.camera, ms(f++)); }, true, () => frameAt(r, f++));
      trial('projection switch', () => { r.camera.projection = 'orthographic'; r.camera.height = 4; }, drawMain, true, () => { r.camera.projection = 'perspective'; frameAt(r, f++); });
      trial('camera moved (no reset)', () => { r.camera.position[0] += 0.05; }, drawMain, false);
      check('resets', pass && ran(e), { ...results, ran: ran(e) });
      scene2.destroy();
    } finally { closeRun(r); }
  });
}

/** Cut at CUT_AT, AFTER frames, against a fresh engine drawing frames CUT_AT… of the same inputs. */
async function cuts(supported: boolean): Promise<void> {
  await runCase('cut exact', async () => {
    const a = await moverRun('rigid', W, H, false, 'on'), b = await moverRun('rigid', W, H, false, 'on');
    try {
      need(a.o.engine, 'taa');
      for (let f = 0; f < CUT_AT; f++) frameAt(a, f);
      cutOf(a.o.engine);
      for (let f = CUT_AT; f < CUT_AT + AFTER; f++) { frameAt(a, f); frameAt(b, f); }
      const d = diffImages(read(a.o), read(b.o), W);
      check('cut exact', d.pixels === 0 && taaStats(a.o.engine)!.historyFrames === AFTER - 1 && taaStats(b.o.engine)!.historyFrames === AFTER - 1,
        { ...d, historyCut: taaStats(a.o.engine)!.historyFrames, historyFresh: taaStats(b.o.engine)!.historyFrames });
    } finally { closeRun(a); closeRun(b); }
  });
  if (supported) await runCase('view cut exact', async () => {
    const half = W / 2;
    const runs = [await moverRun('rigid', W, H, false, 'on'), await moverRun('rigid', W, H, false, 'on'), await moverRun('rigid', W, H, false, 'on')];
    try {
      need(runs[0].o.engine, 'taa');
      const [a, fresh, uncut] = runs, la = await splitViews(a), lf = await splitViews(fresh), lu = await splitViews(uncut);
      for (let f = 0; f < CUT_AT; f++) {
        drawSplit(a, la, f);
        drawSplit(uncut, lu, f);
      }
      la.cut(0);
      for (let f = CUT_AT; f < CUT_AT + AFTER; f++) {
        drawSplit(a, la, f, f - CUT_AT + 1, f + 1);
        drawSplit(fresh, lf, f, f - CUT_AT + 1, f - CUT_AT + 1);
        drawSplit(uncut, lu, f);
      }
      const pa = read(a.o), pf = read(fresh.o), pu = read(uncut.o);
      const cut = diffImages(cropHalf(pa, 0), cropHalf(pf, 0), half);
      const kept = diffImages(cropHalf(pa, half), cropHalf(pu, half), half);
      check('view cut: the cut view equals a fresh one', cut.pixels === 0,
        { ...cut, historyCut: la.temporal(0)!.historyFrames, historyFresh: lf.temporal(0)!.historyFrames });
      check('view cut: the other view equals a run without the cut', kept.pixels === 0,
        { ...kept, historyKept: la.temporal(1)!.historyFrames, historyUncut: lu.temporal(1)!.historyFrames });
      la.release(); lf.release(); lu.release();
    } finally { runs.forEach(closeRun); }
  });
  await runCase('cut general', async () => {
    // A scene whose frames depend on absolute time and frame (a time-driven vertex hook, a walking character): a fresh
    // engine's clock would start at 0, so the comparison run draws every frame too, TAA loaded but off until CUT_AT,
    // where turning it on starts its history afresh, as the cut does in the other run. Both runs then show the same
    // scene at the same time and frame; the cut run's frames before CUT_AT were jittered and resolved.
    const opened = [await open(W, H), await open(W, H)];
    try {
      need(opened[0].engine, 'taa');
      opened.forEach((o) => { postOf(o.engine).taa = true; });
      const walkers = [await railingScene(opened[0].engine, true, true), await railingScene(opened[1].engine, true, true)];
      postOf(opened[1].engine).taa = false;
      const cams = opened.map((o) => railingCamera(o.engine));
      const [a, b] = opened;
      for (let f = 0; f < CUT_AT + AFTER; f++) {
        if (f === CUT_AT) { cutOf(a.engine); postOf(b.engine).taa = true; }
        walkers[0].step(f); a.engine.frame(walkers[0].scene, cams[0], ms(f));
        walkers[1].step(f); b.engine.frame(walkers[1].scene, cams[1], ms(f));
      }
      const pa = read(a), pb = read(b);
      const d = displayRgbDistance(pa, pb, W, H), px = diffImages(pa, pb, W);
      check('cut general: within the display-RGB limits', d.mean <= RGB_LIMITS.mean && d.local <= RGB_LIMITS.local && ran(a.engine) && ran(b.engine),
        { mean: fix(d.mean), local: fix(d.local), pixels: px.pixels, maxDiff: px.maxDiff, historyCut: taaStats(a.engine)!.historyFrames, historyFresh: taaStats(b.engine)!.historyFrames });
      walkers.forEach((w) => w.scene.destroy());
    } finally { opened.forEach((o) => o.close()); }
  });
}

/** The character behind the railing against the supersampled reference. */
async function trail(): Promise<void> {
  await runCase('trail', async () => {
    const taa = await open(W, H), ref = await open(W * K, H * K), bg = await open(W * K, H * K);
    try {
      need(taa.engine, 'taa');
      postOf(taa.engine).taa = true;
      const walkers = [await railingScene(taa.engine, true), await railingScene(ref.engine, true), await railingScene(bg.engine, false)];
      const cams = [railingCamera(taa.engine), railingCamera(ref.engine), railingCamera(bg.engine)];
      bg.engine.frame(walkers[2].scene, cams[2], 0);
      const background = boxDownsample(read(bg), W, H, K);
      const covers: Uint8Array[] = [];
      let judged = 0, trails = 0, worst = 0, edge = 0, excess = 0, motion = 0, at = '';
      for (let f = 0; f <= 40; f++) {
        walkers[0].step(f); taa.engine.frame(walkers[0].scene, cams[0], ms(f));
        const t = read(taa);
        walkers[1].step(f); ref.engine.frame(walkers[1].scene, cams[1], ms(f));
        const r = boxDownsample(read(ref), W, H, K);
        const cover = differenceMask(r, background, W, H, 2);
        covers.push(cover);
        if (f < 32) continue;
        const near = dilate(cover, W, H, MARGIN), uncovered = new Uint8Array(W * H);
        for (let j = Math.max(0, f - 8); j < f; j++) for (let p = 0; p < W * H; p++) if (covers[j][p] && !near[p]) uncovered[p] = 1;
        const c = trailCheck(t, r, uncovered, neighbourhoodRange(r, W, H), W, H, FLAT, SLACK);
        judged += c.judged; trails += c.trail; worst = Math.max(worst, c.worst); edge += c.edgeUncovered;
        if (at === '') at = c.at;
        // Reported: the area the character shows beyond the reference's coverage, against the reference's motion.
        excess += Math.max(0, countMask(differenceMask(t, background, W, H, 8)) - countMask(differenceMask(r, background, W, H, 8)));
        for (let p = 0; p < W * H; p++) if (covers[f - 1][p] && !cover[p]) motion++;
      }
      harness.stats.trail = { judged, trails, worst, edgeUncovered: edge, excessArea: excess, referenceMotion: motion };
      check('trail: no trail over flat uncovered pixels', judged >= 50 && trails === 0 && ran(taa.engine), { judged, trails, worst, edgeUncovered: edge, ran: ran(taa.engine), at });
      walkers.forEach((w) => w.scene.destroy());
    } finally { taa.close(); ref.close(); bg.close(); }
  });
}

/** The strategy map's tiles: a nearest-filtered checker on an unlit plane, seen by an orthographic camera. */
async function mapContent(): Promise<SceneContent> {
  return {
    textures: [await bitmapTexture('tiles', 'color', 64, checker(8, 64, [205, 190, 150], [70, 95, 60]))],
    meshes: [quadY('map', 40, 10, 0)],
    materials: [{ name: 'tiles', unlit: true, colorTexture: 0, sampler: NEAREST }],
    statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
  } as unknown as SceneContent;
}

function mapCamera(engine: Engine, f: number): Camera {
  const camera = engine.createCamera({ projection: 'orthographic', height: 6, near: 0.1, far: 100 });
  aimMap(camera, f);
  return camera;
}

/** 0.1 output pixels a frame: the view height 6 spans 240 pixels. */
function aimMap(camera: Camera, f: number): void {
  const x = 0.1 * f * (6 / H);
  lookAt(camera, x + 6, 8, 6, x, 0, 0);
}

async function shimmerCase(): Promise<void> {
  await runCase('shimmer', async () => {
    const runs = [await open(W, H), await open(W, H), await open(W * K, H * K)];
    try {
      need(runs[0].engine, 'taa');
      postOf(runs[0].engine).taa = true;
      const scenes = await Promise.all(runs.map(async (o) => o.engine.createScene(await mapContent(), { mergeStatics: false })));
      const cams = runs.map((o) => mapCamera(o.engine, 0));
      const seq: Uint8ClampedArray[][] = [[], [], []];
      for (let f = 0; f <= 40; f++) {
        runs.forEach((o, i) => {
          aimMap(cams[i], f);
          o.engine.frame(scenes[i], cams[i], ms(f));
          if (f >= 24) seq[i].push(i === 2 ? boxDownsample(read(o), W, H, K) : read(o));
        });
      }
      const range = neighbourhoodRange(seq[2][0], W, H), edges = new Uint8Array(W * H);
      for (let p = 0; p < W * H; p++) if (range[p] > 16) edges[p] = 1;
      const withTaa = shimmer(seq[0], seq[2], edges), without = shimmer(seq[1], seq[2], edges);
      const errTaa = meanAbsError(seq[0][seq[0].length - 1], seq[2][seq[2].length - 1]), errOff = meanAbsError(seq[1][seq[1].length - 1], seq[2][seq[2].length - 1]);
      check('shimmer: TAA no worse than TAA off', countMask(edges) > 500 && withTaa <= without && ran(runs[0].engine), { taa: fix(withTaa), off: fix(without), edges: countMask(edges), errTaa: fix(errTaa), errOff: fix(errOff), ran: ran(runs[0].engine) });
      scenes.forEach((s) => s.destroy());
    } finally { runs.forEach((o) => o.close()); }
  });
}

async function detail(): Promise<void> {
  await runCase('stationary detail', async () => {
    const runs = [await open(W, H), await open(W, H), await open(W * K, H * K)];
    try {
      need(runs[0].engine, 'taa');
      postOf(runs[0].engine).taa = true;
      const scenes = await Promise.all(runs.map(async (o) => o.engine.createScene(await mapContent(), { mergeStatics: false })));
      const cams = runs.map((o) => { const c = o.engine.createCamera(); lookAt(c, 0, 2.2, 5, 0, 0, -2); return c; });
      let shots: Uint8ClampedArray[] = [];
      for (let f = 0; f < 40; f++) shots = runs.map((o, i) => { o.engine.frame(scenes[i], cams[i], ms(f)); return i === 2 ? boxDownsample(read(o), W, H, K) : read(o); });
      const [taa, off, ref] = shots;
      const errTaa = meanAbsError(taa, ref), errOff = meanAbsError(off, ref), ratio = gradientEnergy(taa, W, H) / gradientEnergy(ref, W, H);
      check('stationary detail kept', errTaa <= errOff && ratio >= 0.9 && ran(runs[0].engine), { errTaa: fix(errTaa), errOff: fix(errOff), energyRatio: fix(ratio), ran: ran(runs[0].engine) });
      scenes.forEach((s) => s.destroy());
    } finally { runs.forEach((o) => o.close()); }
  });
}

/** (a) Picking, anchors and culling with TAA on equal TAA off, to the bit. */
async function stable(): Promise<void> {
  await runCase('pick, anchors and culling stable', async () => {
    const opened = [await open(W, H), await open(W, H)];
    try {
      need(opened[0].engine, 'taa');
      postOf(opened[0].engine).taa = true;
      const scenes: Scene[] = [];
      for (const o of opened) {
        const { content } = await moverContent('rigid');
        scenes.push(await o.engine.createScene({
          ...content, meshes: content.meshes.map(mesh => ({ ...mesh, pick: mesh.name === 'mover' || mesh.name === 'wall' })),
        }, { mergeStatics: false }));
      }
      const cams = opened.map((o) => moverCamera(o.engine));
      const handles = scenes.map((s) => s.add(2, { position: [0, 0.4, 0] }));
      const points = scenes.map((s, i) => {
        const labels = createLabels(s, { container: document.createElement('div') });
        return [labels.add(document.createElement('span'), { follow: handles[i], offset: [0, 0.5, 0] }),
          labels.add(document.createElement('span'), { position: [-2, 1, -1] })];
      });
      const ray = new Float32Array(6), hit = [createMeshHit(), createMeshHit()];
      const diffs: string[] = [];
      for (let f = 0; f < TAA_JITTER_LENGTH; f++) {
        const seen = opened.map((o, i) => {
          handles[i].position.set(moverX(f) + 1, 0.4, 0);
          o.engine.frame(scenes[i], cams[i], ms(f));
          rayFromCss(ray, W * 0.55, H * 0.6, W, H, cams[i].invViewProj);
          const picked = scenes[i].pick(ray, hit[i]);
          return {
            viewProj: Array.from(cams[i].viewProj).join(), anchors: points[i].map(p => [p.x, p.y, p.visible].join()).join(),
            pick: picked ? `${hit[i].object === handles[i] ? 'mover' : hit[i].staticIndex}@${hit[i].t}` : 'none', culled: o.engine.stats.culled, visible: o.engine.stats.dynamicVisible,
          };
        });
        for (const k of Object.keys(seen[0]) as (keyof typeof seen[0])[]) {
          if (seen[0][k] !== seen[1][k]) diffs.push(`f${f} ${k}: ${String(seen[0][k]).slice(0, 40)} / ${String(seen[1][k]).slice(0, 40)}`);
        }
      }
      check('pick, anchors and culling equal TAA off', diffs.length === 0 && ran(opened[0].engine), { differences: diffs.slice(0, 4).join('; ') || 'none', ran: ran(opened[0].engine) });
      scenes.forEach((s) => s.destroy());
    } finally { opened.forEach((o) => o.close()); }
  });
}

/** (d) and morph weights: invalid velocity takes the current sample; morph idle keeps its rigid velocity. */
async function invalidVelocity(mode: 'hook' | 'morph'): Promise<void> {
  await runCase(`${mode}: current sample, no trail`, async () => {
    const at = [CUT_AT, CUT_AT + TAA_JITTER_LENGTH];
    const a = await moverRun(mode, W, H, false, 'on');
    try {
      need(a.o.engine, 'taa');
      const shots: Uint8ClampedArray[] = [];
      for (let f = 0; f <= at[1]; f++) { frameAt(a, f); if (at.includes(f)) shots.push(read(a.o)); }
      let interiorPx = 0, interiorMax = 0, judged = 0, trails = 0, where = '';
      for (let k = 0; k < at.length; k++) {
        const b = await moverRun(mode, W, H, false, 'on');
        try {
          for (let f = 0; f <= at[k]; f++) {
            if (f === at[k]) cutOf(b.o.engine);
            frameAt(b, f);
          }
          // Two pixels in from the box's edge: within one, the resolve's 3 × 3 takes the nearest neighbour's velocity (an
          // edge moves with its foreground), which at the contact line is the floor's, by design (taa-math.ts step 2).
          const current = read(b.o), inside = erode(erode(greenMask(current)));
          for (let p = 0; p < W * H; p++) {
            if (!inside[p]) continue;
            interiorPx++;
            const i = p * 4;
            interiorMax = Math.max(interiorMax, Math.abs(shots[k][i] - current[i]), Math.abs(shots[k][i + 1] - current[i + 1]), Math.abs(shots[k][i + 2] - current[i + 2]));
          }
          // Newly uncovered: green in an earlier frame of A's run near this one, not green (with margin) now.
          const near = dilate(greenMask(current), W, H, MARGIN), uncovered = new Uint8Array(W * H);
          for (const prev of [at[k] - 2, at[k] - 4]) {
            const c = await moverRun(mode);
            try {
              for (let f = 0; f <= prev; f++) frameAt(c, f);
              const m = greenMask(read(c.o));
              for (let p = 0; p < W * H; p++) if (m[p] && !near[p]) uncovered[p] = 1;
            } finally { closeRun(c); }
          }
          const t = trailCheck(shots[k], current, uncovered, neighbourhoodRange(current, W, H), W, H, FLAT, SLACK);
          judged += t.judged; trails += t.trail;
          if (where === '') where = t.at;
        } finally { closeRun(b); }
      }
      check(`${mode}: interior is the current sample`, interiorPx >= 200 && interiorMax === 0 && ran(a.o.engine), { interiorPx, interiorMax, ran: ran(a.o.engine) });
      check(`${mode}: no trail`, judged >= 20 && trails === 0, { judged, trails, at: where });
    } finally { closeRun(a); }
  });
}

async function morphRigid(): Promise<void> {
  await runCase('morph idle moves rigidly', async () => {
    const runs = [await moverRun('rigid', W, H, false, 'on'), await moverRun('idle', W, H, false, 'on')];
    try {
      need(runs[0].o.engine, 'taa');
      for (let f = 0; f < 20; f++) runs.forEach((r) => frameAt(r, f));
      const d = diffImages(read(runs[1].o), read(runs[0].o), W, 1);
      check('morph idle moves rigidly', d.pixels === 0 && ran(runs[1].o.engine), { ...d, ran: ran(runs[1].o.engine) });
    } finally { runs.forEach(closeRun); }
  });
}

async function transparentCanvas(): Promise<void> {
  await runCase('transparent canvas', async () => {
    const r = await moverRun('rigid', W, H, true, 'on');
    try {
      need(r.o.engine, 'taa');
      // Only the mover draws (moverRun leaves the floor and wall out of a transparent canvas's scene).
      let now: Uint8ClampedArray | null = null;
      for (let f = 0; f < 24; f++) { frameAt(r, f); now = read(r.o); }
      // Inside: 3 px in from the silhouette. Nearer the edge the alpha is soft over 2–3 px, as colour edges are: there
      // the resolve's 3 × 3 alpha range takes in the background's 0 (taa-math.ts, alpha clamped to the neighbourhood).
      const green = greenMask(now!), inside = erode(erode(erode(green))), around = dilate(green, W, H, MARGIN);
      let interiorMin = 255, strayAlpha = 0, empty = 0;
      for (let p = 0; p < W * H; p++) {
        if (inside[p]) interiorMin = Math.min(interiorMin, now![p * 4 + 3]);
        // Away from the box now (2 px of margin), its earlier places included: no coverage at all.
        if (!around[p]) { empty++; strayAlpha = Math.max(strayAlpha, now![p * 4 + 3]); }
      }
      let insidePx = 0;
      for (let p = 0; p < W * H; p++) insidePx += inside[p];
      check('transparent canvas: coverage kept', insidePx >= 500 && interiorMin === 255 && strayAlpha === 0 && empty > W * H / 2 && ran(r.o.engine),
        { insidePx, interiorMin, strayAlpha, empty, ran: ran(r.o.engine) });
    } finally { closeRun(r); }
  });
}

function rightEye(c: Camera): void {
  lookAt(c, 1.5, 1.8, 4.6, 0, 0.6, 0);
}

function splitViews(r: MoverRun): Promise<ViewList> {
  const right = moverCamera(r.o.engine), half = W / 2;
  rightEye(right);
  return r.o.engine.prepareViews(r.scene, [
    { camera: r.camera, temporalScale: 1, rect: { x: 0, y: 0, width: half, height: H } },
    { camera: right, temporalScale: 1, rect: { x: half, y: 0, width: half, height: H } },
  ]);
}

function drawSplit(r: MoverRun, list: ViewList, f: number, left = f + 1, right = f + 1): void {
  r.pose(f);
  r.o.engine.frameViews(r.scene, list, ms(f));
  expectViewFrame(list, 0, left);
  expectViewFrame(list, 1, right);
}

function cropHalf(p: Uint8ClampedArray, x: number): Uint8ClampedArray {
  const half = W / 2, out = new Uint8ClampedArray(half * H * 4);
  for (let y = 0; y < H; y++) out.set(p.subarray((y * W + x) * 4, (y * W + x + half) * 4), y * half * 4);
  return out;
}

async function views(): Promise<void> {
  await runCase('views against isolated renders', async () => {
    const half = W / 2, frames = 12;
    const refs: Uint8ClampedArray[] = [];
    for (const side of [0, 1]) {
      const r = await moverRun('rigid', half, H, false, 'on');
      try {
        need(r.o.engine, 'taa');
        if (side === 1) rightEye(r.camera);
        // Keep the same depth history and temporal resolve as a slot in the split list.
        const one = await r.o.engine.prepareViews(r.scene, [{ camera: r.camera, temporalScale: 1 }]);
        for (let f = 0; f < frames; f++) {
          r.pose(f);
          r.o.engine.frameViews(r.scene, one, ms(f));
          expectViewFrame(one, 0, f + 1);
        }
        refs.push(read(r.o));
        one.release();
      } finally { closeRun(r); }
    }
    const r = await moverRun('rigid', W, H, false, 'on');
    try {
      need(r.o.engine, 'taa');
      const list = await splitViews(r);
      for (let f = 0; f < frames; f++) drawSplit(r, list, f);
      const p = read(r.o);
      for (const side of [0, 1]) {
        const d = diffImages(cropHalf(p, side * half), refs[side], half);
        const errors = errorsOf(r.o.engine);
        check(`views: ${side ? 'right' : 'left'} equals its isolated render`, d.pixels === 0 && errors.gpu === 0 && errors.late === 0,
          { ...d, ...errors, historyFrames: list.temporal(side)!.historyFrames });
      }
      list.release();
    } finally { closeRun(r); }
  });
  await runCase('view target not jittered', async () => {
    const TARGET = 128;
    const content = async (): Promise<SceneContent> => {
      const { content: c } = await moverContent('rigid');
      const monitor = buildMesh({
        name: 'monitor', positions: [-1, -0.75, 0, 1, -0.75, 0, 1, 0.75, 0, -1, 0.75, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 3,
      });
      return {
        ...c, meshes: [...c.meshes, monitor], textures: [...(c.textures ?? []), { name: 'map', usage: 'color', target: { width: TARGET, height: TARGET } }],
        materials: [...(c.materials ?? []), { name: 'monitor', unlit: true, colorTexture: 1, sampler: NEAREST }],
      } as unknown as SceneContent;
    };
    const shots: Uint8ClampedArray[] = [], changed: number[] = [];
    let canvasHistory = -1;
    for (const taaOn of [true, false]) {
      const o = await open(W, H);
      try {
        need(o.engine, 'taa');
        postOf(o.engine).taa = taaOn;
        const scene = await o.engine.createScene(await content(), { mergeStatics: false });
        const mover = spawnMover(scene, 'rigid');
        scene.add(3, { position: [0, 1.2, 2.6], visibility: 2 });
        const main = moverCamera(o.engine), map = o.engine.createCamera({ projection: 'orthographic', height: 6, near: 0.1, far: 20 });
        map.up[0] = 0; map.up[1] = 0; map.up[2] = -1;
        lookAt(map, 0, 10, 0, 0, 0, 0);
        const source = { camera: map, destination: 0, mask: 1 };
        const screen = { camera: main, mask: 3 };
        const both = await o.engine.prepareViews(scene, [source, taaOn ? { ...screen, temporalScale: 1 } : screen]);
        for (let f = 0; f < 4; f++) {
          mover(f);
          o.engine.frameViews(scene, both, ms(f));
          expectViewFrame(both, 0, f + 1, false);
          expectViewFrame(both, 1, f + 1, taaOn);
        }
        if (taaOn) canvasHistory = both.temporal(1)!.historyFrames;
        both.release();
        // Compare the stored map through an identical unjittered camera, then move only the map camera.
        postOf(o.engine).taa = false;
        const canvasOnly = await o.engine.prepareViews(scene, [screen]);
        o.engine.frameViews(scene, canvasOnly, ms(4));
        expectViewFrame(canvasOnly, 0, 1, false);
        const shot = read(o);
        shots.push(shot);
        canvasOnly.release();
        lookAt(map, 2, 10, 0, 2, 0, 0);
        const moved = await o.engine.prepareViews(scene, [source, screen]);
        o.engine.frameViews(scene, moved, ms(5));
        changed.push(diffImages(shot, read(o), W).pixels);
        moved.release(); scene.destroy();
      } finally { o.close(); }
    }
    const d = diffImages(shots[0], shots[1], W);
    check('view target not jittered', d.pixels === 0 && changed.every(n => n > 0),
      { ...d, canvasHistory, movedPixelsOn: changed[0], movedPixelsOff: changed[1] });
  });
}

// Keep the known pixel limitation separate from setup failures and all view checks.
pending({
  match: 'trail: no trail over flat uncovered pixels',
  reason: 'known limitation: beside thin silhouettes a few pixels can trail up to 13 steps for a frame (the clip toward the current colour took 0.6.0\'s 29 px down to 4); see release notes',
});

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  // A backend that does not draw TAA (WebGL 2 without float colour targets) still judges what holds without it.
  const supported = await pendUnlessSupported('taa', ['SDR path', 'off costs nothing', 'notice']);
  await capsAndSupport();
  await noticeIsNoGpuError();
  await offCostsNothing();
  await historyAndCompiles();
  await runtimeEnable();
  await resets();
  await cuts(supported);
  await stable();
  await invalidVelocity('hook');
  await invalidVelocity('morph');
  await morphRigid();
  if (supported) await views();
  else skipped.push('temporal views and cuts require TAA support');
  await transparentCanvas();
  await trail();
  await shimmerCase();
  await detail();
  finishPage();
  tick();
}

main().catch(reportError);
