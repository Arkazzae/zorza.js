// 3D points and lines (src/render/lines.ts): each record a quad facing the screen, drawn as a 4-vertex triangle strip
// per instance. Sizes and widths are in output pixels: the scene is drawn at the render scale into a viewport that
// maps clip space to output × scale internal pixels, so a half size of s / 2 output pixels is s / output in clip
// space, whatever the scale.
//
// Edges are antialiased by coverage: the quad reaches half an internal pixel past the mark, and each fragment keeps
// the share of its pixel the mark covers across it (the overlap of the pixel with the band, a box filter). Down a
// line, the coverage of the pixels it crosses adds up to its width in internal pixels, whatever its position and
// however thin, so a 1-pixel line keeps its weight at half scale rather than snapping to one pixel or two, or
// flickering in and out as it moves.
//
// A segment is clipped to the view volume in depth before it is projected (the reverse-Z near plane z ≤ w, and the
// far plane z ≥ 0 of an orthographic camera), so one crossing the near plane draws the part in front of the camera
// rather than folding back. A point is drawn while its centre is in that volume. Depth is the segment's own, tested
// and (for opaque sets) written as the scene's surfaces are.
//
// Colour: linear RGB times alpha (premultiplied), as the scene's other draws write it; opaque sets have alpha 1.

import { FrameFogStruct } from '../src/render/frame-uniforms.ts';
import { FRAME_GROUP, bindingsWgsl, type BindingDef } from '../src/render/bindings.ts';
import { defineStruct } from '../src/render/struct-layout.ts';
import { FOG_WGSL } from './fog.wgsl.ts';
import { VIEW_WGSL } from './view.wgsl.ts';
import { DISPLAY_SURFACE_WGSL } from './post-tonemap.wgsl.ts';

const VERTEX = 1;
const FRAGMENT = 2;

/** A set's block (group 1, binding 0): its model-to-world matrix and its size. */
export const LineSetStruct = defineStruct('LineSet', [
  ['world', 'mat4x4f'],
  // x point size or line width in output pixels, yzw unused
  ['size', 'vec4f'],
]);

export const LINE_SET_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<uniform> lineSet: LineSet', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
];

const FRAME_BINDINGS = FRAME_GROUP.filter(b => b.binding === 0);

/** Vertex attributes of a point record (lines.ts POINT_FLOATS) and of a segment record (SEGMENT_FLOATS). */
export const POINT_ATTRIBUTES: GPUVertexBufferLayout = {
  arrayStride: 32, stepMode: 'instance',
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }, { shaderLocation: 1, offset: 16, format: 'float32x4' }],
};
export const SEGMENT_ATTRIBUTES: GPUVertexBufferLayout = {
  arrayStride: 64, stepMode: 'instance',
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x4' }, { shaderLocation: 1, offset: 16, format: 'float32x4' },
    { shaderLocation: 2, offset: 32, format: 'float32x4' }, { shaderLocation: 3, offset: 48, format: 'float32x4' },
  ],
};

