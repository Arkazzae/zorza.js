// GPU check of camera views (plan 0.6.0, camera views and destinations; src/render/views-webgpu.ts): ordered views of
// one scene into the canvas and a view target, each against a single-camera reference where one exists. The cases:
//   one view        a list of one view of the whole canvas against Engine.frame: the same image, to the bit, and the
//                   same pipeline count, but for the depth resolve that prepareViews makes on WebGPU;
//   side by side    two players on the two halves of the canvas, each camera's mask leaving out the route markers,
//                   against a single-camera engine on a canvas of the half's size drawing the scene without them, to
//                   the bit (dither off: its pattern follows the canvas pixel);
//   map             an orthographic map camera draws into a view target (its mask admits the route markers), and a
//                   player whose mask admits a monitor sampling the target, not the markers: the player's view has
//                   no marker colour off the monitor, the monitor shows the red marker above and left of the green
//                   one (orientation), in their colours, and a marker that moves each frame where this frame put it;
//   side by side upscaled  the same at tier low, below full render scale: each view upscales through uv over its
//                   own rectangle;
//   effects off     at tiers medium and high, two views after bloom, automatic exposure or depth of field were on for a
//                   single camera and went off again: the same image as views of an engine that never had the effect;
//   cut             a cut in one view restarts its history only;
//   display fog     a temporal canvas view (temporalScale 1) of a scene with display-space fog, whose colour format is
//                   not the renderer's: four frames resolve with no GPU error or late compile, and the frame is not
//                   blank (over 5% of pixels differ from the corner pixel by more than 8 in a channel);
//   pick            after a DPR change, a pointer over the right view picks through that view's rectangle and mask;
//   resources       the views' targets follow a canvas resize and go back to the baseline when the list is released.
// Every frame checks that nothing compiled late and no GPU error came. ?backend=webgl2 runs every case on WebGL 2
// (gl/views-gl.ts). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/views-check/index.html --frames 3 [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, toOutputPixels, viewAt, type Camera, type Engine, type SceneContent } from '../../src/engine.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 240, HALF = W / 2;
const WORLD = 1, MARKERS = 2, MONITOR = 4;
const TARGET = 128;

const geometryMesh = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

/** The monitor: a 2 × 1.5 quad facing +z, the map's top-left texel at its top-left corner. */
const monitorMesh = buildMesh({
  name: 'monitor', positions: [-1, -0.75, 0, 1, -0.75, 0, 1, 0.75, 0, -1, 0.75, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 5,
});

/** The scene; `markers` false leaves the route markers out, `target` false the view target and the monitor's material. */
function content(markers: boolean, target: boolean, pick = false): SceneContent {
  const statics: Record<string, unknown>[] = [
    { mesh: 0, position: [0, 0, 0] },
    { mesh: 1, position: [-1.2, 0.5, 0.3] }, { mesh: 1, position: [1.4, 0.5, -0.8] },
  ];
  // Route markers are map annotations: they cast no shadow (shadows ignore camera masks, so a caster a view leaves out
  // still shades what it sees).
  if (markers) {
    statics.push({ mesh: 2, position: [-3, 0.1, -3], materials: [3], visibility: MARKERS, castShadows: false });
    statics.push({ mesh: 2, position: [3, 0.1, 3], materials: [4], visibility: MARKERS, castShadows: false });
  }
  return {
    meshes: [
      buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] }),
      { ...geometryMesh('box', box(1, 1, 1), 1), pick }, geometryMesh('marker', box(1.2, 0.2, 1.2), 3), monitorMesh,
    ],
    textures: target ? [{ name: 'map', usage: 'color', target: { width: TARGET, height: TARGET } }] : [],
    materials: [
      { name: 'ground', color: [0.5, 0.5, 0.5], roughness: 0.9 },
      { name: 'box', color: [0.2, 0.45, 0.8], roughness: 0.5 },
      { name: 'blue', color: [0, 0, 0], emissive: [0, 0, 1] },
      { name: 'red', color: [0, 0, 0], emissive: [1, 0, 0] },
      { name: 'green', color: [0, 0, 0], emissive: [0, 1, 0] },
      target ? { name: 'monitor', unlit: true, colorTexture: 0 } : { name: 'monitor', unlit: true, color: [0, 0, 0] },
    ],
    statics,
    lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  } as unknown as SceneContent;
}

