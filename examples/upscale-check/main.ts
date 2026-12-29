// GPU check of temporal upscaling (zorzajs/upscale; plan 0.9.0, U1). Expectations come from a reference drawn without
// upscaling or TAA on a 4× larger canvas with 4× MSAA and averaged down in linear light
// (examples/shared/temporal-measures.ts), and from facts about the content (a red box that left shows no red).
//
// At 384 × 216 output and renderScale 0.5, 2/3, 0.75 and 1 it compares, against that reference, the upscaler, the
// adapted control (the 0.7.2 prepared-view resolve fed the same raster sequence by the same engine, a switch of the
// upscaler's handle that is not public) and plain bilinear (no upscaler, sharpen 0):
//   static        a still camera over a textured ground, thin rails and spheres after 48 frames
//   translated    the camera slides about one output pixel a frame; the error on the reference's edges and everywhere
//   disocclusion  a red box in front of the rails leaves in one frame
//   cut           engine.cut() gives the picture a fresh engine draws first
// Then what the main pass draws besides opaque statics (background, particles, a volume, lines, glass), camera views,
// the fallbacks (multisampled, dynamic resolution, WebGL 2), the phases of the jitter, the material bias, and that
// an upscaler removed leaves the picture and target bytes of an engine that never had one.
//
//   node tools/build.ts && node tools/shot.ts --page examples/upscale-check/index.html --frames 3 [--url-params backend=webgl2]
// ?only=quality, steady, extras, scales, drawn, fallbacks, views, portal or reactive runs one part (each takes about a minute on a discrete GPU).
// ?bench=1 instead reports the median GPU frame time of each at 1920 × 1080 (preliminary, one machine); &lights=48 or
// more makes it bound by shading. ?bench=cost pairs native TAA with the upscaler at 2/3, five times in alternating
// order, each pair with a second native TAA run whose difference from the first is the noise of the measurement.

// &track=gallery or &track=rotunda with bench=cost includes a control without point lights for each pair.
// bench=recovery with the same track measures convergence after the cut, separately from GPU timings.
import { rotunda, type Track } from './cost-tracks.ts';
import { runTrack } from './track-run.ts';
import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Engine, type MeshDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { ScreenHookDesc, ScreenPassDesc } from '../../src/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { taaJitter } from '../../src/render/taa-math.ts';
import { createUpscaler, type Upscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { motionBlur } from '../../src/screen-effects/index.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';
import { boxDownsample, meanAbsError, neighbourhoodRange } from '../shared/temporal-measures.ts';
import { builder, finish, sphere } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 384, H = 216, SETTLE = 48;
// ?scales=0.5,1 and ?kinds=temporal narrow a run.
const SCALES = params.get('scales')?.split(',').map(Number) ?? [0.5, 2 / 3, 0.75, 1];
const KINDS = (params.get('kinds')?.split(',') ?? ['temporal', 'control', 'bilinear', 'taa']) as Kind[];
const fix = (v: number): number => +v.toFixed(3);

type Kind = 'temporal' | 'control' | 'bilinear' | 'taa';

const geometry = (name: string, g: ReturnType<typeof boxGeometry>, material: number): MeshDesc =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

/** `open` leaves out the wall, so a background shows; `glass` makes the balls refract. */
async function content(open = false, glass = false, lamps?: number): Promise<SceneContent> {
  const ball = builder();
  sphere(ball, 0.35, 32, 16, 4);
  const floor = buildMesh({ name: 'floor', positions: [-8, 0, -8, 8, 0, -8, 8, 0, 8, -8, 0, 8], uvs: [0, 0, 16, 0, 16, 16, 0, 16], indices: [0, 2, 1, 0, 3, 2], material: 0 });
  const statics: { mesh: number; position: [number, number, number]; rotation?: [number, number, number] }[] = [
    { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 2, -3] },
    { mesh: 3, position: [-1.2, 0.35, -0.5] }, { mesh: 3, position: [1.3, 0.35, -1.2] },
  ];
  if (open) statics.splice(1, 1);
  for (let i = 0; i < 11; i++) statics.push({ mesh: 2, position: [-1.5 + i * 0.3, 1, -1.8] });
  return {
    textures: [
      await bitmapTexture('tiles', 'color', 256, checker(8, 256, [200, 200, 190], [40, 45, 60])),
      await bitmapTexture('fine', 'color', 256, checker(32, 256, [220, 150, 60], [50, 70, 130])),
    ],
    meshes: [floor, geometry('wall', boxGeometry(14, 4, 0.2), 1), geometry('rail', boxGeometry(0.015, 2, 0.015), 2), finish(ball, 'ball', { material: 3 }), geometry('mover', boxGeometry(1.1, 1.1, 0.2), 4)],
    materials: [
      { name: 'floor', colorTexture: 0, roughness: 0.9 },
      { name: 'wall', color: [0.12, 0.14, 0.18], roughness: 0.9 },
      { name: 'rail', color: [0.9, 0.9, 0.85], roughness: 0.6 },
      glass ? { name: 'ball', roughness: 0.05, glass: { transmission: 1, thickness: 0.3 } } : { name: 'ball', colorTexture: 1, roughness: 0.5 },
      { name: 'red', color: [0.8, 0.03, 0.02], roughness: 0.7, reactive: lamps !== undefined },
    ],
    statics,
    lights: [
      { kind: 'directional', direction: [-0.4, -1, -0.6], color: [1, 1, 1], intensity: 3, castShadows: false },
      // ?lights=N: point lights over the ground, a load that grows with the pixels shaded.
      ...Array.from({ length: lamps ?? Number(params.get('lights') ?? '0') }, (_, i) => (
        { kind: 'point', position: [(i % 8) - 3.5, 1.2, -2.5 + (Math.floor(i / 8) % 6)], color: [0.3, 0.3, 0.3], intensity: 1, range: 6 })),
    ],
  } as unknown as SceneContent;
}

/** content() with a monitor that shows view target 0; visibility 2, so that a portal camera with mask 1 leaves it out. */
async function portalContent(): Promise<SceneContent> {
  const c = await content();
  const monitor = buildMesh({
    name: 'monitor', positions: [-0.9, -0.55, 0, 0.9, -0.55, 0, 0.9, 0.55, 0, -0.9, 0.55, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 5,
  });
  return {
    ...c, meshes: [...c.meshes!, monitor], textures: [...c.textures!, { name: 'portal', usage: 'color', target: { width: W, height: H } }],
    materials: [...c.materials!, { name: 'monitor', unlit: true, colorTexture: 2 }],
    statics: [...c.statics!, { mesh: 5, position: [0, 0.9, -0.6], visibility: 2 }],
  } as unknown as SceneContent;
}

/** content() with a panel in front of the rails that flickers ('glow') or scrolls ('scroll'), with or without the hint. */
async function panelContent(kind: 'glow' | 'scroll', reactive: boolean): Promise<SceneContent> {
  const c = await portalContent();
  const material = kind === 'glow'
    ? { name: 'panel', color: [0.02, 0.02, 0.02], emissive: [0.9, 0.5, 0.1], emissiveTexture: 1, reactive }
    : { name: 'panel', unlit: true, colorTexture: 1, animatedUv: ['color'], reactive };
  return { ...c, materials: c.materials!.map((m) => (m.name === 'monitor' ? material : m)), textures: c.textures!.slice(0, 2) } as unknown as SceneContent;
}

/**
 * Upright lines about a pixel of W × H wide on a dark wall, at five places within a pixel: three that glow past white and
 * two at about half of it, as neon tubes, with the hint. They lie on the wall, so that no depth edge moves them.
 */
function tubeContent(): SceneContent {
  // The height of one pixel at the lines' distance from the camera of run(), in world units.
  const px = (2 * 6.5 * Math.tan((25 * Math.PI) / 180)) / H;
  const tube = (name: string, material: number): MeshDesc => buildMesh({ name, ...boxGeometry(px, 1.2, 0.01), material });
  return {
    meshes: [geometry('wall', boxGeometry(14, 4, 0.2), 0), tube('bright', 1), tube('dim', 2)],
    materials: [
      { name: 'wall', color: [0.12, 0.14, 0.18], roughness: 0.9 },
      { name: 'bright', color: [0, 0, 0], emissive: [1.5, 1.5, 1.5], reactive: true },
      { name: 'dim', color: [0, 0, 0], emissive: [0.5, 0.5, 0.5], reactive: true },
    ],
    statics: [{ mesh: 0, position: [0, 2, -3] }, ...[-60, -30, 0, 30, 60].map((x, i) => ({ mesh: 1 + (i % 2), position: [(x + i * 0.21) * px, 0.4, -2.895] }))],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.6], color: [1, 1, 1], intensity: 3, castShadows: false }],
  } as unknown as SceneContent;
}

