// 3D points and lines: world-space points, independent segments and connected strips, drawn with a size or width in output
// pixels whatever the internal render scale. This is the CPU side: it checks a description and expands it into the
// instance records the line shader draws (shaders/lines.wgsl.ts), each a quad facing the screen:
//
//   - a point: one record, a square or round dot `size` output pixels across;
//   - a segment: one record, its two ends, a band `size` output pixels wide between them;
//   - a strip: a segment between each vertex of its range and the next, and a round join (a point record) at each
//     vertex inside the strip, so a wide strip has no notch where it turns.
//
// The description is the one point and line picking takes (src/scene/primitive-picking.ts: kind, positions, indices
// or none, a draw range, size in output pixels), so a pick's ordinals are the draw's: point k is the k-th entry of the
// range, segment k the pair (2k, 2k + 1), and a strip's segment k joins entries k and k + 1.

import { fail } from '../core/assert.ts';

/** 'points': each vertex of the range; 'segments': pairs of them; 'strip': each vertex joined to the next. */
export type PrimitiveKind = 'points' | 'segments' | 'strip';

export interface LinesDesc {
  readonly kind: PrimitiveKind;
  /** x, y, z per vertex, in the set's model space. */
  readonly positions: ArrayLike<number>;
  /** Vertex indices of the draw, or null (or absent) for the vertices in order. */
  readonly indices?: ArrayLike<number> | null;
  /** The draw range: its first entry of `indices` (or first vertex), default 0. */
  readonly first?: number;
  /** How many entries of the range (default: all from `first`). */
  readonly count?: number;
  /** Linear RGBA per vertex (four numbers each), multiplied by `color`. */
  readonly colors?: ArrayLike<number> | null;
  /** Linear RGBA of the whole set (default opaque white); alpha below 1 blends. */
  readonly color?: ArrayLike<number>;
  /** Point size or line width in output pixels (default 1). */
  readonly size?: number;
  /** Points: round dots (default) or squares. */
  readonly round?: boolean;
  /** Strips: a round join at each inner vertex (default true; off for translucent strips, whose joins would blend twice). */
  readonly joins?: boolean;
}

/** Floats per point record: x, y, z (model space), 1, then r, g, b, a (linear). */
export const POINT_FLOATS = 8;
/** Floats per segment record: x0, y0, z0, 1, x1, y1, z1, 1, then the colours at each end, r, g, b, a. */
export const SEGMENT_FLOATS = 16;

/** A description expanded into records, and the box of the vertices it draws (model space). */
export interface PackedLines {
  points: Float32Array;
  pointCount: number;
  segments: Float32Array;
  segmentCount: number;
  readonly min: Float64Array;
  readonly max: Float64Array;
}

export function createPackedLines(): PackedLines {
  return { points: new Float32Array(0), pointCount: 0, segments: new Float32Array(0), segmentCount: 0, min: new Float64Array(3), max: new Float64Array(3) };
}

/**
 * Checks `d` and expands it into `out`'s records (growing its arrays when they are too small, reusing them otherwise).
 * Throws an EngineError naming what is wrong; `out` is unchanged then.
 */
