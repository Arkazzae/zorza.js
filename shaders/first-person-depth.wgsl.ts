// The first-person layer's depth, rewritten after the main pass (src/render/first-person.ts). The layer drew into the
// last 1/64 of the depth range (first-person-core.ts LAYER_FROM): from + (1 - from) · near / distance. Its readers
// (depth of field, screen passes, temporal antialiasing) invert the world's projection, worldNear / distance, so the
// layer's pixels are lifted into a second depth texture and stored back from it: a depth cannot be read in a pass that
// writes it. Every sample keeps its own value.

import fullscreen from './fullscreen.wgsl.ts';

/** `samples`: of the scene depth, and of the texture in between. */
export function firstPersonDepthWgsl(samples: number): string {
  const many = samples > 1;
  return `${fullscreen}
@group(0) @binding(0) var<uniform> layer: vec4f; // from, worldNear / (near · (1 - from))
@group(0) @binding(1) var depth: ${many ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};

fn read(at: vec4f, sample: u32) -> f32 {
  return textureLoad(depth, vec2i(at.xy), ${many ? 'sample' : '0'});
}

@fragment
fn fs_lift(v: FullscreenOut${many ? ', @builtin(sample_index) sample: u32' : ''}) -> @builtin(frag_depth) f32 {
  let d = read(v.position, ${many ? 'sample' : '0u'});
  if (d <= layer.x) { discard; }
  return min((d - layer.x) * layer.y, 1.0);
}

// The texture in between is cleared to 0, which no lifted sample is.
@fragment
fn fs_store(v: FullscreenOut${many ? ', @builtin(sample_index) sample: u32' : ''}) -> @builtin(frag_depth) f32 {
  let d = read(v.position, ${many ? 'sample' : '0u'});
  if (d <= 0.0) { discard; }
  return d;
}
`;
}
