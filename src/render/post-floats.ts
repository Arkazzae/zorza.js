// The floats of the post uniform (post-settings.ts, PostStruct) that writePostUniforms leaves alone: each has one owner,
// an optional entry point that writes it, so that two features a scene can have at once cannot take the same float.
// The upscaler shares the block and the exposure pass, so it may write none of them.
import { PostStruct } from './post-settings.ts';
import { f32Index } from './struct-layout.ts';

export const POST_FEATURE_FLOATS = {
  /** zorzajs/tone's exposure meter: its strength. */
  'adapt.w': 'tone',
  /** zorzajs/tone's exposure meter: its centre weight. */
  'dof.w': 'tone',
} as const;

/** Index of one owned float in a Float32Array over the block. */
export function postFloat(name: keyof typeof POST_FEATURE_FLOATS): number {
  const [field, component] = name.split('.') as ['adapt' | 'dof', 'w'];
  return f32Index(PostStruct, field) + 'xyzw'.indexOf(component);
}