export interface Run {
  readonly engine: Engine;
  readonly canvas: HTMLCanvasElement;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly reports: string[];
  readonly upscaler: Upscaler | null;
  /** Draws one frame after an animation frame; `read` right after for its pixels. */
  step(): Promise<void>;
  read(): Uint8ClampedArray;
  close(): void;
}

let clock = 0;

export interface Options { track?: Track; lights?: number; options?: SceneOptions; tier?: 'low' | 'medium' | 'high'; msaa?: 4; width?: number; height?: number; upscaler?: boolean; scale?: number; set?: Record<string, unknown>; open?: boolean; glass?: boolean; portal?: boolean; panel?: ['glow' | 'scroll', boolean]; tubes?: boolean }

async function run(o: Options = {}): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = o.width ?? W; canvas.height = o.height ?? H;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, tier: o.tier ?? 'medium', msaa: o.msaa === 4 ? undefined : 1, fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, renderScale: o.scale ?? 1 }, o.set);
  const scene = await engine.createScene(o.track === 'rotunda' ? await rotunda(o.lights!) : o.tubes ? tubeContent() : o.panel ? await panelContent(...o.panel) : o.portal ? await portalContent() : await content(o.open, o.glass, o.lights), o.options);
  const upscaler = o.upscaler ? await createUpscaler(scene) : null;
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.5, 3.6, 0, 0.7, -1);
  return {
    engine, canvas, scene, camera, reports, upscaler,
    async step() {
      await new Promise(requestAnimationFrame);
      engine.frame(scene, camera, clock += 1000 / 60);
    },
    read: () => readCanvas(canvas),
    close() { engine.destroy(); canvas.remove(); },
  };
}

const clean = (r: Run): boolean => r.engine.stats.gpuErrors === 0 && r.engine.stats.lateCompiles === 0 && r.reports.length === 0;
const problems = (r: Run): Record<string, string | number> => ({ gpuErrors: r.engine.stats.gpuErrors, late: r.engine.stats.lateCompiles, reports: r.reports.join('; ').slice(0, 200) });
const resolveOld = (r: Run): void => { (r.upscaler as unknown as { control?: boolean }).control = true; };

async function settle(r: Run, frames: number): Promise<void> {
  for (let i = 0; i < frames; i++) await r.step();
}

async function open(kind: Kind, scale: number): Promise<Run> {
  // 'taa' is the single camera's own resolve, which works at native size only.
  const r = await run({ scale, upscaler: kind === 'temporal' || kind === 'control', set: { taa: kind === 'taa' } });
  if (kind === 'control') resolveOld(r);
  return r;
}

/** The pose of the sliding camera at frame f: about one output pixel a frame at the rails' depth. */
function slide(camera: Camera, f: number): void {
  const x = -0.3 + f * 0.0125;
  lookAt(camera, x, 1.5, 3.6, x, 0.7, -1);
}

/** The reference of the content as `pose` leaves it: 4 × 4 the pixels, 4 samples each. */
async function reference(pose: (r: Run) => void): Promise<Uint8ClampedArray> {
  const r = await run({ msaa: 4, width: W * 4, height: H * 4 });
  pose(r);
  await settle(r, 2);
  const out = boxDownsample(r.read(), W, H, 4);
  r.close();
  return out;
}

function edges(ref: Uint8ClampedArray): Uint8Array {
  const range = neighbourhoodRange(ref, W, H), mask = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) mask[p] = range[p] > 24 ? 1 : 0;
  return mask;
}

function contrast(px: Uint8ClampedArray, mask: Uint8Array): number {
  const range = neighbourhoodRange(px, W, H);
  let sum = 0, n = 0;
  for (let p = 0; p < W * Math.round(H * 0.4); p++) if (mask[p]) { sum += range[p]; n++; }
  return sum / n;
}

const addBox = (r: Run) => r.scene.add(4, { position: [0, 0.9, -0.7] });
const addPost = (r: Run) => r.scene.add(2, { position: [0.12, 1, -0.7] });
const redPixels = (px: Uint8ClampedArray, mask: Uint8Array): number => {
  let n = 0;
  for (let p = 0; p < mask.length; p++) if (mask[p] && px[p * 4] > 2 * px[p * 4 + 1] + 20 && px[p * 4] > 2 * px[p * 4 + 2] + 20) n++;
  return n;
};

interface Row { [key: string]: number }
/** A timed run: its table row and the windows of the frames it counted. */
interface Timed { readonly row: Row; readonly windows: Span[] }

/** A still picture of textured and thin coloured things stays still, and a light that changes hue is followed. */
async function steady(): Promise<void> {
  const tint = (r: Run, red: number, green: number, blue: number): void => {
    (r.scene.lights as unknown as { color: { set(x: number, y: number, z: number): void } }[])[0].color.set(red, green, blue);
  };
  // The same luma in two hues, so that only the colour tells them apart.
  const warm = (r: Run): void => tint(r, 1, 0.5, 0.5), cool = (r: Run): void => tint(r, 0.3, 0.7, 0.5);
  const want = await reference(cool), r = await run({ upscaler: true, scale: 0.5 });
  warm(r);
  await settle(r, SETTLE);
  let last = r.read(), changed = 0;
  for (let f = 0; f < 32; f++) {
    await r.step();
    const next = r.read();
    for (let i = 0; i < next.length; i += 4) {
      if (Math.max(Math.abs(next[i] - last[i]), Math.abs(next[i + 1] - last[i + 1]), Math.abs(next[i + 2] - last[i + 2])) > 20) changed++;
    }
    last = next;
  }
  const row: Row = { changing: Math.round(changed / 32), apart: fix(meanAbsError(last, want)) };
  harness.stats.steady = row;
  cool(r);
  await settle(r, 8);
  row.after8 = fix(meanAbsError(r.read(), want));
  await settle(r, SETTLE);
  row.settled = fix(meanAbsError(r.read(), want));
  check('a still picture at 50%: few pixels change from frame to frame', row.changing < 2250, row);
  check('a light that changes hue at 50%: followed within eight frames', row.after8 < 7.5, row);
  check('steady: no GPU errors or late compiles', clean(r), problems(r));
  r.close();
}