function cameras(engine: Engine): { a: Camera; b: Camera; map: Camera } {
  const a = engine.createCamera(), b = engine.createCamera(), map = engine.createCamera();
  lookAt(a, -2.5, 2.5, 6, 0, 0.6, 0);
  lookAt(b, 4, 2, 3, 0, 0.5, 0);
  map.projection = 'orthographic'; map.height = 8; map.near = 0.1; map.far = 20;
  map.up[0] = 0; map.up[1] = 0; map.up[2] = -1;
  lookAt(map, 0, 10, 0, 0, 0, 0);
  return { a, b, map };
}

async function engineAt(width: number, height: number, tier: 'low' | 'medium' | 'high' = 'medium'): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: 1 / 60, maxDpr: 2, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  engine.post.dither = 0;
  return { engine, canvas };
}

function sub(p: Uint8ClampedArray, width: number, x0: number, y0: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(p.subarray(((y0 + y) * width + x0) * 4, ((y0 + y) * width + x0 + w) * 4), y * w * 4);
  return out;
}

/** One frame of a single-camera engine `width` × `height` drawing `c` from `pose(camera)`. */
async function reference(c: SceneContent, width: number, height: number, pose: (cams: ReturnType<typeof cameras>) => Camera, tier: 'low' | 'medium' = 'medium'): Promise<Uint8ClampedArray> {
  const { engine, canvas } = await engineAt(width, height, tier);
  try {
    const scene = await engine.createScene(c, { mergeStatics: false });
    const cam = pose(cameras(engine));
    engine.frame(scene, cam, 0);
    engine.frame(scene, cam, 16);
    const pixels = readCanvas(canvas);
    scene.destroy();
    return pixels;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

function errors(engine: Engine): { late: number; gpu: number } {
  return { late: engine.stats.lateCompiles, gpu: engine.stats.gpuErrors };
}

/** Pixels where red, green or blue emissive marker colour shows (a channel far above the other two). */
function markerPixels(p: Uint8ClampedArray, width: number, x0: number, y0: number, w: number, h: number, channel: 0 | 1 | 2): { count: number; x: number; y: number } {
  let count = 0, sx = 0, sy = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const i = (y * width + x) * 4, c = p[i + channel], o1 = p[i + ((channel + 1) % 3)], o2 = p[i + ((channel + 2) % 3)];
    if (c > 150 && c > 3 * o1 && c > 3 * o2) { count++; sx += x; sy += y; }
  }
  return { count, x: count > 0 ? sx / count : -1, y: count > 0 ? sy / count : -1 };
}

/** The monitor's bounding box on screen in camera `cam`'s view of `width` × `height` (from its corners), with a margin. */
function monitorBox(cam: Camera, at: readonly number[], width: number, height: number): { x0: number; y0: number; x1: number; y1: number } {
  const m = cam.viewProj;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [cx, cy] of [[-1, -0.75], [1, -0.75], [1, 0.75], [-1, 0.75]]) {
    const x = at[0] + cx, y = at[1] + cy, z = at[2];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    const sx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * 0.5 + 0.5) * width;
    const sy = (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * 0.5) * height;
    x0 = Math.min(x0, sx); y0 = Math.min(y0, sy); x1 = Math.max(x1, sx); y1 = Math.max(y1, sy);
  }
  return { x0: Math.floor(x0) - 2, y0: Math.floor(y0) - 2, x1: Math.ceil(x1) + 2, y1: Math.ceil(y1) + 2 };
}

