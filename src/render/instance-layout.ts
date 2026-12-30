// Per-instance data in bind group 2 (ARCHITECTURE §5), split by how often it
// changes so that per-frame uploads are proportional to what moved:
//
//   instances[]   cold record per drawn item: mesh dequantisation, uv0 and
//                 lightmap transforms, tint, transform slot, joint offset,
//                 material slot, flags, light channels. Written at spawn and
//                 when a tint, a material or a dynamic instance's UV
//                 transform changes (uv0 = instance ∘ material ∘ mesh range,
//                 composed on the CPU: foldUv).
//   transforms[]  hot transform per slot, two vec4: (position xyz, uniform
//                 scale), (rotation quaternion xyzw). Games write these 8
//                 floats directly; dirty ranges are uploaded as they are, with
//                 no per-instance CPU work. The vertex shader rotates by the
//                 quaternion. A set with per-axis scaled instances has a
//                 stretch region behind the slots (STRETCH_*, below).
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
  // uv0 = uv.xy * uv0.xy + uv0.zw (mesh uv0 range, then the material's placement, then a dynamic instance's own)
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
  // Lightmap bit 0, WebGPU morph vertex window in bits 1..15, lightmap atlas in bits 16..23.
  ['flags', 'u32'],
  // light channels this instance receives; a light affects it when (light.channels & lightMask) != 0
  ['lightMask', 'u32'],
  // The instance's user values (Scene.setUser, SpawnOptions.user), each an f32's bits, which portable hooks read as
  // VertexHookIn.user and SurfaceHookIn.user (src/render/hooks.ts hookUserOf). The names stay pad0–pad2, so the
  // engine's own shader texts (and their hashes) are what they were.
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
/** The three user values, written as floats through the record's Float32Array view. */
export const I_USER = f32Index(InstanceStruct, 'pad0');
export const I_FLAGS = f32Index(InstanceStruct, 'flags');
export const I_LIGHT_MASK = f32Index(InstanceStruct, 'lightMask');

/** A transform slot: px py pz scale | qx qy qz qw. */
export const TRANSFORM_FLOATS = 8;
export const TRANSFORM_BYTES = 32;

/**
 * The stretch region (ARCHITECTURE §5, Instance data): a set (dynamic or static) with instances that have a per-axis
 * scale holds N slots × STRETCH_SLOT_BYTES on the GPU, the N transform slots and then one vec4 per slot, (rx, ry, rz, 0):
 * each axis scale divided by the slot's word 3, the largest |axis scale| (negative on a mirrored axis). The stretch
 * shaders find slot h's ratios at vec4 2·N + h (arrayLength / 3 · 2 + h; shaders/stretch.wgsl.ts).
 */
export const STRETCH_FLOATS = 4;
export const STRETCH_BYTES = 16;
export const STRETCH_SLOT_BYTES = TRANSFORM_BYTES + STRETCH_BYTES;

/** Input shared by writeScale and Scale.set. Each consumes all three values before writing any instance data. */
export const SCALE_IN = new Float64Array(3);

/**
 * Splits a per-axis scale into a slot's word 3, the largest |component|, and its ratios, each component divided by it
 * (signed; 1 on every axis for a zero scale): the bulk contract of Scene.transforms and Scene.stretch, unchecked. Writes
 * transforms[slot · 8 + 3] and stretch[slot · 4 …]; returns 1 when an odd number of components is negative (a mirror).
 * Allocation-free.
 */
export function writeScale(transforms: Float32Array, stretch: Float32Array, slot: number, sx: number, sy: number, sz: number): number {
  SCALE_IN[0] = sx; SCALE_IN[1] = sy; SCALE_IN[2] = sz;
  return writeScaleFromInput(transforms, stretch, slot, SCALE_IN);
}

/** Passing the input by reference avoids boxing three fractions when V8 does not inline this call. */
export function writeScaleFromInput(transforms: Float32Array, stretch: Float32Array, slot: number, input: Float64Array): number {
  const sx = input[0], sy = input[1], sz = input[2];
  // Both paths stay numeric. Multiplication by +1 preserves signed zero.
  const ax = sx * (sx < 0 ? -1 : 1), ay = sy * (sy < 0 ? -1 : 1), az = sz * (sz < 0 ? -1 : 1);
  const u = ax >= ay ? (ax >= az ? ax : az) : ay >= az ? ay : az, o = slot * STRETCH_FLOATS;
  transforms[slot * TRANSFORM_FLOATS + 3] = u;
  // Exact division, so the largest ratio is exactly ±1 and none exceeds it: the cull radius stays conservative.
  if (u > 0) { stretch[o] = sx / u; stretch[o + 1] = sy / u; stretch[o + 2] = sz / u; } else { stretch[o] = 1; stretch[o + 1] = 1; stretch[o + 2] = 1; }
  stretch[o + 3] = 0;
  return (sx < 0 ? 1 : 0) ^ (sy < 0 ? 1 : 0) ^ (sz < 0 ? 1 : 0);
}

/** Writes translation, rotation (unit quaternion xyzw) and uniform scale into slot `slot`. */
export function writeTransform(out: Float32Array, slot: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, s: number): void {
  const o = slot * TRANSFORM_FLOATS;
  out[o] = px; out[o + 1] = py; out[o + 2] = pz; out[o + 3] = s;
  out[o + 4] = qx; out[o + 5] = qy; out[o + 6] = qz; out[o + 7] = qw;
}

/** The instance samples the lightmap array (baked indirect light per layer). */
export const INSTANCE_FLAG_LIGHTMAP = 1 << 0;
export const INSTANCE_FLAG_ATLAS_SHIFT = 16;

/**
 * Direct indexed draws on virtual Apple GPUs take only the low 16 bits of a positive base vertex.
 * Bind the rest as a vertex buffer offset. The base is a signed i32; leave negative offsets alone.
 */
export function vertexWindow(base: number): number {
  return base < 0x10000 ? 0 : base & 0x7fff0000;
}

/** Morph shaders need the absolute vertex index. Store the window in the free bits of each submesh record. */
export const MORPH_WINDOW_MASK = 0xfffe;
export const MORPH_WINDOW_SHIFT = 15;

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

/**
 * The UV transform (Scene.setUvTransform) that shows cell `frame` of a sprite sheet of `columns` × `rows` equal cells
 * (positive integers), written to out[0 … 3] as [scaleU, scaleV, offsetU, offsetV]; returns `out`. Cells are numbered
 * row by row from the top left of the image (UV origin, V down), and `frame` wraps: any integer (a negative one counts
 * back from the last cell), a fraction is rounded down. The transform applies after the material's own placement, so
 * the sheet is the material's base colour texture as placed by the material. Pure, allocation-free.
 */
export function spriteCell<T extends { [i: number]: number }>(out: T, columns: number, rows: number, frame: number): T {
  const cells = columns * rows;
  // + 0 turns −0 into 0, so frame 0 gives the offsets a fresh instance has.
  let k = Math.floor(frame) % cells + 0;
  if (k < 0) k += cells;
  const row = Math.floor(k / columns);
  out[0] = 1 / columns; out[1] = 1 / rows;
  out[2] = (k - row * columns) / columns; out[3] = row / rows;
  return out;
}

export const INSTANCE_FLAGS_WGSL: string = /* wgsl */ `
const INSTANCE_FLAG_LIGHTMAP: u32 = ${INSTANCE_FLAG_LIGHTMAP}u;
const INSTANCE_FLAG_ATLAS_SHIFT: u32 = ${INSTANCE_FLAG_ATLAS_SHIFT}u;
`;