async function quality(): Promise<void> {
  const still = await reference(() => {}), moved = await reference((r) => slide(r.camera, SETTLE - 1));
  const boxed = await reference(addBox);
  const revealed = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    revealed[p] = boxed[i] > 2 * boxed[i + 1] + 20 && boxed[i] > 2 * boxed[i + 2] + 20 ? 1 : 0;
  }
  // A thin bright post of its own, in front of the ball and ground: the pixels it covers in the reference.
  const posted = await reference(addPost), posts = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) posts[p] = Math.abs(posted[p * 4 + 1] - still[p * 4 + 1]) > 48 ? 1 : 0;
  const stillEdges = edges(still), movedEdges = edges(moved), table: Record<string, Row> = {};
  harness.stats.table = table;
  for (const scale of SCALES) {
    for (const kind of KINDS) {
      if (kind === 'taa' && scale !== 1) continue;
      const row: Row = table[`${kind} ${Math.round(scale * 100)}%`] = {};
      // Static: the settled picture, and how much it still changes from frame to frame.
      let r = await open(kind, scale);
      await settle(r, SETTLE);
      let previous = r.read(), change = 0;
      row.staticError = fix(meanAbsError(previous, still));
      row.staticEdgeError = fix(meanAbsError(previous, still, stillEdges));
      // The thin rails: how much of the reference's local contrast is left where the picture has nothing else (the
      // top two fifths, where the only edges are theirs). 1 is all of it. One frame's figure follows its jitter phase,
      // from about two thirds to 1.3 times the mean, so both this and the change are means over 32 frames, the whole
      // jitter sequence at half scale.
      let rails = 0;
      for (let i = 0; i < 32; i++) {
        await r.step();
        const now = r.read();
        change += meanAbsError(now, previous) / 32;
        rails += contrast(now, stillEdges) / contrast(still, stillEdges) / 32;
        previous = now;
      }
      row.staticChange = fix(change);
      row.railContrast = fix(rails);
      const stats = r.engine.stats;
      if (kind === 'temporal') {
        const u = r.upscaler!;
        check(`temporal at ${scale}: draws at the raster scale`, u.active && u.reason === '' && stats.renderWidth === Math.round(W * scale) && stats.width === W, { active: u.active, reason: u.reason, renderWidth: stats.renderWidth });
        check(`temporal at ${scale}: material bias`, Math.abs(u.mipBias - (scale < 1 ? Math.log2(stats.renderWidth / W) - 1 : 0)) < 1e-6, { mipBias: u.mipBias });
        // The jitter of a frame is the Halton point of its age in a sequence of ceil(8 (output / raster)²).
        const phases = Math.ceil(8 * (W / stats.renderWidth) ** 2), expected = new Float32Array(2);
        const age = stats.taa.historyFrames;
        taaJitter(age, expected, phases);
        check(`temporal at ${scale}: ${phases} jitter phases`, Math.abs(expected[0] - stats.taa.jitterX) < 1e-6 && Math.abs(expected[1] - stats.taa.jitterY) < 1e-6, { age, jitter: stats.taa.jitterX, expected: expected[0] });
      }
      check(`${kind} at ${scale}: no GPU errors or late compiles`, clean(r), problems(r));
      r.close();
      // Translated: a known slide of the camera.
      r = await open(kind, scale);
      for (let f = 0; f < SETTLE; f++) { slide(r.camera, f); await r.step(); }
      const slid = r.read();
      row.movedError = fix(meanAbsError(slid, moved));
      row.movedEdgeError = fix(meanAbsError(slid, moved, movedEdges));
      r.close();
      // Disocclusion: the box leaves; the frames right after against the picture without it.
      r = await open(kind, scale);
      const box = addBox(r);
      await settle(r, SETTLE);
      box.remove();
      await r.step();
      let after = r.read();
      row.revealedRed = redPixels(after, revealed);
      row.revealedError = fix(meanAbsError(after, still, revealed));
      await settle(r, 7);
      after = r.read();
      row.revealedErrorAfter8 = fix(meanAbsError(after, still, revealed));
      r.close();
      // A thin feature leaves: what its lock or history keeps of it.
      r = await open(kind, scale);
      const post = addPost(r);
      await settle(r, SETTLE);
      post.remove();
      await r.step();
      row.postError = fix(meanAbsError(r.read(), still, posts));
      await settle(r, 7);
      row.postErrorAfter8 = fix(meanAbsError(r.read(), still, posts));
      r.close();
    }
    const name = (k: Kind): Row => table[`${k} ${Math.round(scale * 100)}%`];
    const t = name('temporal'), c = name('control'), b = name('bilinear');
    if (KINDS.length < 4) continue;
    // At native size there is nothing to reconstruct: accumulated jitter softens textures that one unjittered sample keeps
    // sharp, so the single camera's TAA is what it is measured against there.
    const base = scale < 1 ? b : name('taa');
    check(`static error at ${scale}: under ${scale < 1 ? 'bilinear' : 'native TAA'}`, t.staticError < base.staticError && t.staticEdgeError < base.staticEdgeError, { temporal: t.staticError, control: c.staticError, bilinear: b.staticError, edgeTemporal: t.staticEdgeError, edgeControl: c.staticEdgeError, edgeBilinear: b.staticEdgeError, base: base.staticError });
    check(`translated error at ${scale}: under ${scale < 1 ? 'bilinear' : 'native TAA'}`, t.movedError < base.movedError, { temporal: t.movedError, control: c.movedError, bilinear: b.movedError, base: base.movedError });
    check(`disocclusion at ${scale}: no red trail`, t.revealedRed === 0 && revealed.reduce((a, v) => a + v, 0) > 500, { red: t.revealedRed, controlRed: c.revealedRed, error: t.revealedError, control: c.revealedError, bilinear: b.revealedError });
    check(`a thin post that left at ${scale}: not kept longer than by the control`, t.postErrorAfter8 <= c.postErrorAfter8 + 2 && posts.reduce((a, v) => a + v, 0) > 50, { temporal: t.postError, control: c.postError, after8: t.postErrorAfter8, controlAfter8: c.postErrorAfter8, pixels: posts.reduce((a, v) => a + v, 0) });
    if (scale === 0.5 || scale === 0.75) {
      check(`moving edges at ${scale}: 10% under the adapted control`, t.movedEdgeError <= 0.9 * c.movedEdgeError, { temporal: t.movedEdgeError, control: c.movedEdgeError, ratio: fix(t.movedEdgeError / c.movedEdgeError) });
      check(`static change at ${scale}: not above the adapted control`, t.staticChange <= c.staticChange + 0.05, { temporal: t.staticChange, control: c.staticChange });
    }
  }
}

/** A cut gives what a fresh engine draws first, and that is a whole picture. */
async function cut(): Promise<void> {
  const fresh = await run({ upscaler: true, scale: 0.5 });
  // Its first temporal frame: the targets take one frame to become readable.
  do await fresh.step(); while (!fresh.upscaler!.active);
  const first = fresh.read();
  fresh.close();
  const r = await run({ upscaler: true, scale: 0.5 });
  slide(r.camera, 40);
  await settle(r, 20);
  lookAt(r.camera, 0, 1.5, 3.6, 0, 0.7, -1);
  r.engine.cut();
  await r.step();
  const d = diffImages(first, r.read(), W, 1);
  check('cut: the first frame of a fresh engine', d.pixels === 0 && r.engine.stats.taa.historyFrames === 0, { pixels: d.pixels, maxDiff: d.maxDiff });
  const still = await reference(() => {});
  // Frames after the cut until the error is within 10% of what 48 frames reach.
  const errors: number[] = [];
  for (let f = 0; f < SETTLE; f++) { await r.step(); errors.push(meanAbsError(r.read(), still)); }
  r.close();
  const settled = errors[errors.length - 1];
  harness.stats.cut = { framesToRecover: 1 + errors.findIndex((e) => e <= 1.1 * settled), settledError: fix(settled) };
  const bilinear = await run({ scale: 0.5 });
  await bilinear.step();
  const plain = meanAbsError(bilinear.read(), still), spatial = meanAbsError(first, still);
  bilinear.close();
  check('first frame: spatial, no worse than 1.2 × bilinear', spatial <= 1.2 * plain, { first: fix(spatial), bilinear: fix(plain) });
}

/** Depth of field after it (its depth lookup is then from output to raster) and an orthographic camera. */
async function others(): Promise<void> {
  const ortho = (r: Run): void => { r.camera.projection = 'orthographic'; r.camera.height = 3.2; lookAt(r.camera, 0, 1.5, 3.6, 0, 0.7, -1); };
  const lens: Record<string, unknown> = { depthOfField: true, focusDistance: 3.2, aperture: 0.2, maxBlur: 0.03 };
  for (const [name, pose, set] of [['orthographic', ortho, {}], ['depth of field', () => {}, lens]] as const) {
    const big = await run({ tier: 'high', msaa: 4, width: W * 4, height: H * 4, set });
    pose(big);
    await settle(big, 4);
    const ref = boxDownsample(big.read(), W, H, 4);
    big.close();
    const errors: number[] = [];
    for (const upscaler of [true, false]) {
      const r = await run({ tier: 'high', scale: 0.5, upscaler, set });
      pose(r);
      await settle(r, SETTLE);
      errors.push(meanAbsError(r.read(), ref));
      check(`${name}, ${upscaler ? 'upscaled' : 'plain'}: no GPU errors or late compiles`, clean(r), problems(r));
      r.close();
    }
    check(`${name}: under bilinear`, errors[0] < errors[1], { temporal: fix(errors[0]), bilinear: fix(errors[1]) });
  }
}

