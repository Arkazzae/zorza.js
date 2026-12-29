// ViewList.setMask on a GPU: a temporal canvas view changes its mask and is compared with a list prepared with the new
// mask from the start. What the change showed or hid must not leave a ghost on the first frame, what stayed must keep
// its history (a fresh list's first frame has none), and both settle to the same picture. A view without the resolve
// must give the new list's picture exactly, and occlusion culling must leave no hole on the first frame.
// A last check draws with engine.frame and camera.mask: what the camera leaves out still shades the floor.
// WebGL 2 runs it with one sample: under MSAA its depth copy takes one sample (gl/taa.ts), so a thin surface newly
// shown where that sample misses it keeps the background's history for a frame.

import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type ViewList } from '../../src/engine.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 384, H = 216, WARM = 32, AFTER = 16;
const ZONE_A = 2, ZONE_B = 4;

const geometry = (name: string, g: ReturnType<typeof boxGeometry>, material: number) =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

/** A floor and a wall for every mask, a zone of boxes behind each bit, and thin rails of each zone. */
function content(): SceneContent {
  const statics: NonNullable<SceneContent['statics']>[number][] = [
    { mesh: 0, position: [0, -0.1, 0] },
    // The wall the hidden boxes of zone B stand behind, for the culling.
    { mesh: 1, position: [1.3, 0.7, 0.4] },
  ];
  for (let i = 0; i < 5; i++) {
    statics.push({ mesh: 2, position: [-2.4 + i * 0.45, 0.35, -0.4 - (i % 2) * 0.5], visibility: ZONE_A });
    statics.push({ mesh: 3, position: [0.5 + i * 0.45, 0.35, -0.4 - (i % 2) * 0.5], visibility: ZONE_B });
  }
  for (let i = 0; i < 9; i++) {
    statics.push({ mesh: 4, position: [-2.5 + i * 0.22, 0.8, 0.3], rotation: [0, 0, 0.13, 0.9915], visibility: ZONE_A });
    statics.push({ mesh: 4, position: [0.2 + i * 0.22, 1.7, -0.2], rotation: [0, 0, -0.13, 0.9915], visibility: ZONE_B });
  }
  return {
    meshes: [geometry('floor', boxGeometry(8, 0.2, 5), 0), geometry('wall', boxGeometry(1.6, 1.4, 0.1), 1),
      geometry('a', boxGeometry(0.32, 0.7, 0.32), 2), geometry('b', boxGeometry(0.32, 0.7, 0.32), 3), geometry('rail', boxGeometry(0.012, 1.4, 0.012), 4)],
    materials: [{ unlit: true, color: [0.08, 0.09, 0.12] }, { unlit: true, color: [0.25, 0.2, 0.5] }, { unlit: true, color: [0.85, 0.3, 0.1] },
      { unlit: true, color: [0.1, 0.65, 0.3] }, { unlit: true, color: [0.9, 0.9, 0.8] }],
    statics,
  };
}

interface Run { frame(): Uint8ClampedArray; list: ViewList; errors(): number; destroy(): void }

async function run(mask: number, temporal: boolean, culled: boolean): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium', msaa: BACKEND === 'webgl2' ? 1 : undefined, fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false });
  const scene = await engine.createScene(content(), { mergeStatics: false });
  if (culled) await createOcclusionCulling(scene);
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.3, 4.2, 0, 0.55, 0);
  const list = await engine.prepareViews(scene, [{ camera, mask, temporalScale: temporal ? 1 : undefined }]);
  let now = 0;
  return {
    list,
    frame() { engine.frameViews(scene, list, now += 1000 / 60); return readCanvas(canvas); },
    errors: () => engine.stats.gpuErrors + engine.stats.lateCompiles + reports.length,
    destroy() { engine.destroy(); canvas.remove(); },
  };
}

/** `count` frames with a real one between them (a culled view's targets are made again between frames); the last one. */
async function draw(r: Run, count: number): Promise<Uint8ClampedArray> {
  let out!: Uint8ClampedArray;
  for (let i = 0; i < count; i++) {
    await new Promise(requestAnimationFrame);
    out = r.frame();
  }
  return out;
}

const distance = (a: Uint8ClampedArray, b: Uint8ClampedArray, p: number): number =>
  Math.max(Math.abs(a[p * 4] - b[p * 4]), Math.abs(a[p * 4 + 1] - b[p * 4 + 1]), Math.abs(a[p * 4 + 2] - b[p * 4 + 2]));

function mean(a: Uint8ClampedArray, b: Uint8ClampedArray, where: Uint8Array, want: number): number {
  let sum = 0, n = 0;
  for (let p = 0; p < W * H; p++) if (where[p] === want) { sum += distance(a, b, p); n++; }
  return Math.round((sum / Math.max(1, n)) * 1000) / 1000;
}

/** The pixels the change of mask touches, two pixels wider. */
function changedPixels(a: Uint8ClampedArray, b: Uint8ClampedArray): Uint8Array {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (distance(a, b, y * W + x) <= 24) continue;
      for (let v = Math.max(0, y - 2); v <= Math.min(H - 1, y + 2); v++) out.fill(1, v * W + Math.max(0, x - 2), v * W + Math.min(W, x + 3));
    }
  }
  return out;
}

