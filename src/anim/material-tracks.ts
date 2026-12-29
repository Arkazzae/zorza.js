// Material tracks (docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23; owner
// decision 23): the material channels of a sampled clip (KHR_animation_pointer on the offset, rotation or scale of a
// texture slot's KHR_texture_transform; pack-format CLIP_PATH_TEXTURE_*), bound to a scene's materials and written
// through Material.setTextureTransform. The scene is reached through a structural type (TextureTransformSink), as
// attachments reach joints (§3), so this module imports nothing of the renderer. Nothing in AnimWorld calls it: a game
// samples the tracks at the time it plays the clip.
//
// A clip names what its channels move in ClipData.targets (a model-local material and a slot, with the transform the
// file gives that slot); a property no channel moves keeps that transform. Every sample writes each bound target's
// whole transform once, so a target moved by three channels is one call; the scene writes nothing when the value did
// not change. Sampling follows glTF: before the first key the first value, after the last the last value, step, linear
// (lerp; rotation is a plain number) and cubic-spline (Hermite, tangents scaled by the key interval). Allocation-free
// per sample.

import { fail } from '../core/assert.ts';
import type { ClipData, ClipTarget } from '../asset/pack-reader.ts';

/** The renderer's texture slots (content-types.ts TextureSlot), named through the reader: src/anim does not import src/render (§3). */
type TextureSlot = ClipTarget['slot'];

/** pack-format CLIP_PATH_TEXTURE_OFFSET, _ROTATION, _SCALE. */
export const PATH_TEXTURE_OFFSET = 4;
export const PATH_TEXTURE_ROTATION = 5;
export const PATH_TEXTURE_SCALE = 6;
const INTERP_STEP = 0;
const INTERP_CUBIC = 2;

/** What sampleMaterialTracks writes to: Scene has it (Material.setTextureTransform). */
export interface TextureTransformSink {
  readonly materials: { readonly [index: number]: {
    setTextureTransform(slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number): void;
  } };
}

/** A clip's material channels bound to a scene's materials (createMaterialTracks). Immutable but for `values`. */
export interface MaterialTracks {
  readonly name: string;
  readonly duration: number;
  /** Per bound target: the scene material and the slot it moves. */
  readonly targetMaterial: Int32Array;
  readonly targetSlot: readonly TextureSlot[];
  /** 5 per target, [offsetU, offsetV, rotation, scaleU, scaleV]: what the file gives the slot (ClipTarget.rest). */
  readonly rest: Float64Array;
  /** 5 per target: the values of the last sample. */
  readonly values: Float64Array;
  /** Per channel: its bound target, the first of the values it writes (0 offset, 2 rotation, 3 scale) and how many (2 or 1). */
  readonly chTarget: Uint16Array;
  readonly chAt: Uint8Array;
  readonly chSize: Uint8Array;
  readonly chInterp: Uint8Array;
  readonly chTrack: Uint32Array;
  readonly chFirst: Uint32Array;
  readonly trackFirst: Uint32Array;
  readonly trackKeys: Uint32Array;
  /** The clip's times and values (ClipData.data). */
  readonly data: Float32Array;
}

const SLOTS: readonly string[] = ['color', 'normal', 'orm', 'emissive', 'specular', 'transmission', 'thickness'];

/**
 * Binds the material channels of `clip` (a sampled clip, Pack.clip) to a scene's materials: target t moves scene
 * material `materials[clip.targets[t].material] + offset` (PackContent's model entry `materials`, offset by where the
 * pack's materials start in SceneContent.materials). A target whose material is −1 or past `materials` is left out with
 * its channels (a material no mesh of the loaded models draws with). The materials must list the targets' slots in
 * MaterialDesc.animatedUv, which the pack reader does; sampleMaterialTracks throws otherwise, at the call. A clip
 * without material channels gives tracks that write nothing. Load time.
 */