/** The screen chain's passes after it work at output size: an identity one changes nothing, motion blur reaches the whole picture. */
async function chain(): Promise<void> {
  const same = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
  const take = { name: 'take', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return fromAt(c.uv).rgb; }' };
  const identity: SceneOptions = { screen: [
    { name: 'held', hook: same, output: {}, stage: 'after-temporal' },
    { name: 'heldBack', hook: take, inputs: { from: 'held' }, stage: 'after-temporal' },
  ] };
  const draw = async (options: SceneOptions | undefined, moving: boolean): Promise<Uint8ClampedArray> => {
    // Motion blur is made only for a scene created with post.taa on; the upscaler then takes the resolve's place.
    const r = await run({ upscaler: true, scale: 0.5, options, set: { taa: moving } });
    for (let f = 0; f < SETTLE; f++) { if (moving) slide(r.camera, f * 4); await r.step(); }
    const out = r.read();
    check(`chain${moving ? ' moving' : ''}${options ? '' : ' (none)'}: no GPU errors or late compiles`, clean(r) && r.upscaler!.active, problems(r));
    r.close();
    return out;
  };
  const d = diffImages(await draw(undefined, false), await draw(identity, false), W, 0);
  check('identity after-temporal hook at 50%: the same picture', d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff });
  const sharp = await draw(undefined, true), blurred = await draw({ screen: [...motionBlur({ shutter: 1 })] }, true);
  // Each quarter of the output: a pass left at raster size would reach the top left one alone. The threshold is low
  // because the top right quarter is mostly plain wall, which a sideways blur does not change.
  const changed = [0, 0, 0, 0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) if (Math.abs(sharp[(y * W + x) * 4] - blurred[(y * W + x) * 4]) > 8) changed[(y < H / 2 ? 0 : 2) + (x < W / 2 ? 0 : 1)]++;
  }
  check('motion blur after it at 50%: all four quarters', changed.every((n) => n > 40), { changed: changed.join() });
}

/** A dynamic resolution's changes of scale keep the output history: one frame after each, no worse than the settled picture. */
async function scales(): Promise<void> {
  const still = await reference(() => {});
  const r = await run({ upscaler: true, scale: 1 });
  await settle(r, SETTLE);
  const table: Record<string, Row> = {};
  harness.stats.scales = table;
  for (const [name, scale] of [['75%', 0.75], ['50%', 0.5], ['67%', 2 / 3], ['100%', 1]] as const) {
    // A fresh history's first frame at this scale, to compare with.
    const fresh = await run({ upscaler: true, scale });
    do await fresh.step(); while (!fresh.upscaler!.active);
    const started = meanAbsError(fresh.read(), still);
    await settle(fresh, SETTLE);
    const settled = meanAbsError(fresh.read(), still);
    fresh.close();
    r.engine.post.renderScale = scale;
    await r.step();
    const after = meanAbsError(r.read(), still);
    table[name] = { after: fix(after), started: fix(started), settled: fix(settled) };
    // A history started again would be at `started`; at full scale a first frame is already as good as a settled one.
    check(`scale to ${name}: the history is kept`, r.engine.stats.renderWidth === Math.round(W * scale) && (scale === 1 || after < 0.75 * started) && after <= 1.5 * settled, table[name]);
    await settle(r, SETTLE);
  }
  check('scale changes: no GPU errors or late compiles', clean(r), problems(r));
  r.close();
}

/** A sky of bright squares, so that a background shows and has detail to reconstruct. */
function squares(): { width: number; height: number; data: Uint8Array } {
  const width = 256, height = 128, data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(((x >> 3) + (y >> 3)) & 1 ? [90, 150, 230, 255] : [230, 200, 120, 255], (y * width + x) * 4);
  }
  return { width, height, data };
}

/** What a main pass draws besides opaque statics: each with the scene options it needs and how it is added. */
const DRAWN: readonly { name: string; open?: boolean; glass?: boolean; options?: SceneOptions; add(scene: Scene): unknown }[] = [
  { name: 'background', open: true, add: (scene) => createBackground(scene, { sky: squares() }) },
  {
    name: 'particles',
    options: { particles: [{ name: 'sparks', capacity: 400, life: 1, rate: 300, size: 0.1, speed: 0.6, spread: 1, color: [1, 0.55, 0.1, 1], blend: 'additive' }] } as SceneOptions,
    add: (scene) => scene.addEmitter('sparks', { position: [0, 1.2, 0] }),
  },
  {
    name: 'volume',
    options: { volumes: [{ size: { width: 16, height: 16, depth: 16 }, position: [0, 1, -0.5], halfSize: [1, 0.6, 0.6], density: new Uint8Array(4096).fill(140), medium: { scattering: [0, 0, 0], extinction: 1.2, emission: [0.5, 0.2, 0.05] } }] } as SceneOptions,
    add: () => {},
  },
  {
    name: 'lines',
    options: { lines: true } as SceneOptions,
    add: (scene) => scene.createLines({ kind: 'segments', positions: Array.from({ length: 16 }, (_, i) => [-1.6 + i * 0.2, 0.1, 0.4, -1.2 + i * 0.2, 1.9, 0]).flat(), color: [0.1, 1, 0.4, 1], size: 2 }),
  },
  { name: 'glass', glass: true, add: () => {} },
];

/** Each drawn upscaled with no GPU error, and as close to the reference as plain scaling of the same frame at least. */
async function drawn(): Promise<void> {
  const table: Record<string, Row> = {};
  harness.stats.drawn = table;
  for (const d of DRAWN) {
    const pictures: Uint8ClampedArray[] = [];
    for (const o of [{ msaa: 4 as const, width: W * 4, height: H * 4 }, { scale: 0.5, upscaler: true }, { scale: 0.5 }]) {
      const r = await run({ ...o, open: d.open, glass: d.glass, options: d.options });
      await d.add(r.scene);
      await settle(r, SETTLE);
      pictures.push(o.width === undefined ? r.read() : boxDownsample(r.read(), W, H, 4));
      check(`${d.name}${o.upscaler ? ' upscaled' : o.width ? ' reference' : ' plain'}: no GPU errors or late compiles`, clean(r) && (!o.upscaler || r.upscaler!.active), problems(r));
      r.close();
    }
    const [ref, temporal, plain] = pictures;
    // Without it the content is another picture: it is in the reference.
    const bare = await run({ scale: 0.5, open: d.open, options: d.options });
    await settle(bare, SETTLE);
    // A volume and glass are part of the scene from its load, so the bare one holds them too.
    const present = d.name === 'volume' || d.glass ? 1 : diffImages(bare.read(), plain, W, 8).pixels;
    bare.close();
    const row = table[d.name] = { temporal: fix(meanAbsError(temporal, ref)), bilinear: fix(meanAbsError(plain, ref)), pixels: present };
    check(`${d.name}: drawn, and no worse than 1.1 × bilinear upscaled`, present > 0 && row.temporal <= 1.1 * row.bilinear, row);
  }
}

type Rect = { x: number; y: number; width: number; height: number };
const LEFT: Rect = { x: 0, y: 0, width: W / 2, height: H }, RIGHT: Rect = { x: W / 2, y: 0, width: W / 2, height: H };
const INSET: Rect = { x: 8, y: 8, width: 128, height: 96 };

