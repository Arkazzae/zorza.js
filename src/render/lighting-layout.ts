// Uniform records for the ambient cube and the shadow depth passes.

import { defineStruct, f32Index } from './struct-layout.ts';

export const AmbientStruct = defineStruct('AmbientParams', [
  // The sky and ground are premultiplied by intensity / pi. The sky's w carries envIntensity.
  ['sky', 'vec4f'], ['ground', 'vec4f'], ['up', 'vec4f'],
]);
export const AMBIENT_SKY = f32Index(AmbientStruct, 'sky');
export const AMBIENT_GROUND = f32Index(AmbientStruct, 'ground');
export const AMBIENT_UP = f32Index(AmbientStruct, 'up');

const VIEW_PROJECTION = ['viewProj', 'mat4x4f'] as const;

export const ShadowViewStruct = defineStruct('ShadowView', [VIEW_PROJECTION]);
export const HookShadowViewStruct = defineStruct('ShadowView', [
  VIEW_PROJECTION,
  // Frame time, material stride, instance field stride, and padding.
  ['hook', 'vec4f'],
]);
export const SHADOW_VIEW_PROJECTION = f32Index(ShadowViewStruct, 'viewProj');
export const SHADOW_VIEW_HOOK = f32Index(HookShadowViewStruct, 'hook');
