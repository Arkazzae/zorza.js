/** The uniforms of the camera path tracer and its denoiser. */
import { defineStruct } from '../../gpu/struct-layout.ts';

/**
 * A perspective camera and the step's work, 80 B. `right` and `up` are scaled to the image plane at distance 1 along
 * `forward`. The step samples `count` pixels from `first`, `samples` paths each.
 */
export const PathCameraStruct = defineStruct('PathCamera', [
  ['eye', 'vec3f'], ['lit', 'u32'], ['right', 'vec3f'], ['width', 'u32'], ['up', 'vec3f'], ['height', 'u32'],
  ['forward', 'vec3f'], ['seed', 'u32'], ['first', 'u32'], ['count', 'u32'], ['samples', 'u32'], ['unused', 'u32'],
]);

export const PathFilterStruct = defineStruct('PathFilter', [
  ['width', 'u32'], ['height', 'u32'], ['step', 'u32'], ['unused', 'u32'],
]);

export const PathPresentStruct = defineStruct('PathPresent', [
  ['width', 'u32'], ['stride', 'u32'], ['exposure', 'f32'], ['mode', 'u32'],
]);

/** Invocations per workgroup of the camera kernels. */
export const PATH_WORKGROUP = 64;