/** A run that draws a list of canvas views in place of Engine.frame. */
async function viewRun(o: Options, views: { rect?: Rect; upscale?: boolean }[]) {
  const r = await run(o);
  const list = await r.engine.prepareViews(r.scene, views.map((v) => ({ camera: r.camera, ...v })));
  const draw = (): void => r.engine.frameViews(r.scene, list, clock += 1000 / 60);
  const loading = (): boolean => views.some((_, i) => r.upscaler?.view(list, i).reason === 'loading');
  return {
    ...r, list, draw,
    /**
     * N frames from a fresh history, once every view's instance is there: when that is depends on the device, and the
     * jitter's phase would differ with it.
     */
    async settled(count: number): Promise<Uint8ClampedArray> {
      for (let i = 0; i < 600 && (i < 2 || loading()); i++) {
        await new Promise(requestAnimationFrame);
        draw();
      }
      for (let i = 0; i < views.length; i++) list.cut(i);
      return this.paced(count);
    },
    /** `count` frames, a real one between each two so that what loads meanwhile arrives. */
    async paced(count: number): Promise<Uint8ClampedArray> {
      for (let i = 0; i < count; i++) {
        await new Promise(requestAnimationFrame);
        draw();
      }
      return r.read();
    },
  };
}

/** Pixels of a rectangle in which two pictures differ. */
function differ(a: Uint8ClampedArray, b: Uint8ClampedArray, rect: Rect, width = W): number {
  let n = 0;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const i = (y * width + x) * 4;
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
    }
  }
  return n;
}

/**
 * Canvas views (Engine.frameViews), each upscaled with a history of its own: a view beside another draws what it draws
 * alone, what is done to one leaves the other's picture, and frames without a pause between them draw what paced ones do.
 */
async function views(): Promise<void> {
  const o: Options = { scale: 0.5, upscaler: true };
  const N = 16;
  const alone = async (rect: Rect, upscaler: boolean): Promise<Uint8ClampedArray> => {
    const r = await viewRun({ ...o, upscaler }, [{ rect }]);
    const out = await r.settled(N);
    r.close();
    return out;
  };
  const left = await alone(LEFT, true), right = await alone(RIGHT, true), plainRight = await alone(RIGHT, false), plainLeft = await alone(LEFT, false);
  check('views: a view alone is upscaled', differ(left, plainLeft, LEFT) > 1000 && differ(right, plainRight, RIGHT) > 1000,
    { left: differ(left, plainLeft, LEFT), right: differ(right, plainRight, RIGHT) });

  const mixed = await viewRun(o, [{ rect: LEFT }, { rect: RIGHT, upscale: false }]);
  const m = await mixed.settled(N);
  const u = mixed.upscaler!;
  check('views: one upscaled beside one not, each as alone', differ(m, left, LEFT) === 0 && differ(m, plainRight, RIGHT) === 0 && clean(mixed),
    { left: differ(m, left, LEFT), right: differ(m, plainRight, RIGHT), ...problems(mixed) });
  check('views: says which is which', u.view(mixed.list, 0).active && !u.view(mixed.list, 1).active && u.view(mixed.list, 1).reason === 'off' && u.active,
    { first: u.view(mixed.list, 0).reason, second: u.view(mixed.list, 1).reason });
  mixed.close();

  // Room for one view's textures: 48 bytes a pixel. The first of the list takes it.
  const tight = await viewRun(o, [{ rect: LEFT }, { rect: RIGHT }]);
  tight.upscaler!.maxBytes = 48 * LEFT.width * LEFT.height;
  const t = await tight.settled(N);
  const tu = tight.upscaler!;
  check('views: maxBytes for one upscales the first and leaves the second as without',
    differ(t, left, LEFT) === 0 && differ(t, plainRight, RIGHT) === 0 && tu.view(tight.list, 1).reason === 'memory' && clean(tight),
    { left: differ(t, left, LEFT), right: differ(t, plainRight, RIGHT), second: tu.view(tight.list, 1).reason, ...problems(tight) });
  tight.close();

  const both = await viewRun(o, [{ rect: LEFT }, { rect: RIGHT }]);
  const b = await both.settled(N);
  check('views: both upscaled, each as alone', differ(b, left, LEFT) === 0 && differ(b, right, RIGHT) === 0 && clean(both),
    { left: differ(b, left, LEFT), right: differ(b, right, RIGHT), ...problems(both) });
  // What is done to the left view alone.
  const control = await viewRun(o, [{ rect: LEFT }, { rect: RIGHT }]);
  await control.settled(N);
  for (const [name, act] of [['cut', () => both.list.cut(0)], ['setMask', () => both.list.setMask(0, 0)]] as const) {
    act();
    const now = await both.paced(1), was = await control.paced(1);
    check(`views: ${name} of one leaves the other's picture`, differ(now, was, RIGHT) === 0 && differ(now, was, LEFT) > 0,
      { right: differ(now, was, RIGHT), left: differ(now, was, LEFT) });
  }
  both.close(); control.close();

  // A resize of the canvas resizes the view that fills it and not the inset.
  const inset = [{}, { rect: INSET }];
  const resized = await viewRun(o, inset), still = await viewRun(o, inset);
  await resized.settled(N); await still.settled(N);
  resized.engine.resize(W + 64, H + 32, 1);
  const after = await resized.paced(4), kept = await still.paced(4);
  let off = 0;
  for (let y = INSET.y; y < INSET.y + INSET.height; y++) {
    for (let x = INSET.x; x < INSET.x + INSET.width; x++) {
      const i = (y * (W + 64) + x) * 4, k = (y * W + x) * 4;
      if (after[i] !== kept[k] || after[i + 1] !== kept[k + 1] || after[i + 2] !== kept[k + 2]) off++;
    }
  }
  const ru = resized.upscaler!;
  check('views: a resize of one leaves the other', off === 0 && ru.view(resized.list, 0).active && ru.view(resized.list, 1).active && clean(resized),
    { pixels: off, ...problems(resized) });
  resized.close(); still.close();

  // Frames drawn one after another with no pause, from the one in which both views start (tier 'low' makes each view's
  // targets again for that).
  for (const tier of ['medium', 'low'] as const) {
    const runs = [];
    for (let k = 0; k < 2; k++) {
      const r = await viewRun({ ...o, tier }, [{ rect: LEFT }, { rect: RIGHT }]);
      r.draw();
      // Time for both views' passes to be made, with no frame drawn.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      runs.push(r);
    }
    const [burst, slow] = runs;
    for (let i = 0; i < N; i++) burst.draw();
    const fast = burst.read(), want = await slow.paced(N);
    const all: Rect = { x: 0, y: 0, width: W, height: H };
    const bu = burst.upscaler!;
    check(`views, ${tier}: frames without a pause as paced ones`,
      differ(fast, want, all) === 0 && bu.view(burst.list, 0).active && bu.view(burst.list, 1).active && clean(burst),
      { pixels: differ(fast, want, all), ...problems(burst) });
    burst.close(); slow.close();
  }
}

/**
 * A portal's view cut to another picture: how much of the old one stays on the surface that shows it, and that the rest
 * of the picture keeps its history. Each mode runs three engines in step: the old picture throughout, the new one
 * throughout, and the cut.
 */
