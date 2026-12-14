// The portal lookup without the frame's jitter (src/render/view-unjitter.ts), on the backend the page runs:
//   still   a temporal canvas view shows a portal at the texels a view without jitter shows, still and moving (the
//           movers' velocity carries it), a static and a spawned one; a view without a resolve in the same frame, and a
//           view drawing a portal into a target, read no jitter: their pixels are a list's without any temporal view
//   parity  at a jitter of 0 a re-keyed material draws bit for bit as the plain one, lit, casting a shadow and receiving
//           one, the direct way and the HDR way
//   edit    an edit that adds a material and a mesh drawn with the portal's material, and replaces the portal static's
//           mesh, succeeds; the static and the new mesh's spawn draw unjittered
// Every engine draws again after a pause before its GPU errors are read.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent, type TextureDesc } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { backend, destroy, plane } from './shared.ts';

// A view 192 × 108 output pixels, an orthographic height of 2: 54 pixels a unit.
const W = 192, H = 108, PX = 1 / 54;
// The targets: 48 × 27 texels, a checker of single texels drawn 1:1, which a portal magnifies 2.8 times.
const TW = 48, TH = 27;

/** The checker; with `rows`, only its first rows and a flat grey below them. */
function checker(rows = TH): TextureDesc {
  const data = new Uint8Array(TW * TH * 4);
  for (let y = 0; y < TH; y++) {
    for (let x = 0; x < TW; x++) data.set(y >= rows ? [180, 170, 160, 255] : (x + y) % 2 === 0 ? [230, 210, 40, 255] : [20, 40, 200, 255], (y * TW + x) * 4);
  }
  return { name: 'checker', usage: 'baseColor', image: { width: TW, height: TH, data }, mipmaps: false };
}

const camera = (engine: Engine, height: number, x = 0) =>
  engine.createCamera({ projection: 'orthographic', height, position: [x, 0, 3], target: [x, 0, 0], near: 0.1, far: 20 });

async function engineOn(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  const probe = document.createElement('canvas');
  probe.width = width; probe.height = height;
  const ctx = probe.getContext('2d', { willReadFrequently: true, alpha: false })!;
  const read = (): Uint8ClampedArray => { ctx.drawImage(canvas, 0, 0); return ctx.getImageData(0, 0, width, height).data; };
  return { canvas, engine, read };
}

/** Largest and mean channel difference of `a` (at x offset `ax`) and `b` (at `bx`) over a rectangle of a view. */
function differ(a: Uint8ClampedArray, ax: number, b: Uint8ClampedArray, bx: number, stride: number, x0: number, y0: number, x1: number, y1: number) {
  let max = 0, sum = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) {
    const d = Math.abs(a[(y * stride + ax + x) * 4 + c] - b[(y * stride + bx + x) * 4 + c]);
    max = Math.max(max, d); sum += d; n++;
  }
  return { max, mean: Math.round(sum / n * 1000) / 1000, toString(): string { return `${max} max, ${this.mean} mean`; } };
}
const shown = (d: object): string => String(d);

/** A portal's interior in view pixels, its silhouette's 3 pixels left out: centre (x, y) in units, half sizes w, h. */
const inside = (x: number, y: number, w: number, h: number) =>
  [Math.ceil((x - w + 16 / 9) / PX) + 3, Math.ceil((1 - y - h) / PX) + 3, Math.floor((x + w + 16 / 9) / PX) - 3, Math.floor((1 - y + h) / PX) - 3] as const;

// ---- still

const P = { w: 0.7, h: 0.39375 };

const target = { usage: 'baseColor', target: { width: TW, height: TH } } as const;
const back = { unlit: true, baseColorFactor: [0.1, 0.1, 0.1, 1] };

/**
 * The source fills the first target 1:1 (an orthographic height of 0.9 at 16:9). With `nested`, the first portal
 * (mesh 1) drawn into the second target too, which the second portal (mesh 3) shows.
 */
function stillContent(nested: boolean): SceneContent {
  return {
    textures: [checker(), target, ...(nested ? [target] : [])],
    meshes: [plane('source', 0.8, 0.45, 0), plane('p1', P.w, P.h, 1), plane('back', 2, 1.2, 2), ...(nested ? [plane('p2', P.w, P.h, 3)] : [])],
    materials: [{ unlit: true, baseColorTexture: 0 }, { unlit: true, baseColorTexture: 1 }, back, ...(nested ? [{ unlit: true, baseColorTexture: 2 }] : [])],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, position: [-0.9, 0, 0], visibility: 4 }, { mesh: 2, position: [0, 0, -0.5], visibility: 4 },
      ...(nested ? [{ mesh: 1, visibility: 2 }] : [])],
  };
}

