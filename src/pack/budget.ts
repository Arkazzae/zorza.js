// The budget of each input file (BuildOptions.budget; glb.ts chargeBytes and chargeSteps) where the packer charges a
// stage by estimate before running it: the stages that live in shared modules (the mesh builder, the vertex cache,
// the pose sampler, the texture and impostor work) take no budget of their own, so their callers here charge, from
// counts known up front, at least what those stages allocate and loop over. The estimates follow the code: each
// constant below names the arrays it stands for.

import { PackError } from '../asset/pack-format.ts';
import type { VertexStreams } from '../asset/vertex-streams.ts';
import { chargeBytes, chargeSteps, defaultBudget, type Glb, type PackBudget } from './glb.ts';
import type { PartInput } from './geometry.ts';
import { SUPERSAMPLE, type ImpostorPart } from './impostor.ts';

/** Refuses, before any input is read, a budget option whose numbers are not non-negative integers. */
export function checkBudgetOption(budget: PackBudget | undefined): void {
  if (budget === undefined) return;
  if (typeof budget !== 'object' || budget === null) throw new PackError(`BuildOptions.budget ${String(budget)} is not an object`);
  for (const key of ['bytes', 'steps'] as const) {
    const v = budget[key];
    if (v !== undefined && !(Number.isSafeInteger(v) && v >= 0)) {
      throw new PackError(`BuildOptions.budget.${key} ${String(v)} is not a non-negative integer`);
    }
  }
}

/** The limits of one input of `inputBytes` (its GLB and the sidecar files it brings): the option's, else the defaults. */
export function budgetLimits(inputBytes: number, option: PackBudget | undefined): { bytes: number; steps: number } {
  const d = defaultBudget(inputBytes);
  return { bytes: option?.bytes ?? d.bytes, steps: option?.steps ?? d.steps };
}

/** Bytes one vertex takes across its streams (what gatherStreams copies per vertex). */
export function streamBytesPerVertex(s: VertexStreams): number {
  let total = 0;
  for (const a of [s.position, s.normal, s.tangent, s.uv0, s.uv1, s.color, s.joints, s.weights, s.secondaryUv, s.morph?.data,
    ...(s.custom ?? []).map((c) => c.values)]) {
    if (a) total += a.byteLength;
  }
  return s.count > 0 ? total / s.count : 0;
}

/**
 * buildMesh (geometry.ts) of `parts`, which works through the parts one at a time: what it keeps of every part, and
 * the work arrays of its largest. Generated tangents may split each vertex once, so up to twice a part's vertices go
 * through the stages. Kept, twice (the part as prepared, then the chunk it is assembled into): each vertex's record
 * (layout stride, second UV, attributes and morph entries) and each index. Work arrays of a part: its streams once
 * (gathered with their tangents), its record six times (quantised, joined, welded, reordered and split), 256 bytes a
 * vertex (tangent sums 96, weld table up to 24, vertex cache 36, reorder 4, morph extents 96) and 40 bytes an index
 * (weld, degenerate filter, cache order, reorder). Steps: each vertex and index once, and the cache optimiser's
 * rescoring, which walks the live triangles of every cached vertex after each triangle it emits: the sum of the squared
 * valences, which a fan around one vertex makes quadratic.
 */
export function chargeMesh(glb: Glb, parts: readonly PartInput[], what: string): void {
  const cost = meshCost(parts);
  chargeBytes(glb, cost.bytes, what);
  chargeSteps(glb, cost.steps, what);
}

/** What chargeMesh charges for `parts`. */
export function meshCost(parts: readonly PartInput[]): { bytes: number; steps: number } {
  let kept = 0, work = 0, steps = 0;
  for (const p of parts) {
    const s = p.prim.streams, n = s.count, indices = p.prim.indices;
    const custom = (s.custom ?? []).reduce((k, c) => k + c.size, 0);
    const record = 32 + 8 + 4 * custom + 12 * (s.morph?.targets ?? 0);
    const vertices = s.tangent ? n : 2 * n;
    kept += 2 * (vertices * record + indices.length * 4);
    work = Math.max(work, vertices * (streamBytesPerVertex(s) + 16 + 6 * record + 256) + indices.length * 40);
    steps += vertices + indices.length + valenceSquares(indices, n);
  }
  return { bytes: kept + work, steps };
}

/**
 * Refuses now what charges still to come would refuse later: `bytes` and `steps` more than the file's budget has
 * left. Nothing is charged here; the work charges as it runs.
 */
export function refuseBeyond(glb: Glb, bytes: number, steps: number, what: string): void {
  if (glb.budget.bytes + bytes > glb.budget.maxBytes) chargeBytes(glb, bytes, what);
  if (glb.budget.steps + steps > glb.budget.maxSteps) chargeSteps(glb, steps, what);
}

