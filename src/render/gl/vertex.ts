// Vertex inputs of the WebGL 2 renderer, from the same tables as the WebGPU vertex buffers (vertex-layout.ts):
// the GLSL declarations of the forward programs and the attribute pointers of a layout.
//
// WebGL 2 has no base vertex: the arena packs every mesh of a layout into one buffer, and an indexed draw counts
// its indices from the vertex the attribute pointers start at. So the pointers are set per geometry row, at
// baseVertex × stride (pointAttributes); rows of one mesh share it, so a list of one mesh's draws sets them once.

import { fail } from '../../core/assert.ts';
import type { VertexLayoutName } from '../content-types.ts';
import { vertexBufferLayout } from '../vertex-layout.ts';

/** GLSL names of the vertex inputs by shader location (the WGSL StaticIn and SkinnedIn fields). */
const NAMES = ['a_position', 'a_normalTangent', 'a_uv', 'a_joints', 'a_weights'];

interface AttributeFormat {
  readonly size: number;
  /** A WebGL type name, resolved on the context (constants come from the context, not the global). */
  readonly type: 'UNSIGNED_SHORT' | 'SHORT' | 'UNSIGNED_BYTE' | 'FLOAT';
  readonly normalized: boolean;
  /** Read with vertexAttribIPointer into an integer input. */
  readonly integer: boolean;
  readonly glsl: string;
}

const FORMATS: Readonly<Record<string, AttributeFormat>> = {
  unorm16x4: { size: 4, type: 'UNSIGNED_SHORT', normalized: true, integer: false, glsl: 'vec4' },
  snorm16x4: { size: 4, type: 'SHORT', normalized: true, integer: false, glsl: 'vec4' },
  uint8x4: { size: 4, type: 'UNSIGNED_BYTE', normalized: false, integer: true, glsl: 'uvec4' },
  unorm8x4: { size: 4, type: 'UNSIGNED_BYTE', normalized: true, integer: false, glsl: 'vec4' },
};

export interface GlAttribute {
  readonly location: number;
  readonly offset: number;
  readonly format: AttributeFormat;
}

export interface GlVertexLayout {
  readonly stride: number;
  readonly attributes: readonly GlAttribute[];
  /** `layout(location = n) in vec4 a_position;` … for the vertex stage. */
  readonly glsl: string;
}

export function glVertexLayout(layout: VertexLayoutName): GlVertexLayout {
  const desc = vertexBufferLayout(layout);
  const attributes = Array.from(desc.attributes, (a): GlAttribute => {
    const format = FORMATS[a.format] ?? fail(`vertex format ${a.format} has no WebGL 2 attribute`);
    return { location: a.shaderLocation, offset: a.offset, format };
  });
  const glsl = attributes.map(a => `layout(location = ${a.location}) in ${a.format.glsl} ${NAMES[a.location]};`).join('\n');
  return { stride: desc.arrayStride, attributes, glsl };
}

/** Enables the layout's attributes on the bound vertex array (once, when it is made). */
export function enableAttributes(gl: WebGL2RenderingContext, layout: GlVertexLayout): void {
  for (const a of layout.attributes) gl.enableVertexAttribArray(a.location);
}

/**
 * Points the bound vertex array's attributes into the bound ARRAY_BUFFER at vertex `baseVertex`. Allocation-free.
 */
export function pointAttributes(gl: WebGL2RenderingContext, layout: GlVertexLayout, baseVertex: number): void {
  const stride = layout.stride, base = baseVertex * stride;
  for (const a of layout.attributes) {
    const f = a.format, type = gl[f.type];
    if (f.integer) gl.vertexAttribIPointer(a.location, f.size, type, stride, base + a.offset);
    else gl.vertexAttribPointer(a.location, f.size, type, f.normalized, stride, base + a.offset);
  }
}