async function still(): Promise<void> {
  const { canvas, engine, read } = await engineOn(2 * W, H);
  try {
    const scene = await engine.createScene(stillContent(true), { mergeStatics: false });
    const p2 = scene.spawn(3, { position: [0.9, 0, 0], visibility: 4 });
    const source = camera(engine, 0.9), second = camera(engine, 0.7875 * 0.8), left = camera(engine, 2), right = camera(engine, 2);
    const targets = [{ camera: source, mask: 1, destination: 0 }, { camera: second, mask: 2, destination: 1 }];
    const at = (x: number) => ({ x, y: 0, width: W, height: H });
    let f = 0;
    const run = async (views: Awaited<ReturnType<Engine['prepareViews']>>, frames: number, move: boolean) => {
      for (let k = 0; k < frames; k++, f++) {
        await new Promise(requestAnimationFrame);
        // Whole output pixels a frame, so the history the movers' velocity finds is last frame's texel for texel.
        if (move) scene.setPosition(p2, 0.9, (k + 1) * 3 * PX, 0);
        engine.frameViews(scene, views, f * 1000 / 60);
      }
      return read();
    };
    // A list without any temporal view first: the portals draw as before (no material is re-keyed yet).
    const plain = await engine.prepareViews(scene, [...targets, { camera: right, mask: 4, rect: at(W) }]);
    const before = await run(plain, 6, false);
    plain.release();
    const views = await engine.prepareViews(scene, [...targets, { camera: left, mask: 4, rect: at(0), temporalScale: 1 }, { camera: right, mask: 4, rect: at(W) }]);
    const still = await run(views, 12, false);
    const history = views.temporal(2)?.historyFrames ?? -1;
    const moved = await run(views, 8, true);
    for (let k = 0; k < 2; k++) { await new Promise((r) => setTimeout(r, 100)); engine.frameViews(scene, views, f++ * 1000 / 60); }
    const errors = engine.stats.gpuErrors, late = engine.stats.lateCompiles;
    const p1 = inside(-0.9, 0, P.w, P.h), p2At = inside(0.9, 0, P.w, P.h), p2Moved = inside(0.9, 8 * 3 * PX, P.w, P.h);
    // The temporal view (left) against the view without jitter (right) of the same frame.
    const fixed = differ(still, 0, still, W, 2 * W, ...p1), spawned = differ(still, 0, still, W, 2 * W, ...p2At);
    check('unjittered portal under a temporal view', history > 8 && fixed.max <= 2 && spawned.max <= 2 && errors === 0 && late === 0,
      { static: shown(fixed), spawned: shown(spawned), history, errors, late });
    const moving = differ(moved, 0, moved, W, 2 * W, ...p2Moved);
    check('unjittered portal moves with its velocity', moving.max <= 2 && errors === 0, { moving: shown(moving), errors });
    // The view without a resolve, after the temporal one in each frame, against itself in the list without one.
    const own = differ(still, W, before, W, 2 * W, ...p1);
    check('a view without a resolve reads no jitter', own.max === 0, { own: shown(own) });
    // The second target is drawn by a view before the temporal one, through the first portal.
    const nested = differ(still, W, before, W, 2 * W, ...p2At);
    check('a view of a view reads no jitter', nested.max === 0, { nested: shown(nested) });
    views.release();
  } finally { destroy(engine, canvas); }
}

// ---- parity

// Facing the camera along −z: a wall, the portal 0.5 in front of it and a small occluder 0.5 in front of the portal,
// under a light along (−1, 0, −1): the portal's shadow falls 0.5 to the left on the wall, the occluder's on the
// portal's right half.
function parityContent(): SceneContent {
  return {
    // The target shows a band of the checker texel for texel, so a portal sampled a fraction of a texel off differs,
    // and a flat grey across the portal's middle, where the received shadow is read.
    textures: [{ usage: 'baseColor', target: { width: TW, height: TH } }, checker(9)],
    meshes: [plane('source', 0.8, 0.45, 0), plane('wall', 3, 1.5, 1), plane('portal', 0.5, 0.5, 2), plane('occluder', 0.25, 0.25, 1)],
    materials: [{ unlit: true, baseColorTexture: 1 }, { baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 1, metallicFactor: 0 },
      { baseColorTexture: 0, roughnessFactor: 1, metallicFactor: 0 }],
    lights: [{ kind: 'directional', direction: [-1, 0, -1], color: [1, 1, 1], intensity: 2, castShadows: true }],
    // The source hides behind the wall from the main camera.
    statics: [{ mesh: 0, position: [0, 0, -4], visibility: 1 }, { mesh: 1, visibility: 2 }, { mesh: 3, position: [0.75, 0, 1], visibility: 2 }],
  };
}