async function portal(): Promise<void> {
  const modes = [
    { name: 'canvas view, upscaler 50%', frame: false, o: { upscaler: true, scale: 0.5 } },
    { name: 'canvas view, upscaler 100%', frame: false, o: { upscaler: true, scale: 1 } },
    { name: 'canvas view, upscaler 67%', frame: false, o: { upscaler: true, scale: 2 / 3 } },
    { name: 'canvas view, upscaler 75%', frame: false, o: { upscaler: true, scale: 0.75 } },
    { name: 'canvas view, TAA', frame: false, o: {} },
    { name: 'frame, upscaler 50%', frame: true, o: { upscaler: true, scale: 0.5 } },
    { name: 'frame, upscaler 100%', frame: true, o: { upscaler: true, scale: 1 } },
    { name: 'frame, TAA', frame: true, o: { set: { taa: true } } },
  ];
  const table: Record<string, Row> = {};
  harness.stats.portal = table;
  const NEXT: [number, number, number, number, number, number] = [3, 3, 2.5, 0, 0.2, -1];
  for (const mode of modes) {
    const open = async () => {
      const r = await run({ ...mode.o, portal: true });
      const eye = r.engine.createCamera();
      lookAt(eye, 0, 1.5, 3.6, 0, 0.7, -1);
      const intoPortal = { camera: eye, destination: 0, mask: 1 };
      const main = { camera: r.camera, ...(mode.o.upscaler ? {} : { temporalScale: 1 }) };
      const list = await r.engine.prepareViews(r.scene, mode.frame ? [intoPortal] : [intoPortal, main]);
      const draw = async (): Promise<void> => {
        await new Promise(requestAnimationFrame);
        r.engine.frameViews(r.scene, list, clock += 1000 / 60);
        if (mode.frame) r.engine.frame(r.scene, r.camera, clock);
      };
      return { ...r, eye, list, draw };
    };
    const old = await open(), fresh = await open(), cut = await open();
    lookAt(fresh.eye, ...NEXT);
    const all = [old, fresh, cut];
    // Until the upscaler's targets are there, then every history from one start.
    for (let i = 0; i < 20; i++) for (const r of all) await r.draw();
    for (const r of all) {
      r.engine.cut();
      for (let i = 0; i < r.list.views.length; i++) r.list.cut(i);
    }
    for (let i = 0; i < 32; i++) for (const r of all) await r.draw();
    lookAt(cut.eye, ...NEXT);
    cut.list.cut(0);
    const row: Row = table[mode.name] = {};
    for (let k = 1; k <= 8; k++) {
      const shots: Uint8ClampedArray[] = [];
      for (const r of all) { await r.draw(); shots.push(r.read()); }
      if ((k & (k - 1)) !== 0) continue;
      const [a, b, x] = shots;
      let kept = 0, span = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
      for (let y = 0; y < H; y++) {
        for (let px = 0; px < W; px++) {
          const i = (y * W + px) * 4;
          if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) <= 60) continue;
          for (let c = 0; c < 3; c++) { kept += (x[i + c] - b[i + c]) * (a[i + c] - b[i + c]); span += (a[i + c] - b[i + c]) ** 2; }
          x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
      }
      // Pixels away from the portal: what the cut run draws there is what the run without a cut draws.
      let outside = 0;
      for (let y = 0; y < H; y++) {
        for (let px = 0; px < W; px++) {
          if (px >= x0 - 8 && px <= x1 + 8 && y >= y0 - 8 && y <= y1 + 8) continue;
          const i = (y * W + px) * 4;
          if (x[i] !== a[i] || x[i + 1] !== a[i + 1] || x[i + 2] !== a[i + 2]) outside++;
        }
      }
      row[`left ${k}`] = fix(kept / span);
      row[`outside ${k}`] = outside;
      row.box = (x1 - x0 + 1) * (y1 - y0 + 1);
    }
    check(`portal cut, ${mode.name}: the rest keeps its history`, row.box > 2000 && [1, 2, 4, 8].every((k) => row[`outside ${k}`] === 0) && clean(cut),
      { ...row, ...problems(cut) });
    // The TAA rows come last of their kind: each upscaler's leftover is then not above TAA's.
    if (mode.o.upscaler !== true) {
      for (const [name, other] of Object.entries(table)) {
        if (name.startsWith(mode.frame ? 'frame, upscaler' : 'canvas view, upscaler')) {
          check(`portal cut, ${name}: no more of the old picture than TAA leaves`, [1, 2, 4, 8].every((k) => other[`left ${k}`] <= row[`left ${k}`]), { ...other });
        }
      }
    }
    for (const r of all) r.close();
  }
}

/** Mean absolute difference of the colour channels over the pixels of `mask`. */
function errorIn(a: Uint8ClampedArray, b: Uint8ClampedArray, mask: Uint8Array): number {
  let sum = 0, n = 0;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    for (let c = 0; c < 3; c++) sum += Math.abs(a[p * 4 + c] - b[p * 4 + c]);
    n += 3;
  }
  return sum / n;
}

/**
 * Surfaces whose picture changes where they stand, with the mark and without it, and the engine's TAA: a portal at rest
 * and one whose view slides, a panel whose light flickers and one whose texture scrolls. `error` is against a picture
 * of 4 × 4 the pixels and 4 samples, `change` from one frame to the next, `left` the share of the old light.
 */
