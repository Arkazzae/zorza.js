/**
 * What the path kernels bind beside the ray scene: lights, one material per mesh and the sky. Each struct is one table
 * that writes both the host's byte offsets and the WGSL text.
 */
import { defineStruct } from '../../gpu/struct-layout.ts';

export { MAX_LIGHTS, MAX_MESHES } from '../producer.ts';

/** One light, 64 B. `vector` is the position of a point light, or the unit direction toward a directional one. */
export const PathLightStruct = defineStruct('PathLight', [
  ['vector', 'vec3f'], ['point', 'u32'], ['color', 'vec3f'], ['intensity', 'f32'],
  // invRange2 is 0 for an unlimited light.
  ['axis', 'vec3f'], ['invRange2', 'f32'], ['inner', 'f32'], ['outer', 'f32'], ['unused0', 'f32'], ['unused1', 'f32'],
]);

/** One mesh's surface, 32 B. */
export const PathMaterialStruct = defineStruct('PathMaterial', [
  ['albedo', 'vec3f'], ['doubleSided', 'u32'], ['emission', 'vec3f'], ['unused', 'u32'],
]);

/** The scene's constants, 112 B. The sky is six radiances in the order +X, −X, +Y, −Y, +Z, −Z. */
export const PathSceneStruct = defineStruct('PathScene', [
  ['sky', 'vec4f', 6], ['lightCount', 'u32'], ['lambert', 'u32'], ['bias', 'f32'], ['unused', 'u32'],
]);
