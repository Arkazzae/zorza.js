// Bounds of a skinned mesh that hold while its clips play. The renderer culls
// an instance with one sphere fixed at load (ARCHITECTURE.md §1: the work is
// done ahead of time, the frame loop stays a sphere test), so the pack must
// say how far the mesh can reach: a loader arm two metres above its rest pose
// is otherwise culled while it is in view.
//
// The poses are produced by the runtime's own code (src/anim: clip sampling,
// hierarchy, skinning matrices), from the sections exactly as they are
// written, so the bound is of what will be drawn and not of the glTF source.
//
// Per joint, the mesh's vertices that the joint moves lie in a box (in bind
// space). A skinned vertex is a weighted mean of its joints' images of it,
// each of which lies in that joint's transformed box, so the box around all
// transformed joint boxes contains every vertex. That costs eight corners per
// joint and pose instead of every vertex, and for a mesh whose vertices follow
// one joint each (rigid node animation) it is the parts' own boxes moving.
//
// Sampling: every key time of the clip and a grid of 60 poses a second.
// Between two such poses a point does not move on a straight line: a turning
// part bulges out of the box around its two end points, by 7 mm on a 9 m
// lever at three quarters of a turn a second. How much is not guessed but measured, interval by
// interval and corner by corner: a third pose in the middle shows how far the
// path is from the chord between the end points (the sagitta of the arc). The
// two half arcs that remain each bulge a quarter of that when the motion is a
// turn, and less than a third of it up to half a turn per interval, so every
// corner is grown by a third of its own sagitta around the three poses. (A
// margin taken from the box as a whole, comparing a coarse and a fine pass,
// fails: an extreme that falls between the samples of both adds nothing in
// the fine pass and is still missed.)
//
// What this cannot know: joints a game moves from code (IK, look-at, springs)
// and poses that blending or layering produces and no clip contains. A game
// that does so widens MeshDesc.boundsMin/boundsMax before it creates the scene.

import { CLIP_ENCODING_REDUCED_Q16, CLIP_PATH_WEIGHTS, VERTEX_OFFSET_JOINTS, VERTEX_OFFSET_POSITION, VERTEX_OFFSET_WEIGHTS, decodeReducedClipSection, dequantizeUnorm16 } from '../../src/asset/pack-format.ts';
import type { Vec3 } from '../../src/asset/pack-format.ts';
import type { ClipData } from '../../src/asset/pack-reader.ts';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import type { AnimClip } from '../../src/anim/clip.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { computeModel, writeSkin } from '../../src/anim/skinning.ts';
import type { QuantRanges } from '../../src/asset/vertex-streams.ts';
import { sampledSectionToClipData, skeletonInput } from './skin.ts';
import type { BuiltClip, BuiltSkeleton } from './skin.ts';

/** Poses a second, besides the key times; each interval gets one more in its middle. */
const POSE_RATE = 60;

export interface SkinnedChunk {
  vertexBytes: Uint8Array;
  vertexCount: number;
  vertexStride: number;
  ranges: QuantRanges;
  /**
   * Morph targets act before skinning, in bind space: per vertex the lowest and highest offset (xyz, xyz)
   * they can add (geometry.ts morphExtents). A joint's box then holds its vertices wherever they morph to.
   */
  morphExtents?: Float64Array | null;
}

export interface PoseBounds {
  /** Box of the chunk over the bind pose, the rest pose and every clip, with the measured margin. */
  min: Vec3;
  max: Vec3;
}

export interface PoseBoundsResult {
  /** One per chunk, in the order given. */
  bounds: PoseBounds[];
  /** Poses evaluated (every clip with its in-between poses, plus bind and rest). */
  poses: number;
  /** Largest margin given to any corner: a third of the largest sagitta measured between two poses. */
  margin: number;
}

