// The experiment in a browser (docs/development/experiments/rooms-portals-terrain.md): the tracks drawn by the engine
// with its frustum culling, the tree, the occlusion culling, and the rooms or the horizon put in front of them.
//   ?mode=check  every frame's picture against the flat cull's, and what each variant drew
//   ?mode=timed  CPU and GPU milliseconds of each variant (loops=2)
// backend=webgpu|webgl2, tracks=interior:6,mountains:16 (track:chunk size), variants=flat,tree,occlusion,rooms,both

import { openPlayer, settle, type Player, type PlayOptions } from './player.ts';
import { parseManifest, type TrackManifest } from './manifest.ts';
import { buildTrackScene, doorOpen, terrainHeight } from './scenes.ts';
import { mesh } from '../adapters/zorza.ts';
import type { MeshDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { MESH_FLOATS, MI_POS_OFFSET, MI_POS_SCALE } from '../../src/render/meshes.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import { CULL_HIERARCHY } from '../../src/render/static-merge.ts';
import { cullChunks } from '../../src/render/static-world.ts';
import { chunksOf, interiorBuilding, placementBoxes, terrainOccluders } from '../../examples/rooms-experiment/fixtures.ts';
import { Horizon } from '../../examples/rooms-experiment/horizon.ts';
import { CellGraph } from '../../examples/rooms-experiment/portals.ts';
import { timer } from '../../examples/lifecycle/gpu-timer.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' as const : 'webgpu' as const;
const mode = params.get('mode') ?? 'check';
const state = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: state });
const checks: { name: string; pass: boolean; detail: unknown }[] = [];
const check = (name: string, pass: boolean, detail: unknown): void => { checks.push({ name, pass, detail }); };

type Variant = 'flat' | 'tree' | 'occlusion' | 'rooms' | 'both';
const CULLED: ReadonlySet<Variant> = new Set(['rooms', 'both']);

interface Run {
  readonly player: Player;
  /** Draws frame f with the method in place, and returns the CPU milliseconds of the frame, the method included. */
  draw(f: number): number;
  close(): void;
}

/** Items the method removes from a list, for the frame and camera set by `aim`. */
interface Filter {
  aim(f: number): void;
  filter(boxes: Float32Array, list: Int32Array, n: number): number;
}

function filterFor(manifest: TrackManifest, boxes: Float32Array, count: number): Filter {
  const camera = createCamera(manifest.fovY, manifest.near);
  const aim = (f: number): void => {
    const p = manifest.frames[f];
    lookAt(camera, p.eye[0], p.eye[1], p.eye[2], p.target[0], p.target[1], p.target[2]);
    updateCamera(camera, manifest.width / manifest.height);
  };
  if (manifest.scene === 'mountains') {
    const horizon = new Horizon(terrainOccluders(terrainHeight));
    return { aim, filter: (b, list, n) => horizon.filter(b, list, n, camera.position) };
  }
  const building = interiorBuilding(), graph = new CellGraph(building.cells, building.portals);
  graph.setItems(boxes, count);
  return {
    aim(f) {
      aim(f);
      building.portals[building.door].open = doorOpen(f) > 0;
      graph.view(camera.viewProj, camera.position);
    },
    filter(b, list, n) {
      let m = 0;
      for (let k = 0; k < n; k++) if (graph.visible(b, list[k])) list[m++] = list[k];
      return m;
    },
  };
}

