// Decision C7 on WebGL 2: the fixed-error cuts of cuts.ts drawn as ordinary meshes through the engine's discrete
// LOD (src/scene/lod.ts), against hand-made levels of the same triangle counts (hand.ts) and against the full mesh.
// The engine runs its WebGL 2 backend; switch.ts turns each cut's error and τ into lod.ts's thresholds, and both
// sets of levels are drawn at the level index one LodState chooses, so every instance draws the same level in both.
// `promise` picks the conversion the run is gated with: 'wholeView' (default: no visible point of a drawn cut moves
// more than τ pixels) or 'viewCentre' (accepts() on the view axis: τ at the centre, up to K · τ at the corner). The
// other one is drawn alongside for the corner report and the cost.
//
//   node tools/build.ts --out .shots/clod-gpu-dist
//   node bench/cluster-lod/gpu/prepare.ts .shots/clod-gpu-dist --fixtures ridge,sphere,torus,tube
//   node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/webgl2.html --size 1920x1080 --frames 2 --timeout 900
//
// For each fixture (`fixtures`) and τ (`taus`, default 1,8) it places instances a few to a level (`perLevel`, 3) at
// distances spread over each level's band, from the promise's switch distances, and walks a camera back along a path
// (`cameras`, 8), 1920 × 1080, 4× MSAA (tier medium), on a transparent canvas whose alpha is the sample coverage:
//   image error   each path camera draws the full mesh, the cuts and the hand-made levels; both level sets are
//                 compared with the full mesh: mean difference, PSNR, pixels over 8/255, and coverage missing or
//                 extra outside the silhouette band, ceil(the largest projected error drawn) + 1 pixels wide;
//   close up      each level alone from eight sides at 6 radii, four above and four below, against the full
//                 mesh, for both sets;
//   frame time    at the first path camera, interleaved rounds (`rounds`, 9) per set: `batches` (3) batches of
//                 `frames` (10) frames between synchronisations (CPU time per frame), then `frames` frames each
//                 alone in an EXT_disjoint_timer_query_webgl2 query, which decides when the context has it; a
//                 second run of the hand-made set gives the noise of an A/A pair (`queued=1`: see timeSets);
//   switch error  lod.ts's level against accepts()'s over the path cameras and a sweep along the axis, with each
//                 sphere where it stands and also moved, at its distance, to the view's centre, edge, top and corner,
//                 for both promises (accepts() charges the whole sphere, so this measures the conversion against it,
//                 not what any visible point does);
//   cost          the same instances at the first path camera drawn with the other promise's levels, timed in the
//                 same interleaved rounds: triangles and frame time of each promise;
//   corner        a report, not a check: each cut from 1 alone just past its switch distance (where lod.ts first
//                 draws it), its sphere's centre on the ray to the top corner of the view, against the full mesh at
//                 the same place, both drawn double-sided. Pixels outside a band of ceil(τ) + 1 around the full
//                 mesh's silhouette (the image's edge counted as silhouette, since the object runs off it), and the
//                 band each level would need. It cannot tell τ from K · τ: the cuts' silhouettes move far less than
//                 their errors allow, so `nocorner` leaves it inside the band but for one level of one fixture, and
//                 Switch is what fails.
// Where a hand-made level stops above its cut's count (the old simplifier keeps open borders: ridge, tube), each τ
// runs a second time over levels 0 … K only, the levels before the first such one (variant 'equal', checks named
// "levels 0-K"), so the gate also has a row at equal triangle counts.
// Checks, each with a fault that fails it (`break=`); `keep=1` lists failures in the stats instead of failing:
//   tau0          lod.ts cannot express τ = 0 (its thresholds are finite heights), where no switch distance is
//                 finite and every instance draws level 0; that image must equal the full mesh's to the bit, close
//                 up and on the path, where a second mesh of the full mesh's bytes must too (level0: cut 0 loses
//                 its last cluster; interleave: the meshes spawned in turn per instance, which orders each mesh's
//                 draw differently, so where two instances meet the copy or cut 0 can show the other one);
//   watertight    each cut alone, close up: no pixel the full mesh covers with every sample is left partly open
//                 outside the band of the cut's projected error; levels whose band leaves fewer than TESTED pixels
//                 are listed as untested (crack: past a plane each cut takes the finer cut's clusters, deciding per
//                 cluster rather than per group);
//   switch        every lod.ts level on the path and on the sweep lies between the levels its promise allows at h
//                 and at 1.1 h, computed from the errors, for both promises (switch: thresholds that halve per level;
//                 nocorner: whole-view switch distances without K). This is the gate of the whole-view promise;
//   levels        at least two cuts and a hand-made level for each from 1 (onecut: the cut list ends after cut 0),
//                 and every level drawn somewhere on the path (switch);
//   glErrors      gl.getError() after the pixels and two settle draws 100 ms apart reports nothing (glerror: an
//                 invalid call during the first settle draw).
import type { Instance } from '../../../src/scene/instance.ts';
import { buildMesh, type MeshRanges } from '../../../src/asset/mesh-builder.ts';
import type { MeshDesc } from '../../../src/scene-contract/content-types.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../../src/engine.ts';
import { createLodPolicy, createLodState, projectedHeight, selectLevels, type LodPolicy } from '../../../src/scene/lod.ts';
import { createCamera, lookAt, type Camera as EngineCamera } from '../../../src/scene-contract/camera.ts';
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import { seeded } from './cameras.ts';
import { fixedErrorCuts, type FixedErrorCut } from './cuts.ts';
import { delay, fail, failure, finish, harness } from './harness.ts';
import { readLevels, type Levels } from './levels.ts';
import { basis, type Camera } from './scene.ts';
import {
  acceptsLevel, cornerFactor, cutSwitches, errorBlindSwitches, HYSTERESIS, levelWithinSwitch, pixelsAtDepthOne, projectedError,
  promisedError, switchesAt, wholeViewSwitchDistance, type CutSwitches, type SwitchPromise, type SwitchView,
} from './switch.ts';

const params = new URLSearchParams(location.search);
const number = (key: string, fallback: number) => { const v = Number(params.get(key)); return params.has(key) && Number.isFinite(v) ? v : fallback; };
const FAULTS = ['level0', 'interleave', 'crack', 'onecut', 'switch', 'nocorner', 'glerror'];
const FAULT = params.get('break');
const PROMISES: readonly SwitchPromise[] = ['wholeView', 'viewCentre'];
const PROMISE = (params.get('promise') ?? 'wholeView') as SwitchPromise;
const OTHER: SwitchPromise = PROMISE === 'wholeView' ? 'viewCentre' : 'wholeView';
/** Where the corner report puts a sphere's centre: this fraction of the way to the top corner, in each direction. */
const CORNER = 0.99;
/** Material indices: the page draws one-sided as the engine does by default; the corner report draws both sides. */
const ONE_SIDED = 0, TWO_SIDED = 1;
const W = 1920, H = 1080, FOV = 1.0;
/** The near plane, as a fraction of the fixture's radius. */
const NEAR = 0.02;
/** Nearest instance distance of the finest band, in radii, unless D_1 is closer (nearest()). */
const NEAREST = 4;
/** Close-up views: distance in radii, elevation above and below; CLOSE_VIEWS around, half of them below. */
const CLOSE = 6, CLOSE_ELEVATION = 0.6, CLOSE_VIEWS = 8;
/** Fewest pixels outside the band, over the close-up views, for a level's hole test to count as made. */
const TESTED = 1000;
/** A hand-made level counts as its cut's size within this many triangles: simplify() removes two a collapse. */
const EQUAL = 2;