/** Boxes (min xyz, max xyz per joint; +∞/−∞ when empty) of the vertices each joint moves, in bind space. */
function jointBoxes(chunk: SkinnedChunk, jointCount: number): Float64Array {
  const boxes = new Float64Array(jointCount * 6);
  for (let j = 0; j < jointCount; j++) {
    boxes[j * 6] = boxes[j * 6 + 1] = boxes[j * 6 + 2] = Infinity;
    boxes[j * 6 + 3] = boxes[j * 6 + 4] = boxes[j * 6 + 5] = -Infinity;
  }
  const dv = new DataView(chunk.vertexBytes.buffer, chunk.vertexBytes.byteOffset, chunk.vertexBytes.byteLength);
  const r = chunk.ranges;
  const reach = chunk.morphExtents ?? null;
  for (let v = 0; v < chunk.vertexCount; v++) {
    const o = v * chunk.vertexStride;
    // The position the vertex shader will reconstruct, not the one it was quantised from.
    const x = dequantizeUnorm16(dv.getUint16(o + VERTEX_OFFSET_POSITION, true), r.positionOffset[0], r.positionScale[0]);
    const y = dequantizeUnorm16(dv.getUint16(o + VERTEX_OFFSET_POSITION + 2, true), r.positionOffset[1], r.positionScale[1]);
    const z = dequantizeUnorm16(dv.getUint16(o + VERTEX_OFFSET_POSITION + 4, true), r.positionOffset[2], r.positionScale[2]);
    const x0 = reach ? x + reach[v * 6] : x, y0 = reach ? y + reach[v * 6 + 1] : y, z0 = reach ? z + reach[v * 6 + 2] : z;
    const x1 = reach ? x + reach[v * 6 + 3] : x, y1 = reach ? y + reach[v * 6 + 4] : y, z1 = reach ? z + reach[v * 6 + 5] : z;
    for (let k = 0; k < 4; k++) {
      // A slot without weight names joint 0 only because something must be there.
      if (chunk.vertexBytes[o + VERTEX_OFFSET_WEIGHTS + k] === 0) continue;
      const b = chunk.vertexBytes[o + VERTEX_OFFSET_JOINTS + k] * 6;
      if (x0 < boxes[b]) boxes[b] = x0;
      if (y0 < boxes[b + 1]) boxes[b + 1] = y0;
      if (z0 < boxes[b + 2]) boxes[b + 2] = z0;
      if (x1 > boxes[b + 3]) boxes[b + 3] = x1;
      if (y1 > boxes[b + 4]) boxes[b + 4] = y1;
      if (z1 > boxes[b + 5]) boxes[b + 5] = z1;
    }
  }
  return boxes;
}

/** The corners of the joint boxes under the joint matrices (3×4 rows, as the renderer gets them): 24 floats per joint. */
function placeCorners(out: Float64Array, boxes: Float64Array, matrices: Float32Array, jointCount: number): void {
  for (let j = 0; j < jointCount; j++) {
    const b = j * 6, m = j * 12;
    if (!(boxes[b] <= boxes[b + 3])) continue;
    for (let corner = 0; corner < 8; corner++) {
      const x = boxes[b + (corner & 1 ? 3 : 0)], y = boxes[b + (corner & 2 ? 4 : 1)], z = boxes[b + (corner & 4 ? 5 : 2)];
      const o = j * 24 + corner * 3;
      for (let c = 0; c < 3; c++) out[o + c] = matrices[m + c * 4] * x + matrices[m + c * 4 + 1] * y + matrices[m + c * 4 + 2] * z + matrices[m + c * 4 + 3];
    }
  }
}

function grow(box: Float64Array, p: Float64Array, o: number, margin: number): void {
  for (let c = 0; c < 3; c++) {
    if (p[o + c] - margin < box[c]) box[c] = p[o + c] - margin;
    if (p[o + c] + margin > box[3 + c]) box[3 + c] = p[o + c] + margin;
  }
}

/** Distance of the point at m[o] from the segment a[o] … b[o]. */
function sagitta(a: Float64Array, m: Float64Array, b: Float64Array, o: number): number {
  const dx = b[o] - a[o], dy = b[o + 1] - a[o + 1], dz = b[o + 2] - a[o + 2];
  const px = m[o] - a[o], py = m[o + 1] - a[o + 1], pz = m[o + 2] - a[o + 2];
  const l = dx * dx + dy * dy + dz * dz;
  let u = l > 0 ? (px * dx + py * dy + pz * dz) / l : 0;
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  return Math.hypot(px - u * dx, py - u * dy, pz - u * dz);
}

/**
 * The clip as the runtime will play it, whichever way its section is encoded. Its morph-weight channels
 * move no joint and are left out: the joint boxes already hold every shape the weights can give
 * (SkinnedChunk.morphExtents).
 */
function runtimeClip(skeleton: ReturnType<typeof createSkeleton>, clip: BuiltClip): AnimClip {
  if (clip.encoding === CLIP_ENCODING_REDUCED_Q16) {
    return createClip(skeleton, { ...decodeReducedClipSection(clip.data, skeleton.jointCount, `clip '${clip.name}'`), name: clip.name, skeleton: 0, duration: clip.duration });
  }
  return createClip(skeleton, withoutWeightChannels(sampledSectionToClipData(clip.data, clip.name, clip.duration)));
}

function withoutWeightChannels(c: ClipData): ClipData {
  const keep: number[] = [];
  for (let k = 0; k < c.channelPath.length; k++) if (c.channelPath[k] !== CLIP_PATH_WEIGHTS) keep.push(k);
  if (keep.length === c.channelPath.length) return c;
  return {
    name: c.name, skeleton: c.skeleton, duration: c.duration, trackKeyCount: c.trackKeyCount, trackFirstTime: c.trackFirstTime,
    channelJoint: Uint16Array.from(keep, (k) => c.channelJoint[k]),
    channelPath: Uint8Array.from(keep, (k) => c.channelPath[k]),
    channelInterpolation: Uint8Array.from(keep, (k) => c.channelInterpolation[k]),
    channelTrack: Uint32Array.from(keep, (k) => c.channelTrack[k]),
    channelFirstValue: Uint32Array.from(keep, (k) => c.channelFirstValue[k]),
    data: c.data,
  };
}