async function reactive(): Promise<void> {
  const table: Record<string, Row> = {};
  harness.stats.reactive = table;
  const FRAMES = 40;
  interface Drawn { read(): Uint8ClampedArray; draw(i: number): Promise<void>; close(): void; readonly engine: Engine; readonly reports: string[] }
  const open = async (o: Options, portal: boolean, state: (r: Run, eye: Camera, i: number) => void): Promise<Drawn> => {
    const r = await run(o);
    const eye = r.engine.createCamera();
    lookAt(eye, 0, 1.5, 3.6, 0, 0.7, -1);
    const list = portal ? await r.engine.prepareViews(r.scene, [{ camera: eye, destination: 0, mask: 1 }]) : null;
    return {
      ...r,
      async draw(i) {
        state(r, eye, i);
        await new Promise(requestAnimationFrame);
        if (list !== null) r.engine.frameViews(r.scene, list, clock += 1000 / 60);
        r.engine.frame(r.scene, r.camera, clock += 1000 / 60);
      },
    };
  };
  const marked = (r: Drawn, on: boolean): void => { (r as unknown as Run).upscaler && (((r as unknown as Run).upscaler as unknown as { unmarked?: boolean }).unmarked = !on); };
  const BIG = { msaa: 4 as const, width: W * 4, height: H * 4 };
  /** The pictures of the last two frames of a run; the reference's downsampled. */
  const last = async (r: Drawn, big: boolean): Promise<[Uint8ClampedArray, Uint8ClampedArray]> => {
    const out: Uint8ClampedArray[] = [];
    const frames = big ? 2 : FRAMES;
    for (let i = FRAMES - frames; i < FRAMES; i++) {
      await r.draw(i);
      if (i >= FRAMES - 2) out.push(big ? boxDownsample(r.read(), W, H, 4) : r.read());
    }
    r.close();
    return [out[0], out[1]];
  };
  const slideEye = (speed: number) => (_: Run, eye: Camera, i: number): void => lookAt(eye, i * speed, 1.5, 3.6, i * speed, 0.7, -1);
  const scroll = (r: Run, _: Camera, i: number): void => r.scene.materials[5].setTextureTransform('color', i * 0.004, 0, 0, 1, 1);
  const cases = [
    { name: 'portal at rest', portal: true, o: { portal: true } as Options, state: slideEye(0), other: slideEye(0.4) },
    { name: 'portal sliding', portal: true, o: { portal: true } as Options, state: slideEye(0.004), other: slideEye(0.4) },
    { name: 'panel scrolling', portal: false, o: { panel: ['scroll', true] } as Options, state: scroll, other: (r: Run): void => r.scene.materials[5].setTextureTransform('color', 0.37, 0.21, 0, 1, 1) },
  ];
  for (const c of cases) {
    const ref = await last(await open({ ...c.o, ...BIG }, c.portal, c.state), true);
    const elsewhere = await last(await open({ ...c.o, ...BIG }, c.portal, c.other), true);
    const mask = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) mask[p] = [0, 1, 2].reduce((n, k) => n + Math.abs(ref[1][p * 4 + k] - elsewhere[1][p * 4 + k]), 0) > 60 ? 1 : 0;
    table[`${c.name}, reference`] = { error: 0, change: fix(errorIn(ref[0], ref[1], mask)), pixels: mask.reduce((a, b) => a + b, 0) };
    for (const kind of ['marked', 'unmarked', 'TAA'] as const) {
      for (const scale of kind === 'TAA' ? [1] : [0.5, 1]) {
        const o: Options = kind === 'TAA' ? { ...c.o, set: { taa: true } } : { ...c.o, upscaler: true, scale };
        if (c.o.panel) o.panel = ['scroll', kind !== 'unmarked'];
        const r = await open(o, c.portal, c.state);
        marked(r, kind !== 'unmarked');
        const [a, b] = await last(r, false);
        table[`${c.name}, ${kind} ${scale * 100}%`] = { error: fix(errorIn(b, ref[1], mask)), change: fix(errorIn(a, b, mask)) };
      }
    }
  }
  // The flicker: the panel's light drops to a fifth in one frame.
  const bright = [0.9, 0.5, 0.1], dim = [0.18, 0.1, 0.02];
  for (const kind of ['marked', 'unmarked', 'TAA'] as const) {
    for (const scale of kind === 'TAA' ? [1] : [0.5, 1]) {
      const o: Options = { panel: ['glow', kind !== 'unmarked'], ...(kind === 'TAA' ? { set: { taa: true } } : { upscaler: true, scale }) };
      const lit = (at: number) => (r: Run, _: Camera, i: number): void => { r.scene.materials[5].emissive = i < at ? bright : dim; };
      const all = [await open(o, false, lit(1e9)), await open(o, false, lit(0)), await open(o, false, lit(32))];
      const row: Row = table[`panel flickering, ${kind} ${scale * 100}%`] = {};
      for (let i = 0; i < 40; i++) {
        const shots: Uint8ClampedArray[] = [];
        for (const r of all) { await r.draw(i); shots.push(r.read()); }
        const k = i - 31;
        if (k < 1 || (k & (k - 1)) !== 0) continue;
        const [a, b, x] = shots;
        let kept = 0, span = 0;
        for (let p = 0; p < W * H; p++) {
          const j = p * 4;
          if (Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]) <= 60) continue;
          for (let n = 0; n < 3; n++) { kept += (x[j + n] - b[j + n]) * (a[j + n] - b[j + n]); span += (a[j + n] - b[j + n]) ** 2; }
        }
        row[`left ${k}`] = fix(kept / span);
      }
      for (const r of all) r.close();
    }
  }
  // Still lines a pixel wide: the 3 × 3 samples of one jittered frame hit them or miss them, which is no change of the
  // picture, so under the mark the picture comes to rest as it does without. `moving` counts the pixels that move by a
  // quarter of the lines' contrast from one frame to the next in the last 32 frames of 96.
  for (const scale of [0.5, 2 / 3, 1]) {
    for (const kind of ['marked', 'unmarked'] as const) {
      const r = await open({ tubes: true, upscaler: true, scale }, false, () => {});
      marked(r, kind === 'marked');
      let before: Uint8ClampedArray | null = null, low = 255, high = 0;
      const moved = new Uint8Array(W * H);
      for (let i = 0; i < 96; i++) {
        await r.draw(i);
        if (i < 63) continue;
        const now = r.read();
        // The wall's and the lines' green, over the middle rows, which the lines cross.
        for (let p = (W * H) / 2 - 8 * W; p < (W * H) / 2 + 8 * W; p++) { low = Math.min(low, now[p * 4 + 1]); high = Math.max(high, now[p * 4 + 1]); }
        if (before !== null) for (let p = 0; p < W * H; p++) moved[p] = Math.max(moved[p], Math.abs(now[p * 4 + 1] - before[p * 4 + 1]));
        before = now;
      }
      table[`lines at rest, ${kind} ${Math.round(scale * 100)}%`] = { moving: moved.reduce((n, v) => n + +(v > (high - low) / 4), 0), contrast: high - low };
      check(`reactive: the lines' frames are clean, ${kind} ${Math.round(scale * 100)}%`, r.engine.stats.gpuErrors === 0 && r.engine.stats.lateCompiles === 0 && r.reports.length === 0,
        { gpuErrors: r.engine.stats.gpuErrors, late: r.engine.stats.lateCompiles, reports: r.reports.join('; ').slice(0, 200) });
      r.close();
    }
  }
  const at = (name: string): Row => table[name];
  for (const scale of [50, 67, 100]) {
    const on = at(`lines at rest, marked ${scale}%`), off = at(`lines at rest, unmarked ${scale}%`);
    check(`reactive: still lines a pixel wide at ${scale}% rest as unmarked ones`, on.contrast > 60 && on.moving <= off.moving * 1.2 + 20, { marked: on.moving, unmarked: off.moving, contrast: on.contrast });
  }
  // A still portal keeps its antialiasing under the mark, and changes about as little from frame to frame as under TAA.
  for (const scale of [50, 100]) {
    const on = at(`portal at rest, marked ${scale}%`), off = at(`portal at rest, unmarked ${scale}%`);
    check(`reactive: a still portal at ${scale}% as antialiased as unmarked`, on.error <= off.error * 1.1 && on.change <= at('portal at rest, TAA 100%').change * 1.1,
      { marked: on.error, unmarked: off.error, change: on.change });
  }
  // A flickering light: little of the old one stays under the hint.
  for (const scale of [50, 100]) {
    const on = at(`panel flickering, marked ${scale}%`), taa = at('panel flickering, TAA 100%');
    check(`reactive: a flickering panel at ${scale}% leaves no more than under TAA`, [1, 2, 4, 8].every((k) => on[`left ${k}`] <= taa[`left ${k}`]), { ...on });
  }
  check('reactive surfaces measured', Object.keys(table).length === 29 && Object.values(table).every((r) => Object.values(r).every(Number.isFinite)), { rows: Object.keys(table).length });
}

const hook = (name: string, wgsl: string): ScreenHookDesc => ({ name, wgsl });
const same = hook('same', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }');
const take = hook('take', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return fromAt(c.uv).rgb; }');
const shown = hook('shown', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }');
const takeShown = hook('takeShown', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return fromAt(c.uv).rgb; }');
/** A chain that changes nothing, with targets of the scene's size, of the canvas's and a history. */
const CHAIN: ScreenPassDesc[] = [
  { name: 'colour', hook: same, output: {} },
  { name: 'back', hook: take, inputs: { from: 'colour' } },
  { name: 'held', hook: same, output: {}, history: true, stage: 'after-temporal' },
  { name: 'display', hook: shown, output: {}, stage: 'after-output' },
  { name: 'displayBack', hook: takeShown, inputs: { from: 'display' }, stage: 'after-output' },
];

/**
 * Tier 'low' allocates scene targets below the canvas's size, which the upscaler grows: the picture and target bytes come
 * back when it is off and when it is removed, with and without a screen chain.
 */
async function smallerTargets(): Promise<void> {
  for (const [name, options] of [['low tier', {}], ['low tier with a chain', { screen: CHAIN }]] as const) {
    const o: Options = { tier: 'low', options };
    const never = await run(o);
    await settle(never, 6);
    const picture = never.read(), bytes = never.engine.stats.targetBytes;
    never.close();
    const r = await run(o);
    await settle(r, 6);
    const upscaler = await createUpscaler(r.scene);
    const state = async (label: string, on: boolean): Promise<void> => {
      await settle(r, 8);
      const now = r.engine.stats.targetBytes;
      if (on) check(`${name}, ${label}: upscaling in larger targets`, upscaler.active && now > bytes && clean(r), { never: bytes, now, ...problems(r) });
      else {
        const d = diffImages(picture, r.read(), W, 0);
        check(`${name}, ${label}: the picture and target bytes without an upscaler`, d.pixels === 0 && now === bytes && clean(r),
          { pixels: d.pixels, maxDiff: d.maxDiff, never: bytes, now, ...problems(r) });
      }
    };
    await state('made', true);
    upscaler.enabled = false; await state('disabled', false);
    upscaler.enabled = true; await state('enabled again', true);
    upscaler.remove(); await state('removed', false);
    r.close();
  }
}