interface Check { name: string; pass: boolean; measured: Record<string, unknown> }
const checks: Check[] = [];
function check(name: string, pass: boolean, measured: Record<string, unknown>): void {
  checks.push({ name, pass, measured });
  if (!pass) console.warn(`check failed: ${name} ${JSON.stringify(measured)}`);
}

// ---- images

/** What the canvas holds now, straight after a frame in the same task (the drawing buffer is not preserved). */
function readCanvas(canvas: HTMLCanvasElement): Uint8ClampedArray {
  const copy = new OffscreenCanvas(canvas.width, canvas.height);
  const ctx = copy.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

interface Difference {
  covered: number; band: number; missing: number; extra: number; tested: number; holes: number;
  overEight: number; maxChannel: number; sum: number; squares: number;
}

const emptyDifference = (): Difference => ({ covered: 0, band: 0, missing: 0, extra: 0, tested: 0, holes: 0, overEight: 0, maxChannel: 0, sum: 0, squares: 0 });

/**
 * Pixels within `radius` (Chebyshev) of the reference's silhouette: a pixel partly covered, or fully covered next
 * to one with nothing, and everything that far from one. With `imageEdge`, a covered pixel on the image's border is
 * silhouette too: the object runs off the image there, and a silhouette just outside it may move in.
 */
function silhouetteBand(reference: Uint8ClampedArray, width: number, height: number, radius: number, imageEdge = false): Uint8Array {
  const edge = new Uint8Array(width * height), alpha = (x: number, y: number) => reference[4 * (y * width + x) + 3];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const a = alpha(x, y);
    if (a !== 0 && a !== 255) { edge[y * width + x] = 1; continue; }
    if (imageEdge && a !== 0 && (x === 0 || y === 0 || x === width - 1 || y === height - 1)) { edge[y * width + x] = 1; continue; }
    if ((x > 0 && alpha(x - 1, y) !== a) || (x + 1 < width && alpha(x + 1, y) !== a) || (y > 0 && alpha(x, y - 1) !== a) || (y + 1 < height && alpha(x, y + 1) !== a)) edge[y * width + x] = 1;
  }
  // Separable dilation by a square of side 2·radius + 1: rows, then columns, with running counts.
  const rows = new Uint8Array(width * height), out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    let count = 0;
    for (let x = 0; x < Math.min(radius, width); x++) count += edge[y * width + x];
    for (let x = 0; x < width; x++) {
      if (x + radius < width) count += edge[y * width + x + radius];
      if (x - radius - 1 >= 0) count -= edge[y * width + x - radius - 1];
      rows[y * width + x] = count > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y < Math.min(radius, height); y++) count += rows[y * width + x];
    for (let y = 0; y < height; y++) {
      if (y + radius < height) count += rows[(y + radius) * width + x];
      if (y - radius - 1 >= 0) count -= rows[(y - radius - 1) * width + x];
      out[y * width + x] = count > 0 ? 1 : 0;
    }
  }
  return out;
}

/**
 * The band an image needs against the reference: the largest Chebyshev distance, in pixels, from a pixel where the
 * two differ in coverage (over half the samples or not) to the reference's silhouette as silhouetteBand finds it with
 * the image's edge counted; 0 when they differ only on it. Two passes of an 8-neighbour distance transform.
 */
function neededBand(reference: Uint8ClampedArray, image: Uint8ClampedArray, width: number, height: number): number {
  const edge = silhouetteBand(reference, width, height, 0, true), far = width + height, dist = new Int32Array(width * height);
  for (let p = 0; p < dist.length; p++) dist[p] = edge[p] ? 0 : far;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    if (x > 0) dist[p] = Math.min(dist[p], dist[p - 1] + 1);
    if (y > 0) {
      dist[p] = Math.min(dist[p], dist[p - width] + 1);
      if (x > 0) dist[p] = Math.min(dist[p], dist[p - width - 1] + 1);
      if (x + 1 < width) dist[p] = Math.min(dist[p], dist[p - width + 1] + 1);
    }
  }
  for (let y = height - 1; y >= 0; y--) for (let x = width - 1; x >= 0; x--) {
    const p = y * width + x;
    if (x + 1 < width) dist[p] = Math.min(dist[p], dist[p + 1] + 1);
    if (y + 1 < height) {
      dist[p] = Math.min(dist[p], dist[p + width] + 1);
      if (x + 1 < width) dist[p] = Math.min(dist[p], dist[p + width + 1] + 1);
      if (x > 0) dist[p] = Math.min(dist[p], dist[p + width - 1] + 1);
    }
  }
  let needed = 0;
  for (let p = 0, i = 3; p < dist.length; p++, i += 4) if ((reference[i] > 127) !== (image[i] > 127)) needed = Math.max(needed, dist[p]);
  return needed;
}

/**
 * An image against the reference, colours premultiplied by coverage (the canvas is transparent, so alpha is the
 * coverage of the MSAA samples): over half the samples counts as covered; `holes` counts pixels the reference covers
 * with every sample and the image does not, outside the band, of `tested` such pixels outside it.
 */
function compare(reference: Uint8ClampedArray, image: Uint8ClampedArray, band: Uint8Array, into = emptyDifference()): Difference {
  for (let p = 0, i = 0; i < reference.length; p++, i += 4) {
    const ra = reference[i + 3], ia = image[i + 3], a = ra > 127, c = ia > 127;
    if (a) into.covered++;
    if (band[p]) into.band++;
    else {
      if (a && !c) into.missing++;
      if (c && !a) into.extra++;
      if (ra === 255) { into.tested++; if (ia !== 255) into.holes++; }
    }
    let worst = 0;
    for (let k = 0; k < 3; k++) {
      const d = Math.abs(reference[i + k] * ra - image[i + k] * ia) / 255;
      into.sum += d; into.squares += d * d; worst = Math.max(worst, d);
    }
    if (worst > 8) into.overEight++;
    into.maxChannel = Math.max(into.maxChannel, Math.round(worst));
  }
  return into;
}

/** Mean difference (8-bit units over every channel of every pixel) and PSNR of an accumulated difference over `images`. */
function summary(d: Difference, images: number) {
  const n = 3 * W * H * images, mse = d.squares / n;
  return {
    meanAbs: +(d.sum / n).toFixed(5), psnr: mse === 0 ? Infinity : +(10 * Math.log10(255 * 255 / mse)).toFixed(2),
    overEight: d.overEight, missing: d.missing, extra: d.extra, tested: d.tested, holes: d.holes, maxChannel: d.maxChannel, covered: d.covered, band: d.band,
  };
}

// ---- meshes

/** The vertices a triangle list uses, renumbered in first use, as a buildMesh input. */
function compact(positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: ArrayLike<number>) {
  const map = new Map<number, number>(), order: number[] = [];
  const out = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    let v = map.get(indices[i]);
    if (v === undefined) { v = order.length; map.set(indices[i], v); order.push(indices[i]); }
    out[i] = v;
  }
  const p = new Float32Array(3 * order.length), n = new Float32Array(3 * order.length), t = new Float32Array(2 * order.length);
  order.forEach((v, i) => { p.set(positions.subarray(3 * v, 3 * v + 3), 3 * i); n.set(normals.subarray(3 * v, 3 * v + 3), 3 * i); t.set(uvs.subarray(2 * v, 2 * v + 2), 2 * i); });
  return { positions: p, normals: n, uvs: t, indices: out, vertices: order.length };
}