/** World boxes of the dynamic set's statics, which is where the WebGL 2 renderer keeps them. */
function slotBoxes(scene: GlRenderScene): { boxes: Float32Array; statics: Int32Array } {
  const set = scene.dynamic, info = scene.arena.meshInfo, boxes = new Float32Array(set.count * 6), statics: number[] = [];
  for (let h = 1; h < set.count; h++) {
    if (set.staticSlot[h] !== 1) continue;
    statics.push(h);
    const t = set.transforms, o = h * 8, mi = set.mesh[h] * MESH_FLOATS, s = t[o + 3];
    const x = t[o + 4], y = t[o + 5], z = t[o + 6], w = t[o + 7];
    const m = [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
    for (let a = 0; a < 3; a++) { boxes[h * 6 + a] = Infinity; boxes[h * 6 + 3 + a] = -Infinity; }
    for (let k = 0; k < 8; k++) {
      const p = [0, 1, 2].map(a => (info[mi + MI_POS_OFFSET + a] + (k >> a & 1) * info[mi + MI_POS_SCALE + a]) * s);
      for (let a = 0; a < 3; a++) {
        const v = t[o + a] + m[a * 3] * p[0] + m[a * 3 + 1] * p[1] + m[a * 3 + 2] * p[2];
        boxes[h * 6 + a] = Math.min(boxes[h * 6 + a], v); boxes[h * 6 + 3 + a] = Math.max(boxes[h * 6 + 3 + a], v);
      }
    }
  }
  return { boxes, statics: Int32Array.from(statics) };
}

// seams=shared: the fixture's tiles share their border heights, but the engine quantises every mesh over its own bounds,
// so two tiles round one height differently and leave a crack under a millimetre wide. Giving every tile one height
// range closes it. The method still reads the tiles' own heights.
const shared = params.get('seams') === 'shared';

function shareHeights(content: SceneContent): void {
  const track = buildTrackScene('mountains');
  const meshes = content.meshes as MeshDesc[];
  for (let i = 0; i < track.meshes.length; i++) {
    const m = track.meshes[i];
    if (!m.name.startsWith('tile')) continue;
    // Two vertices at the lowest and highest height any tile may have, held by a triangle without area: merging drops
    // vertices no triangle uses.
    const grow = (a: Float32Array, width: number): Float32Array => {
      const out = new Float32Array(a.length + 2 * width);
      out.set(a);
      out.set(a.subarray(0, width), a.length); out.set(a.subarray(0, width), a.length + width);
      return out;
    };
    const positions = grow(m.positions, 3);
    positions[m.positions.length + 1] = 0; positions[m.positions.length + 4] = 128;
    const n = m.positions.length / 3, indices = new Uint32Array(m.indices.length + 3);
    indices.set(m.indices);
    indices.set([n, n, n + 1], m.indices.length);
    const desc = mesh({ ...m, indices, positions, normals: grow(m.normals, 3), tangents: grow(m.tangents, 4), uvs: grow(m.uvs, 2), min: m.min, max: m.max }, 0);
    meshes[i] = { ...desc, submeshes: meshes[i].submeshes.map(sm => ({ ...sm, indexCount: indices.length })) };
  }
}

/** The bottom and top a chunk had before shareHeights. */
function restoreHeights(boxes: Float32Array, count: number): void {
  const own = chunksOf(placementBoxes(buildTrackScene('mountains')), 16);
  const at = (b: Float32Array, c: number): string => [0, 2, 3, 5].map(k => b[c * 6 + k].toFixed(1)).join();
  const found = new Map(Array.from({ length: own.count }, (_, c) => [at(own.boxes, c), c]));
  for (let c = 0; c < count; c++) {
    const o = found.get(at(boxes, c));
    if (o === undefined) continue;
    boxes[c * 6 + 1] = own.boxes[o * 6 + 1]; boxes[c * 6 + 4] = own.boxes[o * 6 + 4];
  }
}

async function open(manifest: TrackManifest, variant: Variant, chunkSize: number, timestamps: boolean): Promise<Run> {
  CULL_HIERARCHY.force = variant === 'tree';
  const options: PlayOptions = { backend, size: 1, chunkSize, timestamps, occlusion: variant === 'occlusion' || variant === 'both' };
  const player = await openPlayer(manifest, shared ? { ...options, onContent: shareHeights } : options);
  if (params.get('taa') === '0') player.engine.post.taa = false;
  let spent = 0;
  let before: ((f: number) => void) | null = null, after: (() => void) | null = null;
  if (CULLED.has(variant) && backend === 'webgpu') {
    const world = (player.scene.internal as RenderScene).world, filter = filterFor(manifest, world.chunkAabb, world.chunkCount);
    if (world.tree !== null) throw new Error('the method goes in front of the flat cull');
    const flat = { ...world, tree: null };
    // The engine culls static chunks through world.tree when there is one: the flat list, then the method.
    world.tree = {
      cull(_boxes: Float32Array, planes: Float32Array, out: Int32Array, order: Int32Array | null) {
        const n = cullChunks(flat, planes, out, order);
        return filter.filter(world.chunkAabb, out, n);
      },
    } as unknown as RenderScene['world']['tree'];
    before = f => filter.aim(f);
    if (shared) restoreHeights(world.chunkAabb, world.chunkCount);
  } else if (CULLED.has(variant)) {
    const scene = player.scene.internal as unknown as GlRenderScene, set = scene.dynamic;
    const { boxes, statics } = slotBoxes(scene);
    const filter = filterFor(manifest, boxes, set.count), list = new Int32Array(statics.length), shown = new Uint8Array(set.count);
    before = (f) => {
      const t = performance.now();
      filter.aim(f);
      list.set(statics);
      const n = filter.filter(boxes, list, list.length);
      shown.fill(0);
      for (let k = 0; k < n; k++) shown[list[k]] = 1;
      for (let k = 0; k < statics.length; k++) set.visible[statics[k]] = shown[statics[k]];
      spent = performance.now() - t;
    };
    after = () => { for (let k = 0; k < statics.length; k++) set.visible[statics[k]] = 1; };
  }
  await settle({
    ...player,
    draw: (f: number) => { before?.(f); player.draw(f); after?.(); },
  });
  return {
    player,
    draw(f) {
      before?.(f);
      player.draw(f);
      after?.();
      return player.drawMs + spent;
    },
    close: () => player.close(),
  };
}

const pixels = new OffscreenCanvas(960, 540).getContext('2d', { willReadFrequently: true })!;
function read(canvas: HTMLCanvasElement): Uint32Array {
  pixels.clearRect(0, 0, 960, 540);
  pixels.drawImage(canvas, 0, 0);
  return new Uint32Array(pixels.getImageData(0, 0, 960, 540).data.buffer);
}

const frame = (): Promise<number> => new Promise(requestAnimationFrame);
const median = (v: number[]): number => Math.round([...v].sort((a, b) => a - b)[v.length >> 1] * 1000) / 1000;

/**
 * `variant` beside `against`, frame by frame. `large` counts the pixels with a channel more than 8 apart: a hole shows
 * the sky or another surface, while a tie between two surfaces at one depth mostly differs by less.
 */
async function compare(manifest: TrackManifest, variant: Variant, against: Variant, chunk: number) {
  const flat = await open(manifest, against, chunk, false), other = await open(manifest, variant, chunk, false);
  try {
    const where: number[][] = [];
    let differ = 0, large = 0, delta = 0, worst = 0, draws = 0, triangles = 0, flatDraws = 0, flatTriangles = 0, lit = 0;
    const length = manifest.frames.length;
    for (let f = 0; f < length; f++) {
      await frame();
      state.frame++;
      flat.draw(f);
      const want = read(flat.player.canvas);
      other.draw(f);
      const got = read(other.player.canvas);
      let n = 0;
      for (let i = 0; i < want.length; i++) {
        if (want[i] !== want[0]) lit++;
        if (want[i] === got[i]) continue;
        n++;
        let d = 0;
        for (let shift = 0; shift < 24; shift += 8) d = Math.max(d, Math.abs((want[i] >>> shift & 255) - (got[i] >>> shift & 255)));
        delta = Math.max(delta, d);
        if (d > 8) large++;
        if (d > 8 && where.length < 30) where.push([f, i % 960, Math.floor(i / 960), want[i] & 0xffffff, got[i] & 0xffffff]);
      }
      differ += n; worst = Math.max(worst, n);
      draws += other.player.engine.stats.drawCalls / length; triangles += other.player.engine.stats.triangles / length;
      flatDraws += flat.player.engine.stats.drawCalls / length; flatTriangles += flat.player.engine.stats.triangles / length;
    }
    return { against, where, differ, large, delta, worst, lit, draws: Math.round(draws), flatDraws: Math.round(flatDraws), triangles: Math.round(triangles), flatTriangles: Math.round(flatTriangles) };
  } finally { flat.close(); other.close(); }
}

async function timed(manifest: TrackManifest, variant: Variant, chunk: number) {
  const run = await open(manifest, variant, chunk, true);
  try {
    const gpu = timer(run.player.canvas, run.player.engine), length = manifest.frames.length, loops = Number(params.get('loops') ?? 2);
    const cpu: number[] = [];
    let serial = 0, first = Infinity;
    // Pass 0 warms up and is not recorded.
    for (let loop = 0; loop <= loops; loop++) for (let f = 0; f < length; f++, serial++) {
      await frame();
      state.frame++;
      if (f === 0) run.player.engine.cut();
      if (loop === 1 && f === 0) first = run.player.engine.stats.frame;
      gpu.begin(serial);
      const ms = run.draw(f);
      gpu.end();
      if (loop > 0) cpu.push(ms);
    }
    for (let i = 0; i < 8; i++) { await frame(); gpu.begin(serial++); run.draw(length - 1); gpu.end(); }
    gpu.close();
    const from = backend === 'webgl2' ? length : first;
    const samples = gpu.result.samples.filter(x => x.frame >= from && x.frame < from + loops * length).map(x => x.ms);
    return { cpuMs: median(cpu), gpuMs: samples.length > 0 ? median(samples) : null, samples: samples.length };
  } finally { run.close(); }
}

async function main(): Promise<void> {
  const tracks = (params.get('tracks') ?? 'interior:6,mountains:16').split(',').map(t => t.split(':'));
  const all = backend === 'webgpu' ? 'flat,tree,occlusion,rooms,both' : 'flat,tree,rooms';
  const variants = (params.get('variants') ?? all).split(',') as Variant[];
  const report: Record<string, unknown> = { backend, mode };
  for (const [track, size] of tracks) {
    const manifest = parseManifest(await (await fetch(`./manifests/${track}.json`)).text());
    const chunk = Number(size);
    for (const variant of variants) {
      const key = `${track}:${chunk}:${variant}`;
      if (mode === 'timed') report[key] = await timed(manifest, variant, chunk);
      else if (variant !== 'flat') {
        // Only the chunk tree and the method are held to the flat cull's picture. Occlusion culling draws in an order of
        // its own, which its contract lets decide ties (bench/tracks/compare-occlusion.ts compares its depth), so what
        // differs with it on is reported: against the flat cull, or with against=occlusion for the method behind it.
        const against = variant === 'both' && params.get('against') === 'occlusion' ? 'occlusion' : 'flat';
        const r = await compare(manifest, variant, against, chunk);
        report[key] = r;
        if (variant === 'tree' || variant === 'rooms') check(`${key} draws the picture of ${against}`, r.differ === 0 && r.lit > 0, r);
      }
      document.getElementById('status')!.textContent = JSON.stringify(report, null, 1);
    }
  }
  state.stats = { ...report, checks, passed: checks.every(c => c.pass) };
  if (!checks.every(c => c.pass)) throw new Error(`failed: ${checks.filter(c => !c.pass).map(c => `${c.name} ${JSON.stringify(c.detail)}`).join(', ')}`);
}

main().catch((error: unknown) => {
  state.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  console.error(state.error);
}).finally(() => {
  state.ready = true;
  // tools/shot.ts takes its frames after the page is ready and wants the counter to go on for them.
  let left = 600;
  const tick = (): void => { state.frame++; if (--left > 0) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