const WGSL: string = /* wgsl */ `
${FrameFogStruct.wgsl}
${LineSetStruct.wgsl}
${bindingsWgsl(0, FRAME_BINDINGS)}
${bindingsWgsl(1, LINE_SET_GROUP)}
${VIEW_WGSL}
${FOG_WGSL}
${DISPLAY_SURFACE_WGSL}

// Round dots (points, and a strip's joins); square ones otherwise. Segments ignore it.
override ROUND: bool = true;
override FOG: bool = false;
override DISPLAY_COLOR: bool = false;

struct VsOut {
  @builtin(position) clip: vec4f,
  @location(0) color: vec4f,
  // Internal pixels from the mark's centre (a point) or centre line (a segment, in x; y is 0): a screen quantity,
  // interpolated linearly on screen (a segment's ends can be at very different depths).
  @location(1) @interpolate(linear) offset: vec2f,
  // Half the mark's size in internal pixels.
  @location(2) @interpolate(flat) half: f32,
};

// Corner k of a quad drawn as a 4-vertex strip: (−1, −1), (1, −1), (−1, 1), (1, 1).
fn quadCorner(k: u32) -> vec2f {
  return vec2f(select(-1.0, 1.0, (k & 1u) != 0u), select(-1.0, 1.0, (k & 2u) != 0u));
}

// Half the mark's size in internal pixels, and half the quad drawn for it: half a pixel more, for the edge's coverage.
fn halfSize() -> f32 {
  return lineSet.size.x * frame.exposure.w * 0.5;
}

// From internal pixels to clip space units (× w): the viewport spans output × scale pixels over 2 units.
fn pixelsToClip() -> vec2f {
  return 2.0 * frame.output.zw / frame.exposure.w;
}

// Outside every view volume: a vertex of a mark that is not drawn.
const NOWHERE = vec4f(0.0, 0.0, -1.0, 1.0);

@vertex
fn vs_point(@builtin(vertex_index) k: u32, @location(0) position: vec4f, @location(1) color: vec4f) -> VsOut {
  var out: VsOut;
  let c = quadCorner(k);
  var clip = frame.viewProj * (lineSet.world * vec4f(position.xyz, 1.0));
  let inside = clip.w > 0.0 && clip.z <= clip.w && clip.z >= 0.0;
  let half = halfSize();
  let reach = half + 0.5;
  clip = vec4f(clip.xy + c * reach * pixelsToClip() * clip.w, clip.zw);
  out.clip = select(NOWHERE, clip, inside);
  out.color = color;
  out.offset = c * reach;
  out.half = half;
  return out;
}

@vertex
fn vs_segment(
  @builtin(vertex_index) k: u32,
  @location(0) a: vec4f, @location(1) b: vec4f, @location(2) colorA: vec4f, @location(3) colorB: vec4f,
) -> VsOut {
  var out: VsOut;
  var p0 = frame.viewProj * (lineSet.world * vec4f(a.xyz, 1.0));
  var p1 = frame.viewProj * (lineSet.world * vec4f(b.xyz, 1.0));
  var c0 = colorA;
  var c1 = colorB;
  // Clip against the near plane (w − z ≥ 0) and the far plane (z ≥ 0), interpolating colour with the position.
  var visible = true;
  for (var plane = 0u; plane < 2u; plane++) {
    let d0 = select(p0.z, p0.w - p0.z, plane == 0u);
    let d1 = select(p1.z, p1.w - p1.z, plane == 0u);
    if (d0 < 0.0 && d1 < 0.0) {
      visible = false;
    } else if (d0 < 0.0) {
      let t = d0 / (d0 - d1);
      p0 = mix(p0, p1, t);
      c0 = mix(c0, c1, t);
    } else if (d1 < 0.0) {
      let t = d1 / (d1 - d0);
      p1 = mix(p1, p0, t);
      c1 = mix(c1, c0, t);
    }
  }
  // The segment's direction on screen, in output pixels (the half-size factor cancels in the normalisation).
  let s0 = p0.xy / p0.w * frame.output.xy;
  let s1 = p1.xy / p1.w * frame.output.xy;
  let along = s1 - s0;
  let len = length(along);
  let dir = select(vec2f(1.0, 0.0), along / len, len > 1e-6);
  let c = quadCorner(k);
  let end = c.y > 0.0;
  let half = halfSize();
  let reach = half + 0.5;
  var p = select(p0, p1, end);
  p = vec4f(p.xy + vec2f(-dir.y, dir.x) * c.x * reach * pixelsToClip() * p.w, p.zw);
  out.clip = select(NOWHERE, p, visible);
  out.color = select(c0, c1, end);
  out.offset = vec2f(c.x * reach, 0.0);
  out.half = half;
  return out;
}

// The share of a pixel centred x internal pixels from the middle of a band 'half' pixels either side that the band
// covers: the overlap of [x − ½, x + ½] with [−half, half].
fn band(x: f32, half: f32) -> f32 {
  let d = abs(x);
  return clamp(min(d + 0.5, half) - max(d - 0.5, -half), 0.0, 1.0);
}

@fragment
fn fs_line(in: VsOut) -> @location(0) vec4f {
  // A round dot: its disc's edge, one pixel soft; a square one and a segment: the band across, and down for a square.
  var cover: f32;
  if (ROUND) {
    cover = clamp(in.half + 0.5 - length(in.offset), 0.0, 1.0) * min(2.0 * in.half, 1.0);
  } else {
    cover = band(in.offset.x, in.half) * select(band(in.offset.y, in.half), 1.0, in.offset.y == 0.0);
  }
  if (cover <= 0.0) { discard; }
  var rgb = in.color.rgb;
  if (DISPLAY_COLOR) {
    rgb = displaySurface(rgb);
    if (FOG) { rgb = mix(rgb, frame.fog.rgb, fogFactor(in.clip)); }
  }
  let a = max(in.color.a, 0.0) * cover;
  var c = vec4f(rgb * a, a);
  if (FOG && !DISPLAY_COLOR) { c = applyFog(c, in.clip); }
  return c;
}
`;

export default WGSL;