/** One quantisation box and uv range for every level, so a vertex shared by two levels has the same bytes in both. */
function sharedRanges(levels: Levels): MeshRanges {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], uvMin = [Infinity, Infinity], uvMax = [-Infinity, -Infinity];
  for (const p of [levels.source.positions, levels.dag.positions]) for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], p[i + a]); max[a] = Math.max(max[a], p[i + a]);
  }
  for (const t of [levels.source.uvs, levels.dag.uvs]) for (let i = 0; i < t.length; i += 2) for (let a = 0; a < 2; a++) {
    uvMin[a] = Math.min(uvMin[a], t[i + a]); uvMax[a] = Math.max(uvMax[a], t[i + a]);
  }
  for (let a = 0; a < 2; a++) if (!(uvMax[a] > uvMin[a])) uvMax[a] = uvMin[a] + 1;
  return { aabbMin: min, aabbMax: max, uvMin, uvMax };
}

/** The cuts, with the faults `level0`, `crack` and `onecut` applied when asked. */
function takeCuts(dag: ClusterLodDag): FixedErrorCut[] {
  const cuts = fixedErrorCuts(dag);
  if (FAULT === 'onecut') return cuts.slice(0, 1);
  return cuts.map((cut, k) => {
    if (FAULT === 'level0' && k === 0) {
      const last = cut.clusters[cut.clusters.length - 1];
      return { ...cut, clusters: cut.clusters.slice(0, -1), indices: cut.indices.slice(0, cut.indices.length - dag.clusters[last].indexCount) };
    }
    if (FAULT === 'crack' && k > 0) {
      // Decide per cluster, not per group: past a plane at the clusters' mean x the cut takes cut k − 1's clusters
      // instead. A group straddling the plane then draws some of its inputs and some of its outputs, whose
      // partitions differ, so the two levels meet with no shared border. (Dropping the clusters produced above e/2
      // empties whole cuts on the quadric DAG, whose levels' errors grow about twofold, and opens no crack.)
      // The archive keeps no cluster bounds, so a cluster's place is the mean x of its triangles' corners.
      const x = (c: number) => {
        const { indexOffset, indexCount } = dag.clusters[c];
        let sum = 0;
        for (let i = indexOffset; i < indexOffset + indexCount; i++) sum += dag.positions[3 * dag.indices[i]];
        return sum / indexCount;
      };
      const split = cut.clusters.reduce((s, c) => s + x(c), 0) / cut.clusters.length;
      const kept = Uint32Array.from([...cuts[k - 1].clusters.filter(c => x(c) > split), ...cut.clusters.filter(c => x(c) <= split)]);
      const indices: number[] = [];
      for (const c of kept) indices.push(...dag.indices.subarray(dag.clusters[c].indexOffset, dag.clusters[c].indexOffset + dag.clusters[c].indexCount));
      return { error: cut.error, clusters: kept, indices: Uint32Array.from(indices) };
    }
    return cut;
  });
}

// ---- layout

interface Placement { readonly centre: [number, number, number]; readonly yaw: number; readonly band: number }

interface Frame { readonly forward: number[]; readonly side: number[]; readonly up: number[] }

const PITCH = 0.3;
const FRAME: Frame = (() => {
  const forward = [0, -Math.sin(PITCH), Math.cos(PITCH)];
  return { forward, side: [1, 0, 0], up: [0, Math.cos(PITCH), Math.sin(PITCH)] };
})();

/** The near end of the finest band: NEAREST radii, or halfway from the surface to D_1 when that is closer. */
const nearest = (sw: CutSwitches, r: number) => Math.min(NEAREST * r, r + 0.5 * (sw.distances[1] - r));

/**
 * Instances for the first path camera (eye at the origin, looking along FRAME.forward): `perLevel` per level, at
 * distances spread evenly in log distance over the level's band of distances [D_k, D_{k+1}) (the finest from nearest(),
 * the coarsest to 1.6 D_last), turned by a seeded yaw, around the view centre on a golden-angle spiral.
 */
function placements(sw: CutSwitches, r: number, perLevel: number, seed: number): { list: Placement[]; empty: number[] } {
  const random = seeded(seed), L = sw.distances.length, list: Placement[] = [], empty: number[] = [];
  const tanY = Math.tan(FOV / 2), tanX = tanY * W / H;
  for (let k = 0; k < L; k++) {
    const lo = k === 0 ? nearest(sw, r) : sw.distances[k], hi = k === L - 1 ? 1.6 * sw.distances[L - 1] : sw.distances[k + 1];
    if (!(hi > lo)) { empty.push(k); continue; }
    for (let m = 0; m < perLevel; m++) {
      const d = Math.exp(Math.log(lo) + (m + 0.5) / perLevel * (Math.log(hi) - Math.log(lo)));
      const j = list.length, alpha = Math.asin(Math.min(1, r / d)), spread = Math.tan(0.08 + 1.2 * alpha), phi = j * 2.39996;
      const x = Math.max(-(tanX - Math.tan(alpha)), Math.min(tanX - Math.tan(alpha), 1.6 * spread * Math.cos(phi)));
      const y = Math.max(-(tanY - Math.tan(alpha)), Math.min(tanY - Math.tan(alpha), 0.9 * spread * Math.sin(phi)));
      const dir = [0, 1, 2].map(a => FRAME.forward[a] + x * FRAME.side[a] + y * FRAME.up[a]), l = Math.hypot(dir[0], dir[1], dir[2]);
      list.push({ centre: [d * dir[0] / l, d * dir[1] / l, d * dir[2] / l], yaw: 2 * Math.PI * random(), band: k });
    }
  }
  return { list, empty };
}

/** Path camera t of `count`: backing away along the view axis, in steps that grow geometrically up to D_mid, swaying. */
function pathCamera(t: number, count: number, sw: CutSwitches, r: number): Camera {
  const L = sw.distances.length, mid = sw.distances[Math.ceil((L - 1) / 2)], start = nearest(sw, r);
  const pull = count > 1 ? start * ((Math.max(mid, 2 * start) / start) ** (t / (count - 1)) - 1) : 0, sway = 0.3 * r * Math.sin(1.7 * t);
  const eye = [0, 1, 2].map(a => -FRAME.forward[a] * pull + FRAME.side[a] * sway);
  return { eye, target: eye.map((v, a) => v + FRAME.forward[a]), fovY: FOV, near: NEAR * r, width: W, height: H };
}

/** Close-up view v of CLOSE_VIEWS around the solo instance, whose sphere centre is at the origin; the second half from below. */
function closeCamera(v: number, r: number): Camera {
  const around = CLOSE_VIEWS / 2, az = Math.PI / 4 + (v % around) * 2 * Math.PI / around, d = CLOSE * r;
  const elevation = v < around ? CLOSE_ELEVATION : -CLOSE_ELEVATION;
  const eye = [d * Math.cos(elevation) * Math.cos(az), d * Math.sin(elevation), d * Math.cos(elevation) * Math.sin(az)];
  return { eye, target: [0, 0, 0], fovY: FOV, near: NEAR * r, width: W, height: H };
}

/**
 * lod.ts's level against accepts() for spheres seen at the same distance in other places of the view: lod.ts reads
 * the distance only, so turning the camera keeps its level, while accepts() grows stricter off the axis. Earlier:
 * lod.ts draws a coarser cut than accepts() allows (worst: that cut's projected error over τ; `nearPlane` counts
 * those where the sphere reaches the near plane, so accepts() takes level 0 and the projected error is unbounded);
 * later: a finer one (worst: the next coarser cut's projected error over τ, the smaller the more was left unused).
 */
