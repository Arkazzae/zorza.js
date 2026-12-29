// Vertex inputs of the WebGL 2 renderer, from the same tables as the WebGPU vertex buffers (vertex-layout.ts):
// the GLSL declarations of the forward programs and the attribute pointers of a layout.
//
// WebGL 2 has no base vertex: the arena packs the meshes of a layout into one buffer (an editable scene's added ones
// into pages past it, arena-pages.ts), and an indexed draw counts its indices from the vertex the attribute pointers
// start at. So the pointers are set per geometry row, at baseVertex × stride (bindRow); rows of one mesh share it, so
// a list of one mesh's draws sets them once.

import { fail } from '../../core/assert.ts';
import type { VertexLayoutName } from '../../scene-contract/content-types.ts';
import { SECONDARY_UV_STRIDE, vertexBufferLayout } from '../vertex-layout.ts';
import { SECONDARY_UV_LOCATION } from '../../../shaders/gl/forward-units.glsl.ts';
import type { GlRenderScene } from './scene.ts';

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

/**
 * Points the bound vertex array's attributes at `baseVertex` of vertex slot `slot` (GeometryTable.vertexSlot: page × 2 +
 * layout), and its secondary UV attribute at the same vertex of the layout's secondary stream when there is one.
 */
function pointVao(scene: GlRenderScene, gl: WebGL2RenderingContext, layouts: readonly GlVertexLayout[], slot: number, baseVertex: number, stream: number): void {
  const layout = slot & 1;
  gl.bindBuffer(gl.ARRAY_BUFFER, scene.vertexPages[slot]!.handle);
  pointAttributes(gl, layouts[layout], baseVertex);
  const secondary = scene.arena.vertexBuffers[2 + layout];
  if (secondary) {
    gl.bindBuffer(gl.ARRAY_BUFFER, secondary.handle);
    gl.vertexAttribPointer(SECONDARY_UV_LOCATION, 2, gl.FLOAT, false, SECONDARY_UV_STRIDE, baseVertex * SECONDARY_UV_STRIDE);
  }
  // A hook's attributes, from its stream beside that page (hook-streams.ts), at the same base vertex as the mesh's.
  const hook = stream > 0 ? scene.hookStreams[stream - 1] : null;
  const buffer = hook?.buffers[slot] ?? null;
  if (hook !== null && buffer !== null) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.handle);
    const stride = hook.def.attributeStride;
    for (const a of hook.def.attributes) gl.vertexAttribPointer(a.location, a.size, a.glType, a.unorm, stride, baseVertex * stride + a.offset * 4);
  }
}

/**
 * Binds the vertex array that draws geometry row `geo` with hook stream `stream` (0: none) and returns its index; the
 * array `bound` now is not bound again. One array serves a stream, layout and index format. WebGL 2 has no base vertex,
 * so its attributes are pointed at the row's first vertex; a row on another page of an editable scene points them, and
 * the element buffer, at that page's buffers. Allocation-free once the array is made.
 */
export function bindRow(scene: GlRenderScene, gl: WebGL2RenderingContext, layouts: readonly GlVertexLayout[], geo: number, stream: number, bound = -1): number {
  const g = scene.arena.geometry, layout = g.layout[geo], format = g.indexFormat[geo], k = (stream * 2 + layout) * 2 + format;
  const at = scene.vaoAt, o = 3 * k;
  if (k !== bound) {
    let vao = scene.vaos[k];
    if (vao !== null) gl.bindVertexArray(vao);
    else {
      // Made pointing nowhere: the row below points it, and no page 0 buffer is assumed.
      vao = gl.createVertexArray() ?? fail('WebGL could not create a vertex array (context lost?)');
      gl.bindVertexArray(vao);
      enableAttributes(gl, layouts[layout]);
      if (scene.arena.vertexBuffers[2 + layout]) gl.enableVertexAttribArray(SECONDARY_UV_LOCATION);
      if (stream > 0) for (const a of scene.hookStreams[stream - 1].def.attributes) gl.enableVertexAttribArray(a.location);
      scene.vaos[k] = vao;
      at.fill(-1, o, o + 3);
    }
  }
  const vertex = g.vertexSlot[geo], index = g.indexSlot[geo], base = g.baseVertex[geo];
  if (at[o + 2] !== index) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, scene.arena.indexBuffers[at[o + 2] = index]!.handle);
  if (at[o] !== base || at[o + 1] !== vertex) pointVao(scene, gl, layouts, at[o + 1] = vertex, at[o] = base, stream);
  return k;
}