async function temporal(from: number, to: number, culled: boolean): Promise<Uint8ClampedArray> {
  const name = `${culled ? 'culled ' : ''}mask ${from} to ${to}`;
  const a = await run(from, true, culled), b = await run(to, true, culled), c = await run(from, true, culled);
  // The same list with its mask left alone: the first frame's history and jitter phase.
  const control = await draw(c, WARM + 1);
  c.destroy();
  const before = await draw(a, WARM);
  a.list.setMask(0, to);
  const first = await draw(a, 1), later = await draw(a, AFTER - 1);
  // A fresh list: its first frame has no history, and it settles to the reference at the same jitter phase.
  const fresh = await draw(b, 1), settled = await draw(b, WARM + AFTER - 1);
  const changed = changedPixels(before, settled);
  // A ghost is a pixel of the old picture that a frame without history would not have. Outside what changed the frame is
  // that of the list whose mask did not change, history included.
  let touched = 0, ghost = 0;
  for (let p = 0; p < W * H; p++) {
    if (!changed[p] || distance(before, settled, p) <= 24) continue;
    touched++;
    if (distance(first, before, p) < distance(first, settled, p) && distance(first, fresh, p) > 24) ghost++;
  }
  check(`${name}: the change is in view`, touched > 500, { pixels: touched });
  const shown = { kept: mean(first, settled, changed, 1), fresh: mean(fresh, settled, changed, 1), ghost, touched };
  check(`${name}: no ghost where the picture changed`, ghost <= touched * 0.01 && shown.kept <= shown.fresh * 1.02, shown);
  let other = 0, lost = 0;
  for (let p = 0; p < W * H; p++) {
    if (changed[p]) continue;
    if (distance(first, control, p) > 2) other++;
    if (distance(fresh, control, p) > 2) lost++;
  }
  // `withoutHistory`: how many of them a frame without history would draw otherwise.
  check(`${name}: history kept where it did not change`, lost > 50 && other <= lost * 0.02, { differ: other, withoutHistory: lost });
  let off = 0;
  for (let p = 0; p < W * H; p++) if (distance(later, settled, p) > 24) off++;
  check(`${name}: settles to the new list's picture`, off <= W * H * 0.001, { pixels: off, mean: mean(later, settled, changed, 1) });
  check(`${name}: clean`, a.errors() === 0 && b.errors() === 0, { errors: a.errors() + b.errors() });
  a.destroy(); b.destroy();
  return first;
}

async function plain(from: number, to: number): Promise<void> {
  const a = await run(from, false, false), b = await run(to, false, false);
  await draw(a, 3);
  a.list.setMask(0, to);
  const got = await draw(a, 1), want = await draw(b, 3);
  let pixels = 0;
  for (let p = 0; p < W * H; p++) if (distance(got, want, p) > 0) pixels++;
  check(`without the resolve, mask ${from} to ${to}: the new list's picture`, pixels === 0 && a.errors() === 0, { pixels });
  a.destroy(); b.destroy();
}

/** engine.frame with camera.mask: a box the camera leaves out is not drawn and still shades the floor. */
async function cameraMask(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium', fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false });
  const scene = await engine.createScene({
    meshes: [geometry('floor', boxGeometry(8, 0.2, 5), 0), geometry('crate', boxGeometry(0.8, 0.8, 0.8), 0)],
    materials: [{ color: [0.6, 0.6, 0.6] }],
    statics: [{ mesh: 0, position: [0, -0.1, 0] }],
    lights: [{ kind: 'directional', direction: [-0.6, -1, -0.2], intensity: 3, castShadows: true }],
  }, { keepMergedSources: true });
  const camera = engine.createCamera();
  lookAt(camera, 0, 3, 4, 0, 0, 0);
  let now = 0;
  const shot = async (): Promise<Uint8ClampedArray> => {
    let out!: Uint8ClampedArray;
    for (let i = 0; i < 4; i++) {
      await new Promise(requestAnimationFrame);
      engine.frame(scene, camera, now += 1000 / 60);
      out = readCanvas(canvas);
    }
    return out;
  };
  const without = await shot();
  const crate = scene.add('crate', { position: [0, 0.9, 0] });
  crate.visibility = 2;
  const drawn = await shot();
  camera.mask = 1;
  const hidden = await shot();
  let box = 0, shade = 0, lighter = 0;
  for (let p = 0; p < W * H; p++) {
    if (distance(drawn, hidden, p) > 24) box++;
    if (distance(hidden, without, p) <= 16) continue;
    if (hidden[p * 4 + 1] < without[p * 4 + 1]) shade++;
    else lighter++;
  }
  check('camera.mask: the box is not drawn', box > 500, { pixels: box });
  check('camera.mask: the box it leaves out still shades the floor', shade > 500 && lighter < 20, { shade, lighter });
  check('camera.mask: clean', engine.stats.gpuErrors + engine.stats.lateCompiles + reports.length === 0, { errors: reports.join('; ') });
  engine.destroy();
  canvas.remove();
}

async function main(): Promise<void> {
  await cameraMask();
  const changes = [[1 | ZONE_A, 1 | ZONE_B], [1, 1 | ZONE_A | ZONE_B], [1 | ZONE_A | ZONE_B, 1 | ZONE_A]] as const;
  for (const [from, to] of changes) {
    await plain(from, to);
    const first = await temporal(from, to, false);
    if (BACKEND === 'webgpu') {
      const culled = await temporal(from, to, true);
      let holes = 0;
      for (let p = 0; p < W * H; p++) if (distance(first, culled, p) > 8) holes++;
      check(`culled mask ${from} to ${to}: the first frame as without the culling`, holes === 0, { pixels: holes });
    }
  }
  finishChecks();
}

// shot.ts stops when __zorza.frame does; the checks draw their frames at their own pace.
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

main().catch((error: unknown) => {
  harness.error = String(error);
  console.error(error);
});