/** Σ valence² over the vertices `indices` uses. */
function valenceSquares(indices: Uint32Array, vertexCount: number): number {
  const valence = new Uint32Array(vertexCount);
  for (let i = 0; i < indices.length; i++) valence[indices[i]]++;
  let sum = 0;
  for (let v = 0; v < vertexCount; v++) sum += valence[v] * valence[v];
  return sum;
}

/**
 * poseBounds (pose-bounds.ts) of a skeleton's clips: each clip is sampled at every key time and 60 times a second over
 * its duration, which a key time sets (a two-key clip ending at 1e7 s asks for 6e8 poses). Per sample time: its entry
 * in the set and sorted list of times (64 bytes); per pose, two a time: each joint sampled and composed, and each
 * chunk's joint box corners placed and grown (8 a joint).
 */
export function chargePoses(glb: Glb, clips: readonly { duration: number; keyCount: number }[], joints: number, chunks: number, what: string): void {
  let times = 0;
  for (const c of clips) times += Math.floor(Math.max(0, c.duration) * 60) + 2 + c.keyCount;
  chargeBytes(glb, times * 64, what);
  chargeSteps(glb, times * 2 * joints * (2 + 8 * chunks), what);
}

/**
 * Block-compressed variants of one PNG image of `width` × `height` (texture-variants.ts) in `formats` formats: its
 * decode (8 bytes a texel: the pixels and the inflated rows), and per format the mip chain (the level above as float64,
 * 32 bytes a texel, a third more for the smaller levels, their bytes) and the blocks (1 byte a texel): 48 bytes a texel.
 * Steps: a texel decoded, and per format twice a texel (filtered and encoded, a third more for the mips).
 */
export function chargeVariants(glb: Glb, width: number, height: number, formats: number, what: string): void {
  const texels = width * height;
  chargeBytes(glb, texels * (8 + 48 * formats), what);
  chargeSteps(glb, texels * (1 + 2 * formats), what);
}

/** A PNG image of `width` × `height` decoded once to RGBA8 (png-pixels.ts): the pixels and the inflated rows. */
export function chargeDecode(glb: Glb, width: number, height: number, what: string): void {
  chargeBytes(glb, width * height * 8, what);
  chargeSteps(glb, width * height, what);
}

/**
 * The impostor bake (impostor.ts) of a `grid` × `grid` atlas of `tile`-texel tiles: the two RGBA8 atlases and their PNG
 * files (rows and compressed data, 16 bytes a texel), the supersampled tile's depth, colour and normal (56 bytes a
 * sample, SUPERSAMPLE² samples a texel) and a part's screen positions (24 bytes a vertex); steps per tile: every vertex
 * placed, every triangle set up and every supersample resolved. A grid or tile the bake refuses is left to its words.
 */
export function chargeImpostor(glb: Glb, grid: number, tile: number, parts: readonly ImpostorPart[], what: string): void {
  if (!(Number.isInteger(grid) && grid >= 1 && grid <= 64 && Number.isInteger(tile) && tile >= 4 && tile <= 512)) return;
  let vertices = 0, triangles = 0, largest = 0;
  for (const p of parts) {
    vertices += p.positions.length / 3;
    triangles += p.indices.length / 3;
    largest = Math.max(largest, p.positions.length / 3);
  }
  const size = grid * tile, ss = tile * SUPERSAMPLE;
  chargeBytes(glb, size * size * (8 + 16) + ss * ss * 56 + largest * 24, what);
  chargeSteps(glb, grid * grid * (vertices + triangles + ss * ss), what);
}

/**
 * A volume sidecar (volume-sidecar.ts): its density (1 byte a voxel), the slice-predicted copy and the two trial
 * compressions of it (3 more), and for a PNG sheet its decode (8 bytes a texel of the sheet its header states).
 */
export function chargeVolume(glb: Glb, volume: { readonly file: string; readonly bytes: Uint8Array; readonly width: number; readonly height: number; readonly depth: number }, what: string): void {
  const voxels = volume.width * volume.height * volume.depth;
  // Dimensions the sidecar reader refuses are left to its words.
  if (!(Number.isSafeInteger(voxels) && voxels > 0)) return;
  let sheet = 0;
  if (/\.png$/i.test(volume.file) && volume.bytes.length >= 24) {
    const dv = new DataView(volume.bytes.buffer, volume.bytes.byteOffset, volume.bytes.byteLength);
    sheet = dv.getUint32(16) * dv.getUint32(20);
  }
  chargeBytes(glb, voxels * 4 + sheet * 8, what);
  chargeSteps(glb, voxels + sheet, what);
}
