/**
 * The records the WGSL ray queries bind beside the node and triangle records of gi/trace/layout.ts. Each struct is one
 * table: it writes the byte offsets the host uses and the WGSL text the shader compiles.
 */
import { defineStruct, type StructLayout } from '../../gpu/struct-layout.ts';

/** One ray, 32 B. Distances are in units of the direction's length; `maximum` must be finite. */
export const RayStruct: StructLayout = defineStruct('Ray', [
  ['origin', 'vec3f'], ['minimum', 'f32'], ['direction', 'vec3f'], ['maximum', 'f32'],
]);

/** One result, 32 B. `instance` is −1 for a miss, and then every other field is zero. */
export const RayHitStruct: StructLayout = defineStruct('RayHit', [
  ['distance', 'f32'], ['u', 'f32'], ['v', 'f32'], ['instance', 'i32'],
  ['record', 'u32'], ['triangle', 'u32'], ['front', 'u32'], ['flags', 'u32'],
]);

/** One instance, 64 B, as `writeInstanceRecords` writes it: rows of (M, p), then root node, mesh and flags. */
export const RayInstanceStruct: StructLayout = defineStruct('RayInstance', [
  ['row0', 'vec4f'], ['row1', 'vec4f'], ['row2', 'vec4f'], ['root', 'u32'], ['mesh', 'u32'], ['flags', 'u32'], ['unused', 'u32'],
]);

/** What a query needs besides the buffers, 16 B. */
export const RaySceneStruct: StructLayout = defineStruct('RayScene', [
  ['topRoot', 'u32'], ['instanceCount', 'u32'], ['unused0', 'u32'], ['unused1', 'u32'],
]);

/** The batch pass's parameters, 16 B. */
export const RayBatchStruct: StructLayout = defineStruct('RayBatch', [
  ['first', 'u32'], ['count', 'u32'], ['mode', 'u32'], ['unused', 'u32'],
]);

/** Words of a ray and of a hit record. */
export const RAY_WORDS = RayStruct.size / 4, RAY_HIT_WORDS = RayHitStruct.size / 4;
/** Bits of RayBatch.mode. */
export const RAY_BATCH_ANY = 1, RAY_BATCH_ORIGIN_FRONT = 2;
/** Invocations per workgroup of the batch pass. */
export const RAY_WORKGROUP = 64;