const SPOTS: Readonly<Record<string, readonly [number, number] | null>> = { placed: null, centre: [0, 0], edge: [1, 0], top: [0, 1], corner: [1, 1] };

interface Tally { samples: number; earlier: number; nearPlane: number; later: number; worstEarlier: number; worstLater: number; levelsEarlier: number; levelsLater: number }

function createTallies(): Record<string, Tally> {
  return Object.fromEntries(Object.keys(SPOTS).map(k => [k, { samples: 0, earlier: 0, nearPlane: 0, later: 0, worstEarlier: 0, worstLater: Infinity, levelsEarlier: 0, levelsLater: 0 }]));
}

function tallySwitch(tallies: Record<string, Tally>, view: Camera, centre: readonly number[], r: number, level: number, errors: readonly number[], tau: number): void {
  const { forward, right, up } = basis(view), tanY = Math.tan(view.fovY / 2), tanX = tanY * view.width / view.height;
  const d = Math.hypot(centre[0] - view.eye[0], centre[1] - view.eye[1], centre[2] - view.eye[2]);
  for (const [spot, ndc] of Object.entries(SPOTS)) {
    let c = centre;
    if (ndc) {
      const dir = [0, 1, 2].map(a => forward[a] + ndc[0] * tanX * right[a] + ndc[1] * tanY * up[a]), l = Math.hypot(dir[0], dir[1], dir[2]);
      c = [0, 1, 2].map(a => view.eye[a] + d * dir[a] / l);
    }
    const t = tallies[spot], allowed = acceptsLevel(errors, view, c, r, tau);
    t.samples++;
    if (level > allowed) {
      t.earlier++;
      const e = projectedError(view, c, r, errors[level]) / tau;
      if (Number.isFinite(e)) t.worstEarlier = Math.max(t.worstEarlier, e);
      else t.nearPlane++;
      t.levelsEarlier = Math.max(t.levelsEarlier, level - allowed);
    } else if (level < allowed) {
      t.later++;
      t.worstLater = Math.min(t.worstLater, projectedError(view, c, r, errors[level + 1]) / tau);
      t.levelsLater = Math.max(t.levelsLater, allowed - level);
    }
  }
}

const tallyReport = (tallies: Record<string, Tally>) => Object.fromEntries(Object.entries(tallies).map(([k, t]) => [k, {
  ...t, worstEarlier: round(t.worstEarlier), worstLater: Number.isFinite(t.worstLater) ? round(t.worstLater) : null,
}]));

// ---- one fixture

interface Run {
  engine: Engine; scene: Scene; canvas: HTMLCanvasElement; gl: WebGL2RenderingContext; camera: EngineCamera; time: number;
  /** Shown handle per slot (instance, or the solo slot last), null for none. */
  shown: (Instance | null)[];
  errors: string[];
}

function point(run: Run, c: Camera): void {
  run.camera.near = c.near;
  lookAt(run.camera, c.eye[0], c.eye[1], c.eye[2], c.target[0], c.target[1], c.target[2]);
}

function show(run: Run, slot: number, handle: Instance | null): void {
  const was = run.shown[slot];
  if (was === handle) return;
  if (was !== null) was.visible = false;
  if (handle !== null) handle.visible = true;
  run.shown[slot] = handle;
}

function draw(run: Run): void {
  run.engine.frame(run.scene, run.camera, run.time += 16);
}

function render(run: Run): Uint8ClampedArray {
  draw(run);
  draw(run);
  return readCanvas(run.canvas);
}

const quantile = (sorted: readonly number[], q: number) => sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const round = (x: number, digits = 3) => +x.toFixed(digits);

/** Blocks until the GPU has drawn everything submitted: a one-pixel readPixels (gl.finish returns earlier in Chrome). */
function sync(gl: WebGL2RenderingContext, pixel: Uint8Array): void {
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
}

const stat = (list: readonly number[]) => {
  const sorted = list.slice().sort((a, b) => a - b);
  return { median: round(quantile(sorted, 0.5)), p10: round(quantile(sorted, 0.1)), p90: round(quantile(sorted, 0.9)), samples: sorted.length };
};

/**
 * Interleaved rounds: per round every set in turn (the order rotating), 3 untimed frames, then two clocks.
 *   batch   `batches` batches of `frames` frames drawn back to back between two synchronisations, CPU time per
 *           frame: the frame's cost on whichever side, CPU or GPU, is slower.
 *   gpu     `frames` frames, each alone (synchronised before it) inside an EXT_disjoint_timer_query_webgl2 query,
 *           when the context has the extension. With `queued=1` the queries go around the batch's frames instead,
 *           and `queuedByIndex` gives their median by position in the batch: on ANGLE's Metal backend each such
 *           query also counts the frames queued ahead of it.
 */
async function timeSets(run: Run, sets: readonly { name: string; apply: () => void }[], rounds: number, batches: number, frames: number) {
  const gl = run.gl, pixel = new Uint8Array(4), queued = params.get('queued') === '1';
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  const gpu = new Map<string, number[]>(sets.map(s => [s.name, []])), batch = new Map<string, number[]>(sets.map(s => [s.name, []]));
  const byIndex: number[][] = Array.from({ length: frames }, () => []);
  let disjointRounds = 0;
  const timed = (pending: { name: string; query: WebGLQuery; index: number }[], name: string, index: number) => {
    const query = gl.createQuery()!;
    gl.beginQuery(ext!.TIME_ELAPSED_EXT, query);
    draw(run);
    gl.endQuery(ext!.TIME_ELAPSED_EXT);
    pending.push({ name, query, index });
  };
  for (let round = 0; round < rounds; round++) {
    const pending: { name: string; query: WebGLQuery; index: number }[] = [];
    if (ext) gl.getParameter(ext.GPU_DISJOINT_EXT);
    for (let s = 0; s < sets.length; s++) {
      const set = sets[(s + round) % sets.length];
      set.apply();
      for (let f = 0; f < 3; f++) draw(run);
      for (let b = 0; b < batches; b++) {
        sync(gl, pixel);
        const t0 = performance.now();
        for (let f = 0; f < frames; f++) {
          if (queued && ext) timed(pending, set.name, f);
          else draw(run);
        }
        sync(gl, pixel);
        batch.get(set.name)!.push((performance.now() - t0) / frames);
      }
      if (ext && !queued) for (let f = 0; f < frames; f++) {
        sync(gl, pixel);
        timed(pending, set.name, -1);
      }
    }
    if (!ext) continue;
    for (let wait = 0; wait < 400 && !pending.every(p => gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)); wait++) await delay(5);
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    if (disjoint) disjointRounds++;
    for (const p of pending) {
      if (!disjoint && gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) {
        const ms = gl.getQueryParameter(p.query, gl.QUERY_RESULT) / 1e6;
        gpu.get(p.name)!.push(ms);
        if (p.index >= 0) byIndex[p.index].push(ms);
      }
      gl.deleteQuery(p.query);
    }
  }
  const out = (m: Map<string, number[]>) => Object.fromEntries([...m].map(([name, list]) => [name, stat(list)]));
  return {
    timerQuery: ext !== null, queued, disjointRounds, gpu: ext ? out(gpu) : null, batch: out(batch),
    queuedByIndex: queued ? byIndex.map(list => stat(list).median) : null,
  };
}

