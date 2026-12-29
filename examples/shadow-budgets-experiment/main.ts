// The shadow-budgets experiment (docs/development/experiments/shadow-budgets.md): coarser shadow casters
// (ClusterMeshOptions.shadowError) and an app that moves its lights less often, each against full refresh.
// run.sh beside this file runs every measurement. The engine-side refresh schedule it was compared with is not in the
// source; the record names the revision that holds it.
//   ?scene=city|drive|interior|offcamera|rocks  &task=time|image  &backend=webgpu|webgl2  &frames=240  &rounds=5
// time: per frame the wall time until the GPU is done, the engine's shadow pass time, shadow draws and triangles.
// image: every frame of each variant against the same frame with full refresh, over the whole picture and in windows
// around the places where casters meet the ground; the worst frame is left on the page.
import { createEngine, type Camera, type Engine, type Scene } from '../../src/index.ts';
import { DRAW_FIELDS as FIELDS, D_GEOMETRY as GEOMETRY, D_INSTANCE_COUNT as INSTANCES } from '../../src/render/draw-list.ts';
import { finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { build, type Built, type SceneName } from './scenes.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const name = (params.get('scene') ?? 'city') as SceneName;
const task = params.get('task') === 'image' ? 'image' : 'time';
const FRAMES = Number(params.get('frames') ?? 240), ROUNDS = Number(params.get('rounds') ?? 3), WARM = 20;
const W = task === 'image' ? 960 : 1920, H = task === 'image' ? 540 : 1080;

/** A variant: a coarser rock caster, or the control an app could do itself (move the lights every 4th frame). */
interface Variant { readonly id: string; readonly throttle: number; readonly error?: number }
const REFRESH: readonly Variant[] = [{ id: 'full', throttle: 1 }, { id: 'full-again', throttle: 1 }, { id: 'app-every-4th', throttle: 4 }];

interface World { readonly engine: Engine; readonly canvas: HTMLCanvasElement; readonly scene: Scene; readonly camera: Camera; readonly built: Built; step: ReturnType<Built['start']> }

async function open(variant: Variant): Promise<World> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, timestamps: true });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, renderScale: 1, dynamicResolution: false });
  const built = build(name, variant.error);
  const scene = await engine.createScene(built.content);
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.1, far: 400 });
  return { engine, canvas, scene, camera, built, step: built.start(scene) };
}

/** Back to the state before the first frame, so every run fits its views afresh. */
function reset(world: World): void {
  const sh = world.scene.internal.shadows;
  sh.staticValid.fill(0); sh.liveValid.fill(0); sh.pose.fill(0);
}

function frameOf(world: World, variant: Variant, i: number): void {
  world.step(i, world.camera, variant.throttle);
  world.engine.frame(world.scene, world.camera, i * (1000 / 60));
}

/** Waits until the GPU has finished what was submitted. */
function finished(world: World): Promise<unknown> | void {
  const sh = world.scene.internal.shadows as unknown as { device?: GPUDevice; gl?: WebGL2RenderingContext };
  if (sh.device !== undefined) return sh.device.queue.onSubmittedWorkDone();
  sh.gl!.readPixels(0, 0, 1, 1, sh.gl!.RGBA, sh.gl!.UNSIGNED_BYTE, new Uint8Array(4));
}

/** Triangles the shadow passes of the last frame drew: cached static chunks re-rendered, and the casters of redrawn views. */
function shadowTriangles(world: World): number {
  const sh = world.scene.internal.shadows as unknown as {
    frame: unknown; device?: GPUDevice; updateCount: number; updateList: Int32Array; staticCount: number; staticList: Int32Array;
    pageUpdates: Int32Array; page: Int32Array; viewCount: number; liveValid: Uint8Array; cacheEnabled: boolean;
    lists: { data: Uint32Array; count: number }[]; chunkList?: Int32Array; chunkCount?: Int32Array;
    world?: { chunkCount: number; casterLists: { data: Uint32Array; count: number }[] }; arena: { geometry: { indexCount: ArrayLike<number> } };
  };
  const counts = sh.arena.geometry.indexCount;
  const sum = (list: { data: Uint32Array; count: number }): number => {
    let n = 0;
    for (let k = 0; k < list.count; k++) n += (counts[list.data[k * FIELDS + GEOMETRY]] / 3) * list.data[k * FIELDS + INSTANCES];
    return n;
  };
  let n = 0;
  if (sh.world) for (let i = 0; i < sh.staticCount; i++) {
    const v = sh.staticList[i];
    for (let c = 0; c < sh.chunkCount![v]; c++) n += sum(sh.world.casterLists[sh.chunkList![v * sh.world.chunkCount + c]]);
  }
  for (let v = 0; v < sh.viewCount; v++) {
    const redrawn = sh.device !== undefined ? sh.pageUpdates[sh.page[v]] > 0 && sh.liveValid[v] !== 0 : sh.updateList.subarray(0, sh.updateCount).includes(v);
    if (redrawn) n += sum(sh.lists[v]);
  }
  return n;
}