export function packLines(d: LinesDesc, out: PackedLines = createPackedLines(), where = 'lines'): PackedLines {
  if (d === null || typeof d !== 'object') fail(`${where}: expected a description of points or lines`);
  const kind = d.kind;
  if (kind !== 'points' && kind !== 'segments' && kind !== 'strip') fail(`${where}: kind must be 'points', 'segments' or 'strip', not ${String(kind)}`);
  const p = d.positions;
  if (p === null || typeof p !== 'object' || typeof p.length !== 'number' || p.length % 3 !== 0) fail(`${where}: positions must hold x, y, z per vertex`);
  const vertices = p.length / 3;
  for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i])) fail(`${where}: positions[${i}] is ${p[i]}, not a finite number`);
  const idx = d.indices ?? null;
  const entries = idx === null ? vertices : idx.length;
  if (idx !== null) {
    for (let i = 0; i < idx.length; i++) {
      const v = idx[i];
      if (!(Number.isInteger(v) && v >= 0 && v < vertices)) fail(`${where}: indices[${i}] is ${v}, not a vertex (there are ${vertices})`);
    }
  }
  const first = d.first ?? 0, count = d.count ?? entries - first;
  if (!(Number.isInteger(first) && first >= 0 && Number.isInteger(count) && count >= 0 && first + count <= entries)) {
    fail(`${where}: the range ${first} + ${count} is not within the ${entries} ${idx === null ? 'vertices' : 'indices'}`);
  }
  if (kind === 'segments' && count % 2 !== 0) fail(`${where}: a segment list takes its vertices in pairs; the range holds ${count}`);
  const colors = d.colors ?? null;
  if (colors !== null && colors.length !== vertices * 4) fail(`${where}: colors must hold r, g, b, a per vertex (${vertices * 4} numbers), not ${colors.length}`);
  const color = d.color ?? WHITE;
  if (color.length !== 4) fail(`${where}: color must be r, g, b, a`);
  for (let c = 0; c < 4; c++) if (!(color[c] >= 0 && color[c] < Infinity)) fail(`${where}: color[${c}] is ${color[c]}, not a finite number of 0 or more`);
  if (colors !== null) for (let i = 0; i < colors.length; i++) if (!(colors[i] >= 0 && colors[i] < Infinity)) fail(`${where}: colors[${i}] is ${colors[i]}, not a finite number of 0 or more`);
  const size = d.size ?? 1;
  if (!(size > 0 && size < Infinity)) fail(`${where}: size ${size} is not a positive number of output pixels`);

  const segments = kind === 'segments' ? count / 2 : kind === 'strip' ? Math.max(0, count - 1) : 0;
  const points = kind === 'points' ? count : kind === 'strip' && d.joins !== false ? Math.max(0, count - 2) : 0;
  if (out.points.length < points * POINT_FLOATS) out.points = new Float32Array(points * POINT_FLOATS);
  if (out.segments.length < segments * SEGMENT_FLOATS) out.segments = new Float32Array(segments * SEGMENT_FLOATS);
  if (kind === 'points') {
    for (let k = 0; k < count; k++) {
      const v = vertexAt(idx, first, k);
      put(out.points, k * POINT_FLOATS, p, v);
      paint(out.points, k * POINT_FLOATS + 4, color, colors, v);
    }
  } else {
    for (let s = 0; s < segments; s++) {
      const a = vertexAt(idx, first, kind === 'segments' ? 2 * s : s), b = vertexAt(idx, first, kind === 'segments' ? 2 * s + 1 : s + 1);
      const o = s * SEGMENT_FLOATS;
      put(out.segments, o, p, a);
      put(out.segments, o + 4, p, b);
      paint(out.segments, o + 8, color, colors, a);
      paint(out.segments, o + 12, color, colors, b);
    }
    for (let k = 0; k < points; k++) {
      const v = vertexAt(idx, first, k + 1);
      put(out.points, k * POINT_FLOATS, p, v);
      paint(out.points, k * POINT_FLOATS + 4, color, colors, v);
    }
  }
  out.pointCount = points;
  out.segmentCount = segments;
  // The box of the vertices drawn, for culling.
  out.min.fill(Infinity);
  out.max.fill(-Infinity);
  for (let k = 0; k < count; k++) {
    const v = vertexAt(idx, first, k);
    for (let c = 0; c < 3; c++) {
      const x = p[v * 3 + c];
      if (x < out.min[c]) out.min[c] = x;
      if (x > out.max[c]) out.max[c] = x;
    }
  }
  return out;
}

const WHITE = [1, 1, 1, 1];

// Module functions rather than closures: a set updated every frame (a guide) must allocate nothing.
const vertexAt = (idx: ArrayLike<number> | null, first: number, k: number): number => (idx === null ? first + k : idx[first + k]);

function put(a: Float32Array, o: number, p: ArrayLike<number>, v: number): void {
  a[o] = p[v * 3]; a[o + 1] = p[v * 3 + 1]; a[o + 2] = p[v * 3 + 2]; a[o + 3] = 1;
}

function paint(a: Float32Array, o: number, color: ArrayLike<number>, colors: ArrayLike<number> | null, v: number): void {
  for (let c = 0; c < 4; c++) a[o + c] = color[c] * (colors === null ? 1 : colors[v * 4 + c]);
}
