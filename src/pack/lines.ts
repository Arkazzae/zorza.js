// Points and lines from glTF primitives (modes 0 to 3) for a pack's line sets (TocLines; drawn by
// src/render/line-pass.ts, picked by src/scene/primitive-picking.ts): what the packer kept apart from triangle meshes.
// Positions are baked into model space with the node's transform, as static geometry is; COLOR_0 is kept as linear
// RGBA. POINTS becomes a point set, LINES a segment list, LINE_STRIP a strip, and LINE_LOOP a strip closed by its
// first vertex again. A set keeps the primitive's own vertices and indices, so its ordinals are the file's: point k,
// segment k (indices 2k and 2k + 1), strip segment k (indices k and k + 1).

import type { PrimitiveKind } from '../render/lines.ts';
import { GlbError, chargeBytes, readFloatAccessor, readUintAccessor, type Glb } from './glb.ts';
import { transformPoint, type Mat4 } from './math.ts';

/** glTF primitive modes the line path takes. */
export const LINE_MODES: readonly number[] = [0, 1, 2, 3];

export interface SourceLines {
  name: string;
  readonly kind: PrimitiveKind;
  /** Model space x, y, z per vertex. */
  readonly positions: Float32Array;
  /** Linear r, g, b, a per vertex, or null. */
  readonly colors: Float32Array | null;
  /** Vertex indices, or null for the vertices in order. */
  readonly indices: Uint32Array | null;
}

/**
 * The points or lines of primitive `primIndex` of mesh `meshIndex`, positions moved by `world` (null: as they are).
 * Returns null, with a warning, for one that draws nothing.
 */
export function extractLines(
  glb: Glb, meshIndex: number, primIndex: number, name: string, world: Mat4 | null, warn: (m: string) => void,
): SourceLines | null {
  const prim = glb.json.meshes[meshIndex].primitives[primIndex];
  const where = `meshes[${meshIndex}].primitives[${primIndex}] ('${name}')`;
  const fail = (m: string): never => { throw new GlbError(`${glb.file}: ${where} ${m}`); };
  const mode = prim.mode;
  if (prim.extensions?.KHR_draco_mesh_compression !== undefined) {
    fail(`uses KHR_draco_mesh_compression with mode ${mode}; the extension allows TRIANGLES (4) and TRIANGLE_STRIP (5)`);
  }
  const attrs = prim.attributes;
  if (typeof attrs !== 'object' || attrs === null || attrs.POSITION === undefined) {
    warn(`${glb.file}: ${where} has no POSITION; skipped`);
    return null;
  }
  for (const key of Object.keys(attrs)) {
    if (key !== 'POSITION' && key !== 'COLOR_0') warn(`${glb.file}: ${where} attribute ${key} is ignored (points and lines keep POSITION and COLOR_0)`);
  }
  const pos = readFloatAccessor(glb, attrs.POSITION, `${where} POSITION`, ['VEC3']);
  // Placed positions, colours, and an index list that closes a loop or numbers the vertices.
  chargeBytes(glb, pos.count * (12 + (attrs.COLOR_0 !== undefined ? 16 : 0) + 8), `placing the points or lines of ${where}`);
  const count = pos.count, positions = new Float32Array(count * 3), p = [0, 0, 0];
  for (let v = 0; v < count; v++) {
    const x = pos.data[v * 3], y = pos.data[v * 3 + 1], z = pos.data[v * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) fail(`POSITION has a non-finite value at vertex ${v}`);
    if (world === null) positions.set([x, y, z], v * 3);
    else {
      transformPoint(world, x, y, z, p);
      positions.set(p, v * 3);
    }
  }
  let colors: Float32Array | null = null;
  if (attrs.COLOR_0 !== undefined) {
    const acc = glb.json.accessors?.[attrs.COLOR_0];
    const a = readFloatAccessor(glb, attrs.COLOR_0, `${where} COLOR_0`, ['VEC3', 'VEC4']);
    const ct = acc.componentType;
    if (!(ct === 5126 || ((ct === 5121 || ct === 5123) && acc.normalized === true))) {
      fail(`COLOR_0 has componentType ${ct}${acc.normalized ? ' normalized' : ''}; glTF allows float or normalized unsigned byte or short`);
    }
    if (a.count !== count) fail(`COLOR_0 has ${a.count} elements but POSITION has ${count}`);
    colors = new Float32Array(count * 4);
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < 4; c++) {
        const x = c < a.components ? a.data[v * a.components + c] : 1;
        if (!(x >= 0 && x < Infinity)) fail(`COLOR_0 has a value that is negative or not finite at vertex ${v}`);
        colors[v * 4 + c] = x;
      }
    }
  }
  let indices: Uint32Array | null = null;
  if (prim.indices !== undefined) {
    indices = readUintAccessor(glb, prim.indices, `${where} indices`, ['SCALAR']).data;
    for (let i = 0; i < indices.length; i++) if (indices[i] >= count) fail(`index ${indices[i]} at ${i} is out of range (${count} vertices)`);
  }
  const entries = indices === null ? count : indices.length;
  let kind: PrimitiveKind;
  if (mode === 0) kind = 'points';
  else if (mode === 1) {
    kind = 'segments';
    if (entries % 2 !== 0) {
      warn(`${glb.file}: ${where} is a segment list of ${entries} vertices; the last one, which pairs with none, is dropped`);
      indices = (indices ?? sequence(count)).subarray(0, entries - 1);
    }
  } else {
    kind = 'strip';
    // A loop: back to its first vertex.
    if (mode === 2 && entries > 1) {
      const order = indices ?? sequence(count), closed = new Uint32Array(entries + 1);
      closed.set(order);
      closed[entries] = order[0];
      indices = closed;
    }
  }
  const drawn = indices === null ? count : indices.length;
  if (drawn === 0 || (kind === 'segments' && drawn < 2) || (kind === 'strip' && drawn < 2)) {
    warn(`${glb.file}: ${where} draws nothing (${drawn} vertices); skipped`);
    return null;
  }
  return { name, kind, positions, colors, indices };
}

function sequence(n: number): Uint32Array {
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}