async function runFixture(name: string, taus: readonly number[]): Promise<Record<string, unknown>> {
  const response = await fetch(`${name}.zcll`);
  if (!response.ok) throw new Error(`${name}.zcll: HTTP ${response.status}`);
  const levels = readLevels(await response.arrayBuffer());
  const { source, dag, hand } = levels, r = levels.header.sphere.radius, centre = levels.header.sphere.center;
  const cuts = takeCuts(dag), L = cuts.length, errors = cuts.map(c => c.error);
  const counts = cuts.map(c => c.indices.length / 3);
  const result: Record<string, unknown> = {
    radius: r, cuts: cuts.map((c, k) => ({ triangles: counts[k], error: c.error, errorOverRadius: round(c.error / r, 4) })),
    hand: hand.map(h => ({ target: h.target, reached: h.indices.length / 3 })),
  };
  check(`${name} levels`, L >= 2 && hand.length === L - 1, { cuts: L, hand: hand.length });
  if (L < 2) return result;

  // Meshes: the full one first, then cuts 0 … L−1 and hand-made 1 … L−1 (hand-made level 0 is the full mesh). An
  // empty index list has no mesh and draws nothing.
  const ranges = sharedRanges(levels), descs: MeshDesc[] = [];
  const add = (name: string, positions: Float32Array, normals: Float32Array, uvs: Float32Array, list: ArrayLike<number>, material = ONE_SIDED) => {
    if (list.length === 0) return { mesh: -1, vertices: 0, split: 0 };
    const { positions: p, normals: n, uvs: t, indices, vertices } = compact(positions, normals, uvs, list);
    const desc = buildMesh({ name, positions: p, normals: n, uvs: t, indices, material, ranges });
    descs.push(desc);
    // Tangent generation may append copies of vertices at mirrored UV seams; no normal map reads them here.
    return { mesh: descs.length - 1, vertices, split: desc.vertexCount - vertices };
  };
  const full = add('full', source.positions, source.normals, source.uvs, source.indices);
  const cutMeshes = cuts.map((c, k) => add(`cut${k}`, dag.positions, dag.normals, dag.uvs, c.indices));
  const handMeshes = hand.map((h, k) => add(`hand${k + 1}`, source.positions, source.normals, source.uvs, h.indices));
  // A second mesh built from the full mesh's own bytes, the control of the τ = 0 check's colour on the path.
  const copy = add('full copy', source.positions, source.normals, source.uvs, source.indices);
  // Double-sided copies for the corner. Drawn one-sided, an open sheet seen from behind covers only its faces that turn
  // to the eye, and a coarser triangle can face the eye where the finer ones under it, a few hundredths of the error
  // away, face from it: coverage then follows the normals, which no error bounds. Both sides draw the surface itself.
  const cornerFull = add('full, both sides', source.positions, source.normals, source.uvs, source.indices, TWO_SIDED);
  const cornerCuts = cuts.map((c, k) => add(`cut${k}, both sides`, dag.positions, dag.normals, dag.uvs, c.indices, TWO_SIDED));
  result.vertices = {
    full: full.vertices, cuts: cutMeshes.map(m => m.vertices), hand: handMeshes.map(m => m.vertices),
    split: { full: full.split, cuts: cutMeshes.map(m => m.split), hand: handMeshes.map(m => m.split) },
  };
  const content = {
    meshes: descs,
    materials: [
      { name: 'clay', color: [0.72, 0.68, 0.6], roughness: 0.75, metallic: 0 },
      { name: 'clay, both sides', color: [0.72, 0.68, 0.6], roughness: 0.75, metallic: 0, doubleSided: true },
    ],
    textures: [], statics: [],
    lights: [{ kind: 'directional', direction: [-0.45, -0.75, 0.5], color: [1, 0.97, 0.92], intensity: 2.5, castShadows: false }],
  } as unknown as SceneContent;
  const meshOfCut = (k: number) => cutMeshes[k].mesh, meshOfHand = (k: number) => k === 0 ? full.mesh : handMeshes[k - 1].mesh;

  // Runs: every τ over all levels and, when a hand-made level stops above its cut's count (the old simplifier
  // keeps open borders), again over levels 0 … K, the longest run of levels whose counts match, so the gate also
  // compares sets of equal triangle counts. A truncated set's coarsest level holds from its switch distance on.
  const equalCount = (k: number) => Math.abs(hand[k - 1].indices.length / 3 - counts[k]) <= EQUAL;
  let K = 0;
  while (K + 1 < L && equalCount(K + 1)) K++;
  const specs = taus.flatMap((tau, ti) => [
    { tau, ti, levels: L, variant: 'all' as const },
    ...(K >= 1 && K < L - 1 ? [{ tau, ti, levels: K + 1, variant: 'equal' as const }] : []),
  ]);
  const runs: Record<string, unknown>[] = [];
  for (const [si, { tau, ti, levels: Lv, variant }] of specs.entries()) {
    const errorsV = errors.slice(0, Lv), label = variant === 'all' ? `τ=${tau}` : `τ=${tau} levels 0-${Lv - 1}`;
    const view: SwitchView = { width: W, height: H, fovY: FOV, near: NEAR * r };
    // Both promises' switches; the nocorner fault drops K from the whole-view ones.
    const switchesFor = (promise: SwitchPromise): CutSwitches => {
      if (FAULT !== 'nocorner' || promise !== 'wholeView') return cutSwitches(errorsV, r, view, tau, promise);
      const pixels = pixelsAtDepthOne(H, FOV);
      return switchesAt(Float64Array.from(errorsV, (e, k) => k === 0 ? 0 : wholeViewSwitchDistance(e, r, pixels, view.near, tau, 1)), r, view);
    };
    const swOf: Record<SwitchPromise, CutSwitches> = { wholeView: switchesFor('wholeView'), viewCentre: switchesFor('viewCentre') };
    const sw = swOf[PROMISE];
    const policyOf = (promise: SwitchPromise): LodPolicy => {
      const t = FAULT === 'switch' ? errorBlindSwitches(Lv, H) : swOf[promise];
      return createLodPolicy({ switchDown: t.switchDown, switchUp: t.switchUp });
    };
    const policyFor: Record<SwitchPromise, LodPolicy> = { wholeView: policyOf('wholeView'), viewCentre: policyOf('viewCentre') };
    const policy = policyFor[PROMISE];
    const { list: placed, empty } = placements(sw, r, number('perLevel', 3), 0xc7 + ti);
    const count = placed.length;

    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const errorsSeen: string[] = [];
    const engine = await createEngine(canvas, {
      backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, transparent: true, timestamps: false,
      onError: (message: string) => { errorsSeen.push(message); },
    } as Parameters<typeof createEngine>[1]);
    if (engine.backend !== 'webgl2') throw new Error(`Expected the WebGL 2 backend, got ${engine.backend}`);
    Object.assign(engine.post, { dither: 0, grain: 0, sharpen: 0 });
    const scene = await engine.createScene(content, { ambient: { sky: [0.55, 0.6, 0.7], ground: [0.25, 0.22, 0.2], intensity: 0.8 } } as Parameters<Engine['createScene']>[1]);
    scene.clearColor.fill(0);
    const gl = canvas.getContext('webgl2')!;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    harness.stats.renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const run: Run = { engine, scene, canvas, gl, camera: createCamera({ fovY: FOV, near: NEAR * r }), time: 0, shown: new Array<Instance | null>(count + 1).fill(null), errors: errorsSeen };
    try {
      // Handles: per instance the full mesh, every cut and every hand-made level, all hidden until shown.
      const quat = (yaw: number): [number, number, number, number] => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
      // Indexed by mesh. pick() turns mesh −1 (an empty cut) into null, which show() draws as nothing.
      const pick = (list: readonly Instance[], mesh: number) => mesh < 0 ? null : list[mesh];
      const poses = placed.map(p => {
        const c = rotateY(centre, p.yaw);
        return { position: [p.centre[0] - c[0], p.centre[1] - c[1], p.centre[2] - c[2]] as [number, number, number], quaternion: quat(p.yaw) };
      });
      const soloPose = { position: [-centre[0], -centre[1], -centre[2]] as [number, number, number] };
      const hidden = (mesh: number, pose: typeof soloPose) => { const h = scene.add(mesh, pose); h.visible = false; return h; };
      const handles: Instance[][] = placed.map(() => []), solo: Instance[] = [];
      // Mesh by mesh, the solo instance first, so every mesh's instanced draw lists the instances in one order. Where
      // two instances interpenetrate, the samples where they meet lie at exactly equal depth and go to the one later in
      // the draw; the engine does not fix that order, and a spawn moves the instances of the meshes listed after it.
      // Spawned in turn, as the fault does, the meshes' draws differ in order and so in colour where instances meet.
      if (FAULT === 'interleave') {
        poses.forEach((pose, i) => { handles[i] = descs.map((_, m) => hidden(m, pose)); });
        descs.forEach((_, m) => solo.push(hidden(m, soloPose)));
      } else {
        descs.forEach((_, m) => {
          solo.push(hidden(m, soloPose));
          poses.forEach((pose, i) => handles[i].push(hidden(m, pose)));
        });
      }
      const centres = new Float32Array(3 * count), radii = new Float32Array(count).fill(r);
      placed.forEach((p, i) => centres.set(p.centre, 3 * i));
      const hideInstances = () => { for (let i = 0; i < count; i++) show(run, i, null); };
      const showSet = (set: 'full' | 'cuts' | 'hand', level: Uint8Array | null) => {
        for (let i = 0; i < count; i++) {
          const k = level ? level[i] : 0;
          show(run, i, pick(handles[i], set === 'full' ? full.mesh : set === 'cuts' ? meshOfCut(k) : meshOfHand(k)));
        }
      };

      // Close-up checks and the per-level comparison, once per fixture: they do not depend on τ.
      if (si === 0) {
        show(run, count, null);
        hideInstances();
        const perLevel = Array.from({ length: L }, () => ({ cut: emptyDifference(), hand: emptyDifference(), band: 0 }));
        let tau0Close = emptyDifference();
        for (let v = 0; v < CLOSE_VIEWS; v++) {
          const closeView = closeCamera(v, r);
          point(run, closeView);
          show(run, count, solo[full.mesh]);
          const reference = render(run);
          for (let k = 0; k < L; k++) {
            const band = Math.ceil(projectedError(closeView, [0, 0, 0], r, errors[k])) + 1;
            const mask = silhouetteBand(reference, W, H, band);
            perLevel[k].band = Math.max(perLevel[k].band, band);
            show(run, count, pick(solo, meshOfCut(k)));
            const cutImage = render(run);
            compare(reference, cutImage, mask, perLevel[k].cut);
            if (k === 0) tau0Close = compare(reference, cutImage, silhouetteBand(reference, W, H, 0), tau0Close);
            if (k > 0) {
              show(run, count, pick(solo, meshOfHand(k)));
              compare(reference, render(run), mask, perLevel[k].hand);
            }
          }
        }
        show(run, count, null);
        result.closeUp = perLevel.map((p, k) => ({ level: k, triangles: counts[k], band: p.band, cut: summary(p.cut, CLOSE_VIEWS), hand: k > 0 ? summary(p.hand, CLOSE_VIEWS) : null }));
        // Holes are only looked for outside the band. Where the band covers a level's whole silhouette (an error near
        // the object's thickness) fewer than TESTED pixels are left and the level is listed as untested on screen.
        const holes = perLevel.map(p => p.cut.holes), tested = perLevel.map(p => p.cut.tested);
        check(`${name} watertight`, holes.every(h => h === 0), {
          holes: holes.join(' '), tested: tested.join(' '),
          untested: tested.flatMap((t, k) => t < TESTED ? [k] : []).join(' '), views: CLOSE_VIEWS, distanceInRadii: CLOSE,
        });

        // τ = 0: no finite switch distance, so every instance draws level 0, which must look exactly like the full mesh.
        const path0 = pathCamera(0, 1, sw, r);
        point(run, path0);
        showSet('full', null);
        const fullPath = render(run), noBand = silhouetteBand(fullPath, W, H, 0);
        for (let i = 0; i < count; i++) show(run, i, handles[i][copy.mesh]);
        const copyPath = compare(fullPath, render(run), noBand);
        showSet('cuts', new Uint8Array(count));
        const tau0Path = compare(fullPath, render(run), noBand);
        const tau0 = { closeDiffering: tau0Close.overEight, closeMax: tau0Close.maxChannel, closeMissing: tau0Close.missing + tau0Close.extra,
          closeSum: round(tau0Close.sum, 1), pathMissing: tau0Path.missing + tau0Path.extra, pathSum: round(tau0Path.sum, 1),
          pathMax: tau0Path.maxChannel, copySum: round(copyPath.sum, 1), copyMax: copyPath.maxChannel };
        // The cut must equal the full mesh to the bit, close up and on the path, and so must the copy, a second mesh of
        // the full mesh's own bytes: it differs only where the instances' order in the draws does (see the spawns).
        check(`${name} tau0`, tau0Close.sum === 0 && tau0Close.holes === 0 && tau0Path.missing + tau0Path.extra === 0 && tau0Path.holes === 0
          && tau0Path.sum === 0 && copyPath.sum === 0, tau0);
        hideInstances();
      }

      // The path: one LodState for both sets, so both draw the same level at every instance. The other promise's
      // levels are chosen alongside, for its switch check, its tallies and its cost.
      const cameras = number('cameras', 8), state = createLodState(count), changed = new Int32Array(count);
      const otherState = createLodState(count);
      const drawn = new Uint32Array(Lv);
      const pathRows: Record<string, unknown>[] = [];
      const totals = { cut: emptyDifference(), hand: emptyDifference() };
      const tallies: Record<SwitchPromise, { path: Record<string, Tally>; sweep: Record<string, Tally> }> = {
        wholeView: { path: createTallies(), sweep: createTallies() }, viewCentre: { path: createTallies(), sweep: createTallies() },
      };
      const pathTriangles: Record<SwitchPromise, number> = { wholeView: 0, viewCentre: 0 };
      let pathSamples = 0, pathOutside = 0;
      let timingLevels: number[] = [], otherTimingLevels: number[] = [];
      for (let t = 0; t < cameras; t++) {
        const pathView = pathCamera(t, cameras, sw, r);
        point(run, pathView);
        selectLevels(policy, run.camera, H, centres, radii, count, state, changed);
        selectLevels(policyFor[OTHER], run.camera, H, centres, radii, count, otherState, changed);
        const level = state.level;
        if (t === 0) { timingLevels = Array.from(level); otherTimingLevels = Array.from(otherState.level); }
        let worstProjected = 0;
        for (let i = 0; i < count; i++) {
          const k = level[i], c = placed[i].centre;
          drawn[k]++;
          const h = projectedHeight(run.camera, H, centres[3 * i], centres[3 * i + 1], centres[3 * i + 2], r);
          for (const [promise, at] of [[PROMISE, k], [OTHER, otherState.level[i]]] as const) {
            pathSamples++;
            if (!levelWithinSwitch(at, h, errorsV, r, view, tau, promise).ok) pathOutside++;
            pathTriangles[promise] += counts[at];
            tallySwitch(tallies[promise].path, pathView, c, r, at, errorsV, tau);
          }
          worstProjected = Math.max(worstProjected, projectedError(pathView, c, r, errorsV[k]));
        }
        showSet('full', null);
        const reference = render(run);
        const band = Math.ceil(worstProjected) + 1, mask = silhouetteBand(reference, W, H, band);
        showSet('cuts', level);
        const cut = compare(reference, render(run), mask);
        showSet('hand', level);
        const handDiff = compare(reference, render(run), mask);
        for (const [into, d] of [[totals.cut, cut], [totals.hand, handDiff]] as const) {
          into.covered += d.covered; into.band += d.band; into.missing += d.missing; into.extra += d.extra; into.holes += d.holes;
          into.overEight += d.overEight; into.maxChannel = Math.max(into.maxChannel, d.maxChannel); into.sum += d.sum; into.squares += d.squares;
        }
        const histogram = Array.from({ length: Lv }, (_, k) => level.filter(x => x === k).length);
        pathRows.push({ t, eye: pathView.eye.map(v => round(v, 2)), levels: histogram.join(' '), band, cut: summary(cut, 1), hand: summary(handDiff, 1) });
      }
      hideInstances();

      // A sweep along the axis, out and back, through lod.ts alone, for each promise: every transition, both
      // directions, from inside the finest band (halfway from the surface to the nearer of 1.5 r and D_1).
      const steps = 400, probe = createCamera({ fovY: FOV, near: NEAR * r });
      const probeView: Camera = { eye: [0, 0, 0], target: [0, 0, 1], fovY: FOV, near: NEAR * r, width: W, height: H };
      lookAt(probe, 0, 0, 0, 0, 0, 1);
      let sweepOutside = 0;
      for (const promise of PROMISES) {
        const sweepState = createLodState(1), sweepChanged = new Int32Array(1), sweepCentre = new Float32Array(3), sweepRadius = new Float32Array([r]);
        const first = swOf[promise].distances[1], close = r + 0.5 * (Math.min(1.5 * r, first) - r), far = 2 * Math.max(swOf[promise].distances[Lv - 1], close);
        for (let s = 0; s <= 2 * steps; s++) {
          const u = s <= steps ? s / steps : 2 - s / steps, d = close * (far / close) ** u;
          sweepCentre[2] = d;
          selectLevels(policyFor[promise], probe, H, sweepCentre, sweepRadius, 1, sweepState, sweepChanged);
          const h = projectedHeight(probe, H, 0, 0, sweepCentre[2], r);
          if (!levelWithinSwitch(sweepState.level[0], h, errorsV, r, view, tau, promise).ok) sweepOutside++;
          tallySwitch(tallies[promise].sweep, probeView, [0, 0, sweepCentre[2]], r, sweepState.level[0], errorsV, tau);
        }
      }
      const unused = drawn.reduce((n, c) => n + (c === 0 ? 1 : 0), 0);
      check(`${name} ${label} switch`, pathOutside === 0 && sweepOutside === 0, { pathOutside, pathSamples, sweepOutside, sweepSamples: 2 * (2 * steps + 1) });
      check(`${name} ${label} every level drawn`, unused === 0 && empty.length === 0, { drawn: Array.from(drawn).join(' '), emptyBands: empty.join(' ') });

      // The corner: each cut from 1 alone where lod.ts first draws it (just beyond its switch distance, coming from
      // far), its sphere's centre on the ray to the top corner, against the full mesh at the same place. The worst
      // visible point there is the sphere's nearest, at the corner: whole view moves it at most τ, view centre K · τ.
      let corner: Record<string, unknown> | null = null;
      if (variant === 'all') {
        const cornerView: Camera = { eye: [0, 0, 0], target: [0, 0, 1], fovY: FOV, near: NEAR * r, width: W, height: H };
        const { forward, right, up } = basis(cornerView), tanY = Math.tan(FOV / 2), tanX = tanY * W / H;
        const ray = [0, 1, 2].map(a => forward[a] + CORNER * tanX * right[a] + CORNER * tanY * up[a]), l = Math.hypot(ray[0], ray[1], ray[2]);
        const dir = ray.map(v => v / l), band = Math.ceil(tau) + 1;
        point(run, cornerView);
        hideInstances();
        const moved = new Set<Instance>(), place = (handle: Instance | null, c: readonly number[]) => {
          if (handle === null) return;
          handle.position.set(c[0] - centre[0], c[1] - centre[1], c[2] - centre[2]);
          moved.add(handle);
        };
        corner = { band, cornerFactor: round(cornerFactor(FOV, W / H)) };
        for (const promise of PROMISES) {
          const total = emptyDifference(), rows: Record<string, unknown>[] = [];
          for (let k = 1; k < Lv; k++) {
            const d = swOf[promise].distances[k] * (1 + 1e-4), c = dir.map(v => v * d);
            const at = new Float32Array(3), st = createLodState(1), ch = new Int32Array(1), radius = new Float32Array([r]);
            for (const dd of [10 * (swOf[promise].distances[Lv - 1] + r), d]) {
              at.set(dir.map(v => v * dd));
              selectLevels(policyFor[promise], run.camera, H, at, radius, 1, st, ch);
            }
            const level = st.level[0];
            const fullHandle = solo[cornerFull.mesh], cutHandle = pick(solo, cornerCuts[level].mesh);
            place(fullHandle, c);
            place(cutHandle, c);
            show(run, count, fullHandle);
            const reference = render(run), mask = silhouetteBand(reference, W, H, band, true);
            show(run, count, cutHandle);
            const image = render(run), diff = compare(reference, image, mask), needed = neededBand(reference, image, W, H);
            for (const key of Object.keys(total) as (keyof Difference)[]) total[key] = key === 'maxChannel' ? Math.max(total[key], diff[key]) : total[key] + diff[key];
            const one = summary(diff, 1);
            rows.push({
              level, distanceInRadii: round(d / r, 2), visibleBoundOverTau: round(promisedError(errorsV[level], r, d, view, 'wholeView') / tau),
              covered: diff.covered, off: diff.missing + diff.extra, missing: diff.missing, extra: diff.extra, needed, meanAbs: one.meanAbs, overEight: diff.overEight,
            });
          }
          corner[promise] = { off: total.missing + total.extra, needed: Math.max(0, ...rows.map(x => x.needed as number)), ...summary(total, Lv - 1), rows };
        }
        show(run, count, null);
        for (const handle of moved) handle.position.set(-centre[0], -centre[1], -centre[2]);
      }

      // Frame time at the first path camera.
      const view0 = pathCamera(0, cameras, sw, r);
      point(run, view0);
      const level0 = Uint8Array.from(timingLevels), otherLevel0 = Uint8Array.from(otherTimingLevels);
      const stats: Record<string, { drawCalls: number; triangles: number }> = {};
      // 'cuts other': the same instances at the other promise's levels, timed in the same rounds, for the cost.
      const sets = (['full', 'cuts', 'cuts other', 'hand', 'hand again'] as const).map(set => ({
        name: set,
        apply: () => {
          if (set === 'cuts other') showSet('cuts', otherLevel0);
          else showSet(set === 'hand again' ? 'hand' : set, level0);
          draw(run);
          stats[set] = { drawCalls: engine.stats.drawCalls, triangles: engine.stats.triangles };
        },
      }));
      const timing = await timeSets(run, sets, number('rounds', 9), number('batches', 3), number('frames', 10));
      hideInstances();
      // The timer query decides when the context has it and each query held one frame alone; the batch clock otherwise.
      const queried = timing.gpu !== null && !timing.queued, s = queried ? timing.gpu! : timing.batch;
      const ratio = (a: string, b: string) => round(s[a].median / s[b].median, 3);
      const cutSummary = summary(totals.cut, cameras), handSummary = summary(totals.hand, cameras);
      const noise = Math.abs(ratio('hand again', 'hand') - 1), margin = Math.max(0.03, 2 * noise);
      const gate = {
        mean: cutSummary.meanAbs < handSummary.meanAbs, psnr: cutSummary.psnr > handSummary.psnr, overEight: cutSummary.overEight < handSummary.overEight,
        coverage: cutSummary.missing + cutSummary.extra <= handSummary.missing + handSummary.extra,
        imageBetter: cutSummary.meanAbs < handSummary.meanAbs && cutSummary.overEight <= handSummary.overEight,
        clock: queried ? 'timer query' : 'batch', batchRatio: round(timing.batch.cuts.median / timing.batch.hand.median, 3), timeRatio: ratio('cuts', 'hand'), fullRatio: ratio('cuts', 'full'), aa: ratio('hand again', 'hand'),
        margin: round(margin, 3), timeOk: ratio('cuts', 'hand') <= 1 + margin,
        unequalLevels: Array.from({ length: Lv - 1 }, (_, k) => k + 1).filter(k => !equalCount(k)),
      };
      // What each promise costs at the timing camera (triangles, time) and summed over the path's cameras.
      const cost = {
        promise: PROMISE, other: OTHER, triangles: { [PROMISE]: stats.cuts.triangles, [OTHER]: stats['cuts other'].triangles },
        ms: { [PROMISE]: s.cuts.median, [OTHER]: s['cuts other'].median },
        timeRatio: ratio('cuts', 'cuts other'), triangleRatio: round(stats.cuts.triangles / stats['cuts other'].triangles, 3),
        pathTriangles: pathTriangles, otherTimingLevels: otherTimingLevels.join(' '),
      };

      if (si === 0) {
        // Check a deliberate equal-depth tie in addition to the overlaps on the path. Coincident copies with
        // different tints make the order visible even if the driver resolves the path's incidental ties identically.
        point(run, closeCamera(0, r));
        const tintA = [1, 0.18, 0.12, 1] as const, tintB = [0.12, 0.25, 1, 1] as const;
        const drawPair = (mesh: number, reverse = false) => {
          const a = scene.add(mesh, { ...soloPose, tint: reverse ? tintB : tintA });
          const b = scene.add(mesh, { ...soloPose, tint: reverse ? tintA : tintB });
          const image = render(run);
          a.visible = false;
          b.visible = false;
          return image;
        };
        const first = drawPair(full.mesh), band = silhouetteBand(first, W, H, 0);
        const reverse = compare(first, drawPair(full.mesh, true), band);
        const copyTie = compare(first, drawPair(copy.mesh, FAULT === 'interleave'), band);
        const cutTie = compare(first, drawPair(meshOfCut(0)), band);
        check(`${name} equal-depth order`,
          reverse.overEight >= TESTED && reverse.missing + reverse.extra === 0
          && copyTie.sum === 0 && copyTie.missing + copyTie.extra === 0 && cutTie.sum === 0 && cutTie.missing + cutTie.extra === 0, {
            reverseOverEight: reverse.overEight, copyMax: copyTie.maxChannel, cutMax: cutTie.maxChannel,
            covered: reverse.covered, reverseCoverageDelta: reverse.missing + reverse.extra,
          });
      }

      // Settle draws, then the GL error count: errors the context raised since the last read.
      await delay(100);
      if (FAULT === 'glerror') gl.bindBuffer(0x1234, null);
      draw(run);
      await delay(100);
      draw(run);
      let glErrors = 0;
      for (let e = gl.getError(); e !== gl.NO_ERROR && glErrors < 64; e = gl.getError()) glErrors++;
      check(`${name} ${label} glErrors`, glErrors === 0 && errorsSeen.length === 0, { glErrors, onError: errorsSeen.slice(0, 3).join(' | ') });

      runs.push({
        tau, variant, levels: Lv, switches: Array.from(sw.distances, (d, k) => k === 0 ? null : { level: k, distance: round(d, 2), distanceInRadii: round(d / r, 1), up: round(sw.switchUp[k - 1], 2), down: round(sw.switchDown[k - 1], 2) }).slice(1),
        promise: PROMISE, instances: count, timingLevels: timingLevels.join(' '), drawn: Array.from(drawn).join(' '),
        image: { cut: cutSummary, hand: handSummary }, path: pathRows,
        switchError: {
          promise: PROMISE, path: tallyReport(tallies[PROMISE].path), sweep: tallyReport(tallies[PROMISE].sweep),
          other: { promise: OTHER, path: tallyReport(tallies[OTHER].path), sweep: tallyReport(tallies[OTHER].sweep) },
          hysteresis: HYSTERESIS, cornerBound: round(cornerFactor(FOV, W / H)),
        },
        otherSwitches: Array.from(swOf[OTHER].distances, d => round(d / r, 2)).slice(1),
        corner, cost, timing, drawStats: stats, gate,
      });
    } finally {
      scene.destroy();
      engine.destroy();
      canvas.remove();
    }
  }
  result.runs = runs;
  return result;
}