const quantile = (values: number[], q: number): number => {
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 1000) / 1000;
};
const summary = (v: number[]) => ({ median: quantile(v, 0.5), p95: quantile(v, 0.95), worst: quantile(v, 1) });

async function time(variants: readonly Variant[]): Promise<void> {
  const worlds = new Map<number | undefined, World>();
  for (const v of variants) if (!worlds.has(v.error)) worlds.set(v.error, await open(v));
  const all = new Map(variants.map(v => [v.id, { frame: [] as number[], shadowGpu: [] as number[], draws: [] as number[], triangles: [] as number[], views: [] as number[], statics: [] as number[], cpuShadow: [] as number[] }]));
  for (let round = 0; round < ROUNDS; round++) {
    // Alternate the order, so drift does not favour one variant.
    for (const variant of round % 2 ? [...variants].reverse() : variants) {
      const world = worlds.get(variant.error)!, out = all.get(variant.id)!;
      reset(world);
      let sample: number | null | undefined = -1;
      for (let i = 0; i < FRAMES; i++) {
        const t0 = performance.now();
        frameOf(world, variant, i);
        await finished(world);
        const ms = performance.now() - t0;
        const s = world.engine.stats;
        if (i >= WARM) {
          out.frame.push(ms); out.draws.push(s.shadowDraws); out.triangles.push(shadowTriangles(world));
          out.views.push(s.shadowViewsUpdated); out.statics.push(s.shadowStaticRenders); out.cpuShadow.push(s.cpuMs.shadow);
          if (s.gpuSampleFrame !== sample) { sample = s.gpuSampleFrame; out.shadowGpu.push(s.gpuMs.shadow); }
        }
      }
    }
  }
  const mean = (v: number[]) => Math.round(v.reduce((a, b) => a + b, 0) / v.length * 100) / 100;
  harness.stats.results = Object.fromEntries([...all].map(([id, o]) => [id, {
    frameMs: summary(o.frame), shadowGpuMs: o.shadowGpu.length ? summary(o.shadowGpu) : null, cpuShadowMs: summary(o.cpuShadow),
    draws: { mean: mean(o.draws), worst: quantile(o.draws, 1) }, triangles: { mean: mean(o.triangles), worst: quantile(o.triangles, 1) },
    views: { mean: mean(o.views), worst: quantile(o.views, 1) }, staticRenders: { mean: mean(o.statics), worst: quantile(o.statics, 1) },
  }]));
  harness.stats.rock = [...worlds.values()].map(w => w.built.triangles).filter(Boolean);
}