/** Two views side by side after four frames of one camera; `effect` is on for those four and off for the views. */
async function viewsAfter(tier: 'medium' | 'high', effect: 'bloom' | 'autoExposure' | 'depthOfField' | null): Promise<{ pixels: Uint8ClampedArray; gpu: number }> {
  const { engine, canvas } = await engineAt(W, H, tier);
  try {
    const scene = await engine.createScene(content(false, false), { mergeStatics: false });
    const { a, b } = cameras(engine);
    // A caster that moves every frame: the shadow pass uploads a table as the frame's last upload.
    const moving = scene.add('box', { position: [0, 0.5, 1.5] });
    const set = (on: boolean): void => {
      if (effect === 'bloom') engine.post.bloom = on ? 0.1 : 0;
      else if (effect !== null) engine.post[effect] = on;
    };
    let time = 0;
    const step = async (draw: (t: number) => void): Promise<void> => {
      moving.position.x += 0.05;
      draw(time += 16);
      await new Promise(requestAnimationFrame);
    };
    set(true);
    for (let f = 0; f < 4; f++) await step((t) => engine.frame(scene, a, t));
    set(false);
    const views = await engine.prepareViews(scene, [
      { camera: a, rect: { x: 0, y: 0, width: HALF, height: H } },
      { camera: b, rect: { x: HALF, y: 0, width: HALF, height: H } },
    ]);
    for (let f = 0; f < 2; f++) await step((t) => engine.frameViews(scene, views, t));
    // Read in the task of the last draw.
    engine.frameViews(scene, views, time += 16);
    const pixels = readCanvas(canvas);
    const gpu = engine.stats.gpuErrors;
    views.release(); scene.destroy();
    return { pixels, gpu };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  // one view: a list of one view of the whole canvas draws what Engine.frame draws.
  {
    const { engine, canvas } = await engineAt(W, H);
    engine.post.dither = 1;
    // prepareViews issues all post pipelines for this tier. Preload the same set (bloom and exposure
    // on medium) with the reference scene, so its count includes them before the first frame.
    if (engine.backend === 'webgpu') engine.post.bloom = 1;
    const scene = await engine.createScene(content(true, true), { mergeStatics: false });
    if (engine.backend === 'webgpu') engine.post.bloom = 0;
    const { a } = cameras(engine);
    engine.frame(scene, a, 0);
    engine.frame(scene, a, 16);
    const framed = readCanvas(canvas), pipelines = engine.stats.pipelines;
    // The backend the page asked for, so a WebGL 2 run cannot pass on WebGPU.
    check('backend', engine.backend === BACKEND, { backend: engine.backend, asked: BACKEND });
    const views = await engine.prepareViews(scene, [{ camera: a }]);
    engine.frameViews(scene, views, 32);
    const viewed = readCanvas(canvas);
    const d = diffImages(viewed, framed, W);
    // A view keeps its depth resolve at hand: an outline or a screen pass made later may read the view's depth.
    const expected = pipelines + (engine.backend === 'webgpu' ? 1 : 0);
    check('one view', d.pixels === 0 && engine.stats.pipelines === expected && errors(engine).late === 0 && errors(engine).gpu === 0, { ...d, pipelines: engine.stats.pipelines, expected, ...errors(engine) });
    views.release(); scene.destroy(); engine.destroy(); canvas.remove();
  }
  // A cut on returning from a portal restarts TAA even for the same camera object.
  {
    const { engine, canvas } = await engineAt(W, H);
    if (engine.caps.taa) {
      engine.post.taa = true;
      const scene = await engine.createScene(content(false, true), { mergeStatics: false });
      const { a, b, map } = cameras(engine);
      const views = await engine.prepareViews(scene, [{ camera: map, destination: 0 }, { camera: b }]);
      // Let the renderer acquire readable depth, then take a fresh single-camera frame as the control.
      engine.frame(scene, a, 0);
      engine.frame(scene, a, 16);
      engine.cut();
      engine.frame(scene, a, 32);
      const fresh = readCanvas(canvas);
      engine.frame(scene, a, 48);
      const before = engine.stats.taa.historyFrames;
      engine.frameViews(scene, views, 64);
      const during = engine.stats.taa.historyFrames;
      engine.cut();
      engine.frame(scene, a, 80);
      const after = engine.stats.taa.historyFrames;
      const d = diffImages(readCanvas(canvas), fresh, W);
      check('single-camera TAA after views', before === 1 && during === before && after === 0 && d.pixels === 0
        && errors(engine).late === 0 && errors(engine).gpu === 0, { before, during, after, ...d, ...errors(engine) });
      views.release();
      scene.destroy();
    }
    engine.destroy();
    canvas.remove();
  }
  // display fog: a temporal canvas view draws into targets in the scene's display colour format, and its resolve copies
  // their depth (a texture that must be made with COPY_SRC on WebGPU).
  {
    const { engine, canvas } = await engineAt(W, H);
    if (engine.caps.taa) {
      const scene = await engine.createScene(content(false, false), { mergeStatics: false, fog: { space: 'srgb', density: 0.05, color: [0.6, 0.65, 0.7] } });
      const { a } = cameras(engine);
      const views = await engine.prepareViews(scene, [{ camera: a, temporalScale: 1 }]);
      for (let f = 0; f < 4; f++) engine.frameViews(scene, views, f * 16);
      const p = readCanvas(canvas);
      let differ = 0;
      for (let i = 0; i < p.length; i += 4) {
        if (Math.max(Math.abs(p[i] - p[0]), Math.abs(p[i + 1] - p[1]), Math.abs(p[i + 2] - p[2])) > 8) differ++;
      }
      const history = views.temporal(0)?.historyFrames ?? -1;
      // A validation error reaches the engine asynchronously, and the statistics take the count at the next frame: wait
      // for the device and draw again, twice, before reading it. The pixels are read above, while the canvas holds them.
      for (let f = 4; f < 6; f++) {
        await new Promise((r) => setTimeout(r, 100));
        engine.frameViews(scene, views, f * 16);
      }
      check('display fog temporal view', history > 0 && differ > 0.05 * W * H && errors(engine).late === 0 && errors(engine).gpu === 0,
        { history, differ, ...errors(engine) });
      views.release();
      scene.destroy();
    }
    engine.destroy();
    canvas.remove();
  }
  // side by side: two players, the markers left out by their masks, against single-camera engines of the half's size.
  {
    const refA = await reference(content(false, false), HALF, H, (c) => c.a);
    const refB = await reference(content(false, false), HALF, H, (c) => c.b);
    const { engine, canvas } = await engineAt(W, H);
    const scene = await engine.createScene(content(true, false), { mergeStatics: false });
    const { a, b } = cameras(engine);
    const views = await engine.prepareViews(scene, [
      { camera: a, rect: { x: 0, y: 0, width: HALF, height: H }, mask: WORLD },
      { camera: b, rect: { x: HALF, y: 0, width: HALF, height: H }, mask: WORLD },
    ]);
    engine.frameViews(scene, views, 0);
    engine.frameViews(scene, views, 16);
    const p = readCanvas(canvas);
    const da = diffImages(sub(p, W, 0, 0, HALF, H), refA, HALF), db = diffImages(sub(p, W, HALF, 0, HALF, H), refB, HALF);
    check('side by side A', da.pixels === 0 && errors(engine).late === 0, { ...da, ...errors(engine) });
    check('side by side B', db.pixels === 0 && errors(engine).gpu === 0, { ...db, ...errors(engine) });
    // cut: one view's history starts again, the other's goes on.
    views.cut(0);
    engine.frameViews(scene, views, 32);
    check('cut', views.framesSince(0) === 1 && views.framesSince(1) === 3, { a: views.framesSince(0), b: views.framesSince(1) });
    views.release(); scene.destroy(); engine.destroy(); canvas.remove();
  }
  // side by side upscaled: the same at tier low, which renders below full scale and upscales in the output pass (with
  // sharpening), so each view's output reads its scene through uv over its own rectangle.
  {
    const refA = await reference(content(false, false), HALF, H, (c) => c.a, 'low');
    const refB = await reference(content(false, false), HALF, H, (c) => c.b, 'low');
    const { engine, canvas } = await engineAt(W, H, 'low');
    const scene = await engine.createScene(content(true, false), { mergeStatics: false });
    const { a, b } = cameras(engine);
    const views = await engine.prepareViews(scene, [
      { camera: a, rect: { x: 0, y: 0, width: HALF, height: H }, mask: WORLD },
      { camera: b, rect: { x: HALF, y: 0, width: HALF, height: H }, mask: WORLD },
    ]);
    engine.frameViews(scene, views, 0);
    engine.frameViews(scene, views, 16);
    const p = readCanvas(canvas);
    const da = diffImages(sub(p, W, 0, 0, HALF, H), refA, HALF), db = diffImages(sub(p, W, HALF, 0, HALF, H), refB, HALF);
    check('side by side upscaled', da.pixels === 0 && db.pixels === 0 && errors(engine).late === 0 && errors(engine).gpu === 0, { a: da.pixels, b: db.pixels, maxA: da.maxDiff, maxB: db.maxDiff, ...errors(engine) });
    views.release(); scene.destroy(); engine.destroy(); canvas.remove();
  }
  // effects off: a view's output pass declares the textures of effects it does not use.
  for (const tier of ['medium', 'high'] as const) {
    const control = await viewsAfter(tier, null);
    for (const effect of ['bloom', 'autoExposure', 'depthOfField'] as const) {
      const after = await viewsAfter(tier, effect);
      const d = diffImages(after.pixels, control.pixels, W);
      check(`effects off ${tier} ${effect}`, d.pixels === 0 && after.gpu === 0 && control.gpu === 0, { ...d, gpu: after.gpu, control: control.gpu });
    }
  }
  // map: an orthographic map into a view target; a player sees it on a monitor, and not the markers.
  {
    const { engine, canvas } = await engineAt(W, H);
    const scene = await engine.createScene(content(true, true), { mergeStatics: false });
    const { a, map } = cameras(engine);
    const at = [0.6, 1.4, 3.2];
    const monitor = scene.add('monitor', { position: at as [number, number, number], visibility: MONITOR });
    const moving = scene.add('marker', { position: [-2, 0.1, 0], materials: [2], visibility: MARKERS, castShadows: false });
    const views = await engine.prepareViews(scene, [
      { camera: map, destination: 0, mask: WORLD | MARKERS },
      { camera: a, mask: WORLD | MONITOR },
    ]);
    const sides: number[] = [];
    let offMonitor = 0, red = { count: 0, x: -1, y: -1 }, green = { count: 0, x: -1, y: -1 };
    for (let f = 0; f < 4; f++) {
      // The moving marker alternates sides: the monitor must show this frame's side, not the last frame's.
      const x = f % 2 === 0 ? -2.5 : 2.5;
      moving.position.set(x, 0.1, 0);
      engine.frameViews(scene, views, f * 16);
      const p = readCanvas(canvas);
      const m = monitorBox(a, at, W, H);
      const blue = markerPixels(p, W, Math.max(0, m.x0), Math.max(0, m.y0), Math.min(W, m.x1) - Math.max(0, m.x0), Math.min(H, m.y1) - Math.max(0, m.y0), 2);
      sides.push(blue.count === 0 ? 0 : blue.x < (m.x0 + m.x1) / 2 ? -1 : 1);
      // Off the monitor no marker colour at all.
      for (const ch of [0, 1, 2] as const) {
        const all = markerPixels(p, W, 0, 0, W, H, ch), inside = markerPixels(p, W, Math.max(0, m.x0), Math.max(0, m.y0), Math.min(W, m.x1) - Math.max(0, m.x0), Math.min(H, m.y1) - Math.max(0, m.y0), ch);
        offMonitor += all.count - inside.count;
      }
      if (f === 3) {
        red = markerPixels(p, W, Math.max(0, m.x0), Math.max(0, m.y0), m.x1 - m.x0, m.y1 - m.y0, 0);
        green = markerPixels(p, W, Math.max(0, m.x0), Math.max(0, m.y0), m.x1 - m.x0, m.y1 - m.y0, 1);
      }
    }
    void monitor;
    check('map markers only on the map', offMonitor === 0, { offMonitor });
    check('map orientation and colour', red.count > 4 && green.count > 4 && red.x < green.x && red.y < green.y, { red: `${red.count} at ${red.x.toFixed(1)},${red.y.toFixed(1)}`, green: `${green.count} at ${green.x.toFixed(1)},${green.y.toFixed(1)}` });
    check('map same frame', sides.join() === '-1,1,-1,1' && errors(engine).late === 0 && errors(engine).gpu === 0, { sides: sides.join(), ...errors(engine) });
    views.release(); scene.destroy(); engine.destroy(); canvas.remove();
  }
  // pick: after a DPR change, a pointer over the right view picks through its rectangle and its mask.
  {
    const { engine, canvas } = await engineAt(W / 2, H / 2);
    engine.resize(W / 2, H / 2, 1);
    engine.resize(W / 2, H / 2, 2);
    const scene = await engine.createScene(content(false, false, true), { mergeStatics: false });
    const { a, b } = cameras(engine);
    // A box at B's target, and one in front of it that B's mask leaves out.
    const target = scene.add('box', { position: [0, 0.5, 0] });
    scene.add('box', { position: [2, 1.25, 1.5], visibility: 8 });
    const views = await engine.prepareViews(scene, [
      { camera: a, rect: { x: 0, y: 0, width: canvas.width / 2, height: canvas.height }, mask: WORLD },
      { camera: b, rect: { x: canvas.width / 2, y: 0, width: canvas.width / 2, height: canvas.height }, mask: WORLD },
    ]);
    engine.frameViews(scene, views, 0);
    // The right view's centre in CSS pixels of the page.
    const css = [W / 2 * 0.75, H / 2 * 0.5], out = [0, 0];
    toOutputPixels(out, css[0], css[1], W / 2, H / 2, canvas.width, canvas.height);
    const plan = { rects: views.rects, samples: [], resolves: [] };
    const v = viewAt(views.views.map((x) => ({ destination: -1, ...x })), plan, out[0], out[1]);
    const r = views.rects[v], ray = new Float32Array(6), hit = createMeshHit();
    rayFromCss(ray, out[0] - r.x, out[1] - r.y, r.width, r.height, b.invViewProj);
    const hitMasked = scene.pick(ray, hit, WORLD) ? hit.object : null;
    const hitAll = scene.pick(ray, hit) ? hit.object : null;
    // The tier caps the ratio (1.5 at medium): the drawing buffer grew past its CSS size.
    check('pick', canvas.width > W / 2 && v === 1 && hitMasked === target && hitAll !== target, { width: canvas.width, view: v, hitMasked: hitMasked?.slot ?? -1, target: target.slot, hitAll: hitAll?.slot ?? -1 });
    views.release(); scene.destroy(); engine.destroy(); canvas.remove();
  }
  // resources: the views' targets follow a resize, and the list's release brings the bytes back.
  {
    const { engine, canvas } = await engineAt(W, H);
    const scene = await engine.createScene(content(true, true), { mergeStatics: false });
    const { a, map } = cameras(engine);
    engine.frame(scene, a, 0);
    const specs = [{ camera: map, destination: 0, mask: WORLD | MARKERS }, { camera: a, mask: WORLD | MONITOR }];
    // The engine's own targets at the new size first, so what follows counts the views alone.
    engine.resize(W / 2, H / 2, 1);
    engine.frame(scene, a, 8);
    const base = { targets: engine.stats.targetBytes, buffers: engine.stats.bufferBytes };
    engine.resize(W, H, 1);
    const views = await engine.prepareViews(scene, specs);
    engine.frameViews(scene, views, 16);
    const large = engine.stats.targetBytes;
    engine.resize(W / 2, H / 2, 1);
    engine.frameViews(scene, views, 32);
    // A list prepared at the new size holds what the resized one holds: the resize released what it replaced.
    const resized = engine.stats.targetBytes;
    const fresh = await engine.prepareViews(scene, specs);
    engine.frameViews(scene, fresh, 48);
    const both = engine.stats.targetBytes;
    fresh.release();
    const one = engine.stats.targetBytes;
    views.release();
    const after = { targets: engine.stats.targetBytes, buffers: engine.stats.bufferBytes };
    check('resources', large > resized && both - resized === resized - base.targets && one === resized && after.targets === base.targets && after.buffers === base.buffers && errors(engine).gpu === 0,
      { base: base.targets, large, resized, both, one, after: after.targets, buffersBefore: base.buffers, buffersAfter: after.buffers });
    scene.destroy(); engine.destroy(); canvas.remove();
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