async function parityFrame(temporal: boolean, direct: boolean): Promise<{ pixels: Uint8ClampedArray; errors: number }> {
  const { canvas, engine, read } = await engineOn(2 * W, H);
  try {
    engine.post.directOutput = direct;
    const scene = await engine.createScene(parityContent(), { mergeStatics: false });
    // The portal as an instance, so its shadow is drawn from the dynamic set's depth list.
    scene.spawn(2, { position: [0, 0, 0.5], visibility: 2 });
    const source = engine.createCamera({ projection: 'orthographic', height: 0.9, position: [0, 0, -3], target: [0, 0, -4], near: 0.1, far: 20 });
    const main = camera(engine, 2);
    const views = await engine.prepareViews(scene, [{ camera: source, mask: 1, destination: 0 },
      ...(temporal ? [{ camera: main, mask: 2, temporalScale: 1 }] : [])]);
    let f = 0;
    for (; f < 6; f++) { await new Promise(requestAnimationFrame); engine.frameViews(scene, views, f * 1000 / 60); }
    // A single-camera frame without its resolve: the jitter is 0.
    engine.frame(scene, main, f++ * 1000 / 60);
    const pixels = read();
    for (let k = 0; k < 2; k++) { await new Promise((r) => setTimeout(r, 100)); engine.frame(scene, main, f++ * 1000 / 60); }
    const errors = engine.stats.gpuErrors;
    views.release();
    return { pixels, errors };
  } finally { destroy(engine, canvas); }
}

async function parity(): Promise<void> {
  // The pixel of a point (x, y) in units, on the 2 W × H canvas at an orthographic height of 2 (x from −32/9).
  const px = (x: number, y: number) => (Math.round((1 - y) / PX) * 2 * W + Math.round((x + 32 / 9) / PX)) * 4;
  for (const direct of [true, false]) {
    const plain = await parityFrame(false, direct), rekeyed = await parityFrame(true, direct);
    let diff = 0;
    for (let i = 0; i < plain.pixels.length; i++) if ((i & 3) !== 3) diff = Math.max(diff, Math.abs(plain.pixels[i] - rekeyed.pixels[i]));
    const p = plain.pixels, at = (x: number, y: number) => p[px(x, y)] + p[px(x, y) + 1] + p[px(x, y) + 2];
    // On the wall: the portal's shadow against open wall; on the portal: the occluder's shadow against its lit half.
    const cast = [at(-0.75, 0), at(1.2, 0.6)], received = [at(0.25, 0), at(-0.25, 0)];
    check(`re-keyed material at jitter 0 draws as the plain one (${direct ? 'direct' : 'HDR'} way)`,
      diff === 0 && cast[0] < cast[1] - 30 && received[0] < received[1] - 30 && plain.errors === 0 && rekeyed.errors === 0,
      { diff, cast: cast.join(' '), received: received.join(' '), errors: plain.errors + rekeyed.errors });
  }
}

// ---- edit

async function edit(): Promise<void> {
  const { canvas, engine, read } = await engineOn(2 * W, H);
  try {
    const scene = await engine.createScene(stillContent(false), { editable: true, mergeStatics: false });
    const source = camera(engine, 0.9), left = camera(engine, 2), right = camera(engine, 2);
    const views = await engine.prepareViews(scene, [{ camera: source, mask: 1, destination: 0 },
      { camera: left, mask: 4, rect: { x: 0, y: 0, width: W, height: H }, temporalScale: 1 }, { camera: right, mask: 4, rect: { x: W, y: 0, width: W, height: H } }]);
    let f = 0;
    const frame = () => engine.frameViews(scene, views, f++ * 1000 / 60);
    for (let k = 0; k < 4; k++) { await new Promise(requestAnimationFrame); frame(); }
    // A material of its own, a mesh with vertex colours (a kind the scene had none of) drawn with the portal's, and the
    // portal static's mesh replaced by the same panel.
    let error = '', drawn = -1;
    try {
      const e = scene.edit();
      e.addMaterials([{ unlit: true, baseColorFactor: [0, 1, 0, 1] }]);
      const mesh = e.addMeshes([buildMesh({ name: 'tinted', material: 1, positions: [-P.w, -P.h, 0, P.w, -P.h, 0, P.w, P.h, 0, -P.w, P.h, 0],
        normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], colors: new Array(16).fill(1), indices: [0, 1, 2, 0, 2, 3] })]);
      e.replaceMesh(1, plane('p1', P.w, P.h, 1));
      const done = e.commit();
      let published = false;
      void done.then(() => { published = true; }, () => { published = true; });
      for (let k = 0; k < 240 && !published; k++) { frame(); await new Promise((r) => setTimeout(r, 0)); }
      await done;
      scene.spawn(mesh, { position: [0.9, 0, 0], visibility: 4 });
      drawn = mesh;
    } catch (e) { error = String((e as Error)?.message ?? e); }
    for (let k = 0; k < 12; k++) { await new Promise(requestAnimationFrame); frame(); }
    const pixels = read();
    for (let k = 0; k < 2; k++) { await new Promise((r) => setTimeout(r, 100)); frame(); }
    const errors = engine.stats.gpuErrors;
    const fixed = differ(pixels, 0, pixels, W, 2 * W, ...inside(-0.9, 0, P.w, P.h)), spawned = differ(pixels, 0, pixels, W, 2 * W, ...inside(0.9, 0, P.w, P.h));
    check('an edit of a re-keyed portal, and its spawn, draw unjittered', error === '' && drawn >= 0 && fixed.max <= 2 && spawned.max <= 2 && errors === 0,
      { error, static: shown(fixed), spawned: shown(spawned), errors });
    views.release();
  } finally { destroy(engine, canvas); }
}

export async function unjitter(): Promise<void> {
  await still();
  await parity();
  await edit();
}
