// The volume passes' uniform blocks, defined once: the WGSL structs of
// shaders/volume.wgsl.ts, the std140 blocks of shaders/gl/volume.glsl.ts (gl/struct-glsl.ts glslBlock) and the float
// indices the writers fill them at (volume-parameters.ts, volume-history.ts) all come from these tables. Kept without
// WGSL text of its own so WebGL 2 code may import it, and imported only by the volume modules, which load lazily.

import { defineStruct, f32Index } from './struct-layout.ts';

/** One box's march block (binding 0 of the march; WebGL 2's `Volume` block), written per box drawn. */
export const VolumeStruct = defineStruct('Volume', [
  // the frame's inverse view-projection (jittered as drawn)
  ['inverseViewProjection', 'mat4x4f'],
  // world to the density box, which spans [-1, 1] on each axis; in march variants with bit 32 the fourth word of
  // the first two columns holds nearFade's from and to
  ['worldToBox', 'mat4x4f'],
  // rgb scattering albedo, w extinction per metre at full density
  ['scattering', 'vec4f'],
  // rgb emission per metre at full density, w Henyey–Greenstein anisotropy
  ['emission', 'vec4f'],
  // xyz towards the first directional light, w 1 when its layer is lit
  ['sunDirection', 'vec4f'],
  // rgb its colour × layer strength, w its first shadow view + 1 (0: unshadowed)
  ['sunColor', 'vec4f'],
  // x explicit local-light sample count in march variants with bit 4, yz the lightMask's low and high half, w 1 for a lit
  // ambient cube
  ['ambient', 'vec4f'],
  // rgb fog colour, w density (0 without HDR fog)
  ['fog', 'vec4f'],
  // xyz the camera's forward axis; w, in a clipped view, minus the eye's distance along it
  ['cameraForward', 'vec4f'],
  // full target size, low-resolution rendered size
  ['size', 'vec4f'],
  // transport steps, sun-shadow steps, dither seed, near distance (−1 in a clipped view, whose rays each start at a
  // depth of their own)
  ['march', 'vec4f'],
  // xyz detail scroll (fraction of a repeat), w detail repeats per metre (0: no detail)
  ['detail', 'vec4f'],
  // grid texels per box unit over the diagonal's, times the transport steps; w minimum steps (0 keeps the tier count)
  ['chord', 'vec4f'],
]);

/** The composite's (bilateral upsample's) block (binding 0; WebGL 2's `Composite` block), written per frame. */
export const CompositeStruct = defineStruct('Composite', [
  // full target size, low-resolution rendered size
  ['size', 'vec4f'],
  // projection depth coefficients: 14, 15, 10, 11 (column-major).
  ['projectionDepth', 'vec4f'],
  // of a clipped view (CameraView.clip), zero otherwise: column-major 2 over 0, 6 over 5, then 8 and 9
  ['tilt', 'vec4f'],
]);

/** The temporal composite's block (binding 4; WebGL 2's `History` block), written per box drawn with TAA. */
export const HistoryStruct = defineStruct('History', [
  // last frame's view-projection
  ['previous', 'mat4x4f'],
  // this frame's inverse view-projection
  ['inverse', 'mat4x4f'],
  // x 1 when the box wrote history the frame before and it can be reprojected, yzw unused
  ['options', 'vec4f'],
]);

export const VOLUME_UNIFORM_FLOATS = VolumeStruct.size >> 2;
export const COMPOSITE_UNIFORM_FLOATS = CompositeStruct.size >> 2;
export const HISTORY_FLOATS = HistoryStruct.size >> 2;

export const V_INVERSE_VIEW_PROJECTION = f32Index(VolumeStruct, 'inverseViewProjection');
export const V_WORLD_TO_BOX = f32Index(VolumeStruct, 'worldToBox');
export const V_SCATTERING = f32Index(VolumeStruct, 'scattering');
export const V_EMISSION = f32Index(VolumeStruct, 'emission');
export const V_SUN_DIRECTION = f32Index(VolumeStruct, 'sunDirection');
export const V_SUN_COLOR = f32Index(VolumeStruct, 'sunColor');
export const V_AMBIENT = f32Index(VolumeStruct, 'ambient');
export const V_FOG = f32Index(VolumeStruct, 'fog');
export const V_CAMERA_FORWARD = f32Index(VolumeStruct, 'cameraForward');
export const V_SIZE = f32Index(VolumeStruct, 'size');
export const V_MARCH = f32Index(VolumeStruct, 'march');
export const V_DETAIL = f32Index(VolumeStruct, 'detail');
export const V_CHORD = f32Index(VolumeStruct, 'chord');

export const C_SIZE = f32Index(CompositeStruct, 'size');
export const C_PROJECTION_DEPTH = f32Index(CompositeStruct, 'projectionDepth');
export const C_TILT = f32Index(CompositeStruct, 'tilt');

export const H_PREVIOUS = f32Index(HistoryStruct, 'previous');
export const H_INVERSE = f32Index(HistoryStruct, 'inverse');
export const H_OPTIONS = f32Index(HistoryStruct, 'options');