/** Screen windows of 25 × 25 pixels around the contact points in front of the camera. */
function contactMask(world: World, mask: Uint8Array): void {
  mask.fill(0);
  const m = world.camera.viewProj;
  for (const [x, y, z] of world.built.contacts) {
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (w <= 0.1 || w > 60) continue;
    const sx = Math.round(((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * W / 2);
    const sy = Math.round((1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * H / 2);
    for (let j = Math.max(0, sy - 12); j < Math.min(H, sy + 13); j++) for (let i = Math.max(0, sx - 12); i < Math.min(W, sx + 13); i++) mask[j * W + i] = 1;
  }
}

async function image(variants: readonly Variant[]): Promise<void> {
  const control = variants[0];
  const worlds = new Map<number | undefined, World>();
  for (const v of variants) if (!worlds.has(v.error)) worlds.set(v.error, await open(v));
  const reference: Uint8ClampedArray[] = [], masks: Uint8Array[] = [];
  const first = worlds.get(control.error)!;
  reset(first);
  for (let i = 0; i < FRAMES; i++) {
    frameOf(first, control, i);
    reference.push(readCanvas(first.canvas));
    const mask = new Uint8Array(W * H);
    contactMask(first, mask);
    masks.push(mask);
    await finished(first);
  }
  const results: Record<string, unknown> = {};
  let ugliest: { score: number; frame: number; id: string; pixels: Uint8ClampedArray } | null = null;
  for (const variant of variants.slice(1)) {
    const world = worlds.get(variant.error)!;
    reset(world);
    let maxDiff = 0, worstShare = 0, worstContact = 0, sumShare = 0, sumContact = 0, worstAt = 0;
    for (let i = 0; i < FRAMES; i++) {
      frameOf(world, variant, i);
      const px = readCanvas(world.canvas), ref = reference[i], mask = masks[i];
      let n = 0, c = 0, cn = 0;
      for (let p = 0; p < W * H; p++) {
        const o = p * 4;
        const d = Math.max(Math.abs(px[o] - ref[o]), Math.abs(px[o + 1] - ref[o + 1]), Math.abs(px[o + 2] - ref[o + 2]));
        if (d > maxDiff) maxDiff = d;
        // 8 of 255: a step a viewer can find in a flip between the two pictures.
        if (d > 8) n++;
        if (mask[p] !== 0) { cn++; if (d > 8) c++; }
      }
      const share = n / (W * H) * 100, contact = cn ? c / cn * 100 : 0;
      sumShare += share; sumContact += contact;
      if (share > worstShare) { worstShare = share; worstAt = i; }
      worstContact = Math.max(worstContact, contact);
      if (variant.id !== 'full-again' && (ugliest === null || share > ugliest.score)) ugliest = { score: share, frame: i, id: variant.id, pixels: px };
      await finished(world);
    }
    const r = (v: number) => Math.round(v * 1000) / 1000;
    results[variant.id] = { maxDiff, meanShare: r(sumShare / FRAMES), worstShare: r(worstShare), worstFrame: worstAt, meanContact: r(sumContact / FRAMES), worstContact: r(worstContact) };
  }
  harness.stats.results = results;
  harness.stats.rock = [...worlds.values()].map(w => w.built.triangles).filter(Boolean);
  if (ugliest !== null) show(reference[ugliest.frame], ugliest.pixels, `${ugliest.id}, frame ${ugliest.frame}`);
}

/** Full refresh, the variant and eight times their difference, around the largest cluster of differing pixels. */
function show(a: Uint8ClampedArray, b: Uint8ClampedArray, label: string): void {
  const CW = 320, CH = 240;
  let best = -1, bx = 0, by = 0;
  for (let y = 0; y <= H - CH; y += 20) for (let x = 0; x <= W - CW; x += 20) {
    let n = 0;
    for (let j = y; j < y + CH; j += 2) for (let i = x; i < x + CW; i += 2) if (Math.abs(a[(j * W + i) * 4] - b[(j * W + i) * 4]) > 8) n++;
    if (n > best) { best = n; bx = x; by = y; }
  }
  const sheet = document.createElement('canvas');
  sheet.width = W * 2; sheet.height = H + CH * 2;
  // A software canvas: the accelerated one came back blank beside the engines' devices.
  const ctx = sheet.getContext('2d', { willReadFrequently: true })!;
  const d = new Uint8ClampedArray(a.length);
  for (let i = 0; i < a.length; i += 4) {
    for (let k = 0; k < 3; k++) d[i + k] = Math.abs(a[i + k] - b[i + k]) * 8;
    d[i + 3] = 255;
  }
  ctx.putImageData(new ImageData(new Uint8ClampedArray(a), W, H), 0, 0);
  ctx.putImageData(new ImageData(d, W, H), W, 0);
  ctx.imageSmoothingEnabled = false;
  [a, b, d].forEach((px, k) => {
    const full = new OffscreenCanvas(W, H);
    full.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(new Uint8ClampedArray(px), W, H), 0, 0);
    ctx.drawImage(full, bx, by, CW, CH, k * CW * 2, H, CW * 2, CH * 2);
  });
  ctx.fillStyle = '#ff0';
  ctx.font = '20px monospace';
  ctx.fillText(`${label}: full | variant | difference x8`, 10, 24);
  // As data, not as a screenshot: run.sh writes the file.
  harness.stats.sheet = sheet.toDataURL();
}

/** The rocks compare what casts: the full mesh, and cuts at 0.5, 1 and 2 texels of the second cascade. */
async function variantsOf(): Promise<readonly Variant[]> {
  if (name !== 'rocks') return REFRESH;
  const probe = await open(REFRESH[0]);
  frameOf(probe, REFRESH[0], 0);
  const params = probe.scene.internal.shadows.paramData;
  harness.stats.texels = [0, 1, 2, 3].map(v => params[v * 4 + 1]);
  const texel = params[5] ?? 0;
  probe.engine.destroy();
  probe.canvas.remove();
  // Object-space error for a rock of the mean scale, 1.05.
  return [REFRESH[0], REFRESH[1], ...[0.5, 1, 2].map(k => ({ id: `cut-${k}-texel`, throttle: 1, error: k * texel / 1.05 }))];
}

try {
  const variants = await variantsOf();
  await (task === 'image' ? image(variants) : time(variants));
  finishChecks();
  // tools/shot.ts waits for frames after ready.
  const beat = (): void => { harness.frame++; requestAnimationFrame(beat); };
  requestAnimationFrame(beat);
} catch (error) {
  harness.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
}