/** Where it cannot run it draws what the settings give without it, and says why. */
async function fallbacks(): Promise<void> {
  const same = async (name: string, a: Options, set: Record<string, unknown>, reason: string): Promise<void> => {
    const pictures: Uint8ClampedArray[] = [], ages: number[] = [];
    for (const upscaler of [false, true]) {
      // Set before the scene loads, so both runs load the temporal code at the same point.
      const r = await run({ ...a, upscaler, set });
      await settle(r, 8);
      pictures.push(r.read());
      ages.push(r.engine.stats.taa.historyFrames);
      const u = r.upscaler;
      if (u !== null) check(`fallback ${name}: says why`, !u.active && u.reason === reason, { active: u.active, reason: u.reason });
      r.close();
    }
    const d = diffImages(pictures[0], pictures[1], W, 0);
    check(`fallback ${name}: the same picture`, d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, ages: ages.join() });
  };
  if (BACKEND === 'webgl2') {
    await same('webgl2 spatial', { scale: 0.5 }, {}, 'webgl2');
    await same('webgl2 taa', { scale: 0.5 }, { taa: true }, 'webgl2');
    return;
  }
  await same('multisampled', { scale: 0.5, msaa: 4 }, {}, 'multisampled');
  await same('multisampled taa', { scale: 0.5, msaa: 4 }, { taa: true }, 'multisampled');

  // Removed, an upscaler leaves the picture of an engine that never had one, material bias included.
  const never = await run({ scale: 0.5 });
  await settle(never, 4);
  const off = { targets: never.engine.stats.targetBytes, picture: never.read() };
  never.close();
  const r = await run({ scale: 0.5 });
  await settle(r, 4);
  const upscaler = await createUpscaler(r.scene);
  let frames = 0;
  while (!upscaler.active && frames < 120) { await r.step(); frames++; }
  await settle(r, 4);
  const on = { targets: r.engine.stats.targetBytes, bias: upscaler.mipBias };
  check('made after load', upscaler.active && on.bias < -1.9 && clean(r), { frames, ...on, ...problems(r) });
  upscaler.remove();
  await settle(r, 4);
  const d = diffImages(off.picture, r.read(), W, 0);
  check('removed: the picture of an engine that never had one', d.pixels === 0 && clean(r), { pixels: d.pixels, maxDiff: d.maxDiff, ...problems(r) });
  check('removed: targets released', r.engine.stats.targetBytes < on.targets && !upscaler.active, { never: off.targets, on: on.targets, after: r.engine.stats.targetBytes });
  r.close();
  await smallerTargets();
}

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1] ?? 0;

/** The median GPU time of a sliding camera at 1920 × 1080, with what creating the scene and its first frame took. */
async function time(o: Options, set: Record<string, unknown> = {}, old = false): Promise<Timed> {
  const started = performance.now();
  const r = await run({ ...o, width: 1920, height: 1080 });
  Object.assign(r.engine.post, { sharpen: 0 }, set);
  if (old) resolveOld(r);
  await r.step();
  const firstFrameMs = performance.now() - started;
  const times: number[] = [];
  let last = 0;
  const windows: Span[] = [], count = span(windows);
  for (let i = 0, long = false; i < 160 || !long; i++) {
    slide(r.camera, i % 48);
    await r.step();
    const s = r.engine.stats;
    if (i <= 40) continue;
    long = count() >= ROW_MS;
    if ((s.gpuSampleFrame ?? 0) !== last) { last = s.gpuSampleFrame ?? 0; times.push(s.gpuMs.total); }
  }
  const row = { gpuMs: fix(median(times)), samples: times.length, firstFrameMs: fix(firstFrameMs), targetBytes: r.engine.stats.targetBytes, renderWidth: r.engine.stats.renderWidth };
  r.close();
  return { row, windows };
}

/** A timed run as a row of its own, for a runner that judges the card's clock over each. */
const timedRow = (name: string, t: Timed): object => ({ name, ms: t.row.gpuMs, samples: t.row.samples, windows: t.windows });

/** Native TAA against the upscaler at 2/3, paired and in alternating order (the plan's reconstruction cost). */
async function cost(): Promise<void> {
  const native: Options = { scale: 1 }, upscaled: Options = { scale: 2 / 3, upscaler: true };
  const taa: number[] = [], again: number[] = [], temporal: number[] = [], saving: number[] = [], noise: number[] = [];
  let bytes: Row = {}, samples = Infinity;
  const rows: object[] = [];
  for (let i = 0; i < 5; i++) {
    const a = i % 2 === 0 ? await time(native, { taa: true }) : null;
    const t = await time(upscaled);
    const b = a ?? await time(native, { taa: true });
    const c = await time(native, { taa: true });
    rows.push(timedRow('native TAA', b), timedRow('temporal 67%', t), timedRow('native TAA again', c));
    taa.push(b.row.gpuMs); temporal.push(t.row.gpuMs); again.push(c.row.gpuMs);
    saving.push(100 * (1 - t.row.gpuMs / b.row.gpuMs)); noise.push(100 * Math.abs(1 - c.row.gpuMs / b.row.gpuMs));
    bytes = { taaBytes: b.row.targetBytes, temporalBytes: t.row.targetBytes, taaFirstFrameMs: b.row.firstFrameMs, temporalFirstFrameMs: t.row.firstFrameMs };
    samples = Math.min(samples, t.row.samples, b.row.samples, c.row.samples);
  }
  harness.stats.table = { cost: {
    taaMs: fix(median(taa)), taaAgainMs: fix(median(again)), temporalMs: fix(median(temporal)), savingPercent: fix(median(saving)),
    savingMin: fix(Math.min(...saving)), savingMax: fix(Math.max(...saving)), noisePercent: fix(median(noise)), noiseMax: fix(Math.max(...noise)), samples, ...bytes,
  } };
  harness.stats.rows = rows;
  check('cost ran', samples > 10, { samples });
}

/** Median GPU frame time of every kind at 1920 × 1080 (preliminary). */
async function bench(): Promise<void> {
  const table: Record<string, Row> = {};
  harness.stats.table = table;
  const rows: object[] = [];
  harness.stats.rows = rows;
  const measure = async (name: string, o: Options, set: Record<string, unknown> = {}, old = false): Promise<void> => {
    const t = await time(o, set, old);
    table[name] = t.row;
    rows.push(timedRow(name, t));
  };
  await measure('native TAA', { scale: 1 }, { taa: true });
  for (const scale of SCALES) {
    const pct = `${Math.round(scale * 100)}%`;
    await measure(`temporal ${pct}`, { scale, upscaler: true });
    await measure(`control ${pct}`, { scale, upscaler: true }, {}, true);
    await measure(`bilinear ${pct}`, { scale });
  }
  check('bench ran', Object.values(table).every((r) => r.samples > 10), { rows: Object.keys(table).length });
}

try {
  const only = params.get('only');
  if (params.has('track')) await runTrack(run, BACKEND, params.get('track')!, params.get('bench'));
  else if (params.get('bench') === '1') await bench();
  else if (params.get('bench') === 'cost') await cost();
  else {
    if (BACKEND === 'webgpu' && (only ?? 'quality') === 'quality') await quality();
    if (BACKEND === 'webgpu' && (only ?? 'steady') === 'steady') await steady();
    if (BACKEND === 'webgpu' && (only ?? 'extras') === 'extras') { await cut(); await others(); await chain(); }
    if (BACKEND === 'webgpu' && (only ?? 'scales') === 'scales') await scales();
    if (BACKEND === 'webgpu' && (only ?? 'drawn') === 'drawn') await drawn();
    if (BACKEND === 'webgpu' && (only ?? 'views') === 'views') await views();
    if (BACKEND === 'webgpu' && (only ?? 'portal') === 'portal') await portal();
    if (BACKEND === 'webgpu' && (only ?? 'reactive') === 'reactive') await reactive();
    if ((only ?? 'fallbacks') === 'fallbacks') await fallbacks();
  }
} catch (error) {
  check('the page ran', false, { error: error instanceof Error ? `${error.message} ${error.stack?.slice(0, 400)}` : String(error) });
}
finishChecks();
// The runner counts frames once the checks are in.
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