/** The pose grid and every key time, ascending and unique. */
function sampleTimes(clip: BuiltClip, runtime: AnimClip): number[] {
  const times = new Set<number>();
  const duration = Math.max(0, clip.duration);
  for (let k = 0; k / POSE_RATE < duration; k++) times.add(k / POSE_RATE);
  times.add(duration);
  // Sampled clips keep their key times (a step channel jumps exactly there); reduced ones key on a frame grid.
  for (let t = 0; t < runtime.trackKeys.length; t++) {
    for (let k = 0; k < runtime.trackKeys[t]; k++) times.add(Math.min(duration, runtime.data[runtime.trackFirst[t] + k]));
  }
  if (runtime.frameRate > 0) for (let f = 0; f < runtime.frameCount; f++) times.add(Math.min(duration, f / runtime.frameRate));
  return [...times].sort((a, b) => a - b);
}

/**
 * Bounds of each chunk of a skinned mesh over its bind pose, its skeleton's
 * rest pose and every pose of the given clips.
 */
export function poseBounds(skeleton: BuiltSkeleton, clips: readonly BuiltClip[], chunks: readonly SkinnedChunk[]): PoseBoundsResult {
  const skel = createSkeleton(skeletonInput(skeleton));
  const n = skel.jointCount;
  const pose = createPose(n);
  const model = new Float64Array(n * 12);
  const matrices = new Float32Array(n * 12);
  const boxes = chunks.map((c) => jointBoxes(c, n));
  const result = chunks.map(() => Float64Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity));
  // Corner positions of every chunk at the two ends of an interval and in its middle.
  let from = chunks.map(() => new Float64Array(n * 24)), to = chunks.map(() => new Float64Array(n * 24));
  const middle = chunks.map(() => new Float64Array(n * 24));
  let poses = 0, margin = 0;
  const place = (target: Float64Array[]): void => {
    chunks.forEach((_, c) => placeCorners(target[c], boxes[c], matrices, n));
    poses++;
  };
  const growAll = (corners: Float64Array[]): void => {
    chunks.forEach((_, c) => {
      for (let j = 0; j < n; j++) {
        if (!(boxes[c][j * 6] <= boxes[c][j * 6 + 3])) continue;
        for (let o = j * 24; o < j * 24 + 24; o += 3) grow(result[c], corners[c], o, 0);
      }
    });
  };
  const sampleInto = (runtime: AnimClip, cursors: Uint32Array, time: number, target: Float64Array[]): void => {
    sampleClip(runtime, cursors, time, pose, null);
    computeModel(skel, pose, model);
    writeSkin(skel, model, matrices, 0);
    place(target);
  };

  // An instance without an animation graph is drawn with identity joint matrices: the bind pose.
  for (let j = 0; j < n; j++) matrices[j * 12] = matrices[j * 12 + 5] = matrices[j * 12 + 10] = 1;
  place(from);
  growAll(from);
  restPose(pose, skel);
  computeModel(skel, pose, model);
  writeSkin(skel, model, matrices, 0);
  place(from);
  growAll(from);

  for (const clip of clips) {
    const runtime = runtimeClip(skel, clip);
    const cursors = createCursors(runtime);
    const times = sampleTimes(clip, runtime);
    sampleInto(runtime, cursors, times[0], from);
    growAll(from);
    for (let i = 0; i + 1 < times.length; i++) {
      sampleInto(runtime, cursors, (times[i] + times[i + 1]) / 2, middle);
      sampleInto(runtime, cursors, times[i + 1], to);
      chunks.forEach((_, c) => {
        for (let j = 0; j < n; j++) {
          if (!(boxes[c][j * 6] <= boxes[c][j * 6 + 3])) continue;
          for (let o = j * 24; o < j * 24 + 24; o += 3) {
            const pad = sagitta(from[c], middle[c], to[c], o) / 3;
            if (pad > margin) margin = pad;
            grow(result[c], from[c], o, pad);
            grow(result[c], middle[c], o, pad);
            grow(result[c], to[c], o, pad);
          }
        }
      });
      const swap = from;
      from = to;
      to = swap;
    }
  }

  const bounds = result.map((b) => ({ min: [b[0], b[1], b[2]] as Vec3, max: [b[3], b[4], b[5]] as Vec3 }));
  return { bounds, poses, margin };
}

/**
 * Radius of the sphere around the mesh origin that the renderer culls an
 * instance with, for a box: the same arithmetic as createMeshArena
 * (src/render/meshes.ts), repeated here for the report only.
 */
export function cullRadiusOf(min: ArrayLike<number>, max: ArrayLike<number>): number {
  const centre = Math.hypot((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  return centre + 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}