function rotateY(p: readonly number[], yaw: number): number[] {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
}

async function main(): Promise<void> {
  if (FAULT !== null && !FAULTS.includes(FAULT)) throw new Error(`Unknown fault ${FAULT}: expected one of ${FAULTS.join(', ')}`);
  if (!PROMISES.includes(PROMISE)) throw new Error(`Unknown promise ${PROMISE}: expected one of ${PROMISES.join(', ')}`);
  harness.stats.promise = PROMISE;
  const names = (params.get('fixtures') ?? 'ridge,sphere,torus,tube').split(',');
  const taus = (params.get('taus') ?? '1,8').split(',').map(Number);
  if (!taus.every(t => t > 0 && Number.isFinite(t))) throw new Error('taus must be positive numbers');
  harness.stats.fault = FAULT;
  harness.stats.size = `${W}x${H}`;
  const fixtures: Record<string, unknown> = {};
  harness.stats.fixtures = fixtures;
  for (const name of names) {
    const t0 = performance.now();
    fixtures[name] = await runFixture(name, taus);
    (fixtures[name] as Record<string, unknown>).seconds = round((performance.now() - t0) / 1000, 1);
  }
  harness.stats.checks = checks.map(c => ({ name: c.name, pass: c.pass, ...c.measured }));
  const failed = checks.filter(c => !c.pass);
  harness.stats.passed = checks.length - failed.length;
  harness.stats.failed = failed.length;
  // keep=1 lists failed checks in the stats instead of failing the page, so a long measurement keeps its numbers.
  if (failed.length > 0 && params.get('keep') !== '1') fail(failed.map(c => `check failed: ${c.name} ${JSON.stringify(c.measured)}`).join('\n'));
}

main().catch(failure).finally(finish);