export function createMaterialTracks(clip: ClipData, materials: ArrayLike<number>, offset = 0): MaterialTracks {
  const targets = clip.targets ?? [];
  const bound = new Int32Array(targets.length).fill(-1);
  const targetMaterial: number[] = [], targetSlot: TextureSlot[] = [], rest: number[] = [];
  targets.forEach((t, k) => {
    if (!SLOTS.includes(t.slot)) fail(`clip '${clip.name}': target ${k} has an unknown slot ${String(t.slot)}`);
    if (t.rest.length < 5 || ![0, 1, 2, 3, 4].every((i) => Number.isFinite(t.rest[i]))) fail(`clip '${clip.name}': target ${k} needs 5 finite rest values`);
    const local = t.material < materials.length ? materials[t.material] : -1;
    if (!(Number.isInteger(local) && local >= 0)) return;
    bound[k] = targetMaterial.length;
    targetMaterial.push(local + offset);
    targetSlot.push(t.slot);
    for (let i = 0; i < 5; i++) rest.push(t.rest[i]);
  });
  const channels: number[] = [];
  for (let c = 0; c < clip.channelPath.length; c++) {
    const path = clip.channelPath[c];
    // Joints, weights and properties (7, property-tracks.ts) are not this module's.
    if (path < PATH_TEXTURE_OFFSET || path === 7) continue;
    if (path > PATH_TEXTURE_SCALE) fail(`clip '${clip.name}': channel ${c} has path ${path}`);
    const t = clip.channelJoint[c];
    if (t >= targets.length) fail(`clip '${clip.name}': channel ${c} moves target ${t} of ${targets.length}`);
    if (bound[t] >= 0) channels.push(c);
  }
  const m = channels.length;
  const out: MaterialTracks = {
    name: clip.name, duration: clip.duration,
    targetMaterial: Int32Array.from(targetMaterial), targetSlot, rest: Float64Array.from(rest), values: Float64Array.from(rest),
    chTarget: new Uint16Array(m), chAt: new Uint8Array(m), chSize: new Uint8Array(m), chInterp: new Uint8Array(m),
    chTrack: new Uint32Array(m), chFirst: new Uint32Array(m),
    trackFirst: Uint32Array.from(clip.trackFirstTime), trackKeys: Uint32Array.from(clip.trackKeyCount), data: clip.data,
  };
  channels.forEach((c, i) => {
    const path = clip.channelPath[c];
    out.chTarget[i] = bound[clip.channelJoint[c]];
    out.chAt[i] = path === PATH_TEXTURE_OFFSET ? 0 : path === PATH_TEXTURE_ROTATION ? 2 : 3;
    out.chSize[i] = path === PATH_TEXTURE_ROTATION ? 1 : 2;
    out.chInterp[i] = clip.channelInterpolation[c];
    out.chTrack[i] = clip.channelTrack[c];
    out.chFirst[i] = clip.channelFirstValue[c];
  });
  return out;
}

/**
 * Samples the tracks at `time` (seconds; loop with time % duration where the clip loops) and writes every bound
 * target's transform through `material.setTextureTransform`. Allocation-free.
 */
export function sampleMaterialTracks(tracks: MaterialTracks, time: number, scene: TextureTransformSink): void {
  const v = tracks.values, d = tracks.data, rest = tracks.rest;
  for (let i = 0; i < v.length; i++) v[i] = rest[i];
  for (let c = 0; c < tracks.chTarget.length; c++) {
    const track = tracks.chTrack[c], keys = tracks.trackKeys[track];
    if (keys === 0) continue;
    const t0 = tracks.trackFirst[track], size = tracks.chSize[c], interp = tracks.chInterp[c];
    const cubic = interp === INTERP_CUBIC, stride = cubic ? size * 3 : size, at = cubic ? size : 0;
    const first = tracks.chFirst[c], o = tracks.chTarget[c] * 5 + tracks.chAt[c];
    // The key k with times[k] ≤ time < times[k + 1], by bisection; before the first and after the last, those keys.
    let k = 0;
    if (time >= d[t0 + keys - 1]) k = keys - 1;
    else if (time > d[t0]) {
      let lo = 0, hi = keys - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (d[t0 + mid] <= time) lo = mid; else hi = mid; }
      k = lo;
    }
    const a = first + k * stride + at;
    if (k === keys - 1 || time <= d[t0] || interp === INTERP_STEP) {
      for (let i = 0; i < size; i++) v[o + i] = d[a + i];
      continue;
    }
    const ta = d[t0 + k], dt = d[t0 + k + 1] - ta, s = (time - ta) / dt, b = a + stride;
    if (!cubic) {
      for (let i = 0; i < size; i++) v[o + i] = d[a + i] + (d[b + i] - d[a + i]) * s;
      continue;
    }
    // Hermite: p0 at a, its out-tangent after it; p1 at b, its in-tangent before it (glTF key layout in, value, out).
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    for (let i = 0; i < size; i++) v[o + i] = h00 * d[a + i] + h10 * dt * d[a + size + i] + h01 * d[b + i] + h11 * dt * d[b - size + i];
  }
  for (let t = 0; t < tracks.targetMaterial.length; t++) {
    const o = t * 5;
    scene.materials[tracks.targetMaterial[t]].setTextureTransform(tracks.targetSlot[t], v[o], v[o + 1], v[o + 2], v[o + 3], v[o + 4]);
  }
}
