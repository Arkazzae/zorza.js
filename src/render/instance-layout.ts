// Per-instance data in bind group 2 (ARCHITECTURE §5), split by how often it
// changes so that per-frame uploads are proportional to what moved:
//
//   instances[]   cold record per drawn item: mesh dequantisation, uv0 and
//                 lightmap transforms, tint, transform slot, joint offset,
//                 material slot, flags, light channels. Written at spawn and
//                 when a tint or material changes.
//   transforms[]  hot transform per slot, two vec4: (position xyz, uniform
//                 scale), (rotation quaternion xyzw). Games write these 8
//                 floats directly; dirty ranges are uploaded as they are, with
//                 no per-instance CPU work. The vertex shader rotates by the
//                 quaternion.
//   drawOrder[]   u32 per drawn instance: instance_index → record. Rebuilt
//                 each frame from the visible, sorted items (4 bytes each).
//
// This file is the only place the record layout is defined; the WGSL struct
// is generated from the same definition. Only vec4 and u32 fields, so there is
// no implicit padding to get wrong.

import { defineStruct, f32Index } from './struct-layout.ts';

export const InstanceStruct = defineStruct('Instance', [
  // position = posOffset.xyz + unorm16(position.xyz) * posScale.xyz
  ['posScale', 'vec4f'],
  ['posOffset', 'vec4f'],
  // uv0 = uv.xy * uv0.xy + uv0.zw (mesh uv0 range)
  ['uv0', 'vec4f'],
  // lightmap uv = uv.zw * lightmap.xy + lightmap.zw (atlas placement)
  ['lightmap', 'vec4f'],
  // linear RGBA multiplier on base colour and opacity
  ['tint', 'vec4f'],
  // slot in transforms[] (two vec4 each: position + scale, rotation)
  ['transform', 'u32'],
  // first joint matrix of this instance in the joint buffer (skinned only)
  ['jointOffset', 'u32'],
  // index into the material parameter array (group 1, binding 0)
  ['material', 'u32'],
  // INSTANCE_FLAG_* bits; bits 16..23 hold the lightmap atlas index
  ['flags', 'u32'],
  // light channels this instance receives; a light affects it when (light.channels & lightMask) != 0
  ['lightMask', 'u32'],
  ['pad0', 'u32'],
  ['pad1', 'u32'],
  ['pad2', 'u32'],
]);

export const INSTANCE_BYTES = InstanceStruct.size;
export const INSTANCE_FLOATS = INSTANCE_BYTES >> 2;

export const I_POS_SCALE = f32Index(InstanceStruct, 'posScale');
export const I_POS_OFFSET = f32Index(InstanceStruct, 'posOffset');
export const I_UV0 = f32Index(InstanceStruct, 'uv0');
export const I_LIGHTMAP = f32Index(InstanceStruct, 'lightmap');
export const I_TINT = f32Index(InstanceStruct, 'tint');
export const I_TRANSFORM = f32Index(InstanceStruct, 'transform');
export const I_JOINT_OFFSET = f32Index(InstanceStruct, 'jointOffset');
export const I_MATERIAL = f32Index(InstanceStruct, 'material');
export const I_FLAGS = f32Index(InstanceStruct, 'flags');
export const I_LIGHT_MASK = f32Index(InstanceStruct, 'lightMask');

/** A transform slot: px py pz scale | qx qy qz qw. */
export const TRANSFORM_FLOATS = 8;
export const TRANSFORM_BYTES = 32;

/** Writes translation, rotation (unit quaternion xyzw) and uniform scale into slot `slot`. */
export function writeTransform(out: Float32Array, slot: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, s: number): void {
  const o = slot * TRANSFORM_FLOATS;
  out[o] = px; out[o + 1] = py; out[o + 2] = pz; out[o + 3] = s;
  out[o + 4] = qx; out[o + 5] = qy; out[o + 6] = qz; out[o + 7] = qw;
}

/** The instance samples the lightmap array (baked indirect light per layer). */
export const INSTANCE_FLAG_LIGHTMAP = 1 << 0;
export const INSTANCE_FLAG_ATLAS_SHIFT = 16;

/** Default light channel mask: receives every light. */
export const ALL_CHANNELS = 0xffffffff;

/**
 * Writes the per-mesh float fields and tint: dequantisation from `meshInfo`
 * (render/meshes.ts layout: posScale xyz at 0, posOffset xyz at 4, uv0 at 8),
 * the lightmap atlas placement and the tint. The u32 fields are written by
 * the caller straight from typed arrays (u32 values above 2^30 would be boxed
 * as call arguments). Allocation-free.
 */
export function writeInstanceFloats(
  f: Float32Array, o: number,
  meshInfo: Float32Array, mi: number,
  lmScaleU: number, lmScaleV: number, lmOffsetU: number, lmOffsetV: number,
  tint: Float32Array, ti: number,
): void {
  f[o + I_POS_SCALE] = meshInfo[mi]; f[o + I_POS_SCALE + 1] = meshInfo[mi + 1]; f[o + I_POS_SCALE + 2] = meshInfo[mi + 2]; f[o + I_POS_SCALE + 3] = 0;
  f[o + I_POS_OFFSET] = meshInfo[mi + 4]; f[o + I_POS_OFFSET + 1] = meshInfo[mi + 5]; f[o + I_POS_OFFSET + 2] = meshInfo[mi + 6]; f[o + I_POS_OFFSET + 3] = 0;
  f[o + I_UV0] = meshInfo[mi + 8]; f[o + I_UV0 + 1] = meshInfo[mi + 9]; f[o + I_UV0 + 2] = meshInfo[mi + 10]; f[o + I_UV0 + 3] = meshInfo[mi + 11];
  f[o + I_LIGHTMAP] = lmScaleU; f[o + I_LIGHTMAP + 1] = lmScaleV; f[o + I_LIGHTMAP + 2] = lmOffsetU; f[o + I_LIGHTMAP + 3] = lmOffsetV;
  f[o + I_TINT] = tint[ti]; f[o + I_TINT + 1] = tint[ti + 1]; f[o + I_TINT + 2] = tint[ti + 2]; f[o + I_TINT + 3] = tint[ti + 3];
}

/**
 * Composes a material's texture placement (`uv`: scale xy, offset zw at `ui`, MaterialSet.uv) with the
 * uv0 range the record at `o` already holds: the vertex shader's one multiply-add then dequantises uv0
 * and places the material's textures at once, in the forward pass and in shadow depth alike. Called
 * where a record is written, for materials that have a placement. Allocation-free.
 */
export function foldUv(f: Float32Array, o: number, uv: Float32Array, ui: number): void {
  const su = uv[ui], sv = uv[ui + 1];
  f[o + I_UV0 + 2] = f[o + I_UV0 + 2] * su + uv[ui + 2];
  f[o + I_UV0 + 3] = f[o + I_UV0 + 3] * sv + uv[ui + 3];
  f[o + I_UV0] *= su;
  f[o + I_UV0 + 1] *= sv;
}

export const INSTANCE_FLAGS_WGSL = /* wgsl */ `
const INSTANCE_FLAG_LIGHTMAP: u32 = ${INSTANCE_FLAG_LIGHTMAP}u;
const INSTANCE_FLAG_ATLAS_SHIFT: u32 = ${INSTANCE_FLAG_ATLAS_SHIFT}u;
`;
