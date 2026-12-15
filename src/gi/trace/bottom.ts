import { fail } from '../../core/assert.ts';
import { TreeBuilder } from './build.ts';
import {
  DOUBLE_SIDED, MAX_LEAF, NODE_WORDS, PAD_SCALE, storeDown, storeUp,
  TRIANGLE_FLAGS, TRIANGLE_INDEX, TRIANGLE_MESH, TRIANGLE_WORDS,
} from './layout.ts';

/**
 * A bottom tree: node and triangle records of one mesh or proxy in its own space (layouts in layout.ts). Child and
 * triangle indices start at 0; a scene relocates them. Every view is over a plain ArrayBuffer, so the tree can be
 * built in a worker and posted with its two buffers transferred.
 */
export interface BottomTree {
  readonly nodes: Float32Array;
  /** The node words, over the same buffer as `nodes`. */
  readonly nodeWords: Uint32Array;
  readonly nodeCount: number;
  readonly triangles: Float32Array;
  /** The triangle words, over the same buffer as `triangles`. */
  readonly triangleWords: Uint32Array;
  readonly triangleCount: number;
  /** Triangles in the source index list, including the zero-area ones the tree leaves out. */
  readonly sourceTriangles: number;
  /** Depth of the deepest leaf, in edges from the root. Never above MAX_DEPTH. */
  readonly depth: number;
  /** Box widening in the tree's space. */
  readonly pad: number;
}

export interface BottomTreeOptions {
  /** Sets DOUBLE_SIDED in every triangle's flags. The traversal reports the side either way. */
  readonly doubleSided?: boolean;
}

/** Largest coordinate magnitude accepted: edges of two such vertices stay finite in f32. */
const MAX_COORDINATE = 2 ** 126;

/**
 * Builds the bottom tree of an indexed triangle mesh with binned SAH. Pure: no DOM, no Node API, usable in a worker.
 *
 * Vertices are rounded to f32 once; each edge is the difference of two rounded vertices, rounded again, so a
 * triangle's record describes exactly the triangle the traversal tests. A triangle whose edges have an exactly zero
 * cross product in double has no area and no ray can hit it with a nonzero determinant; it is left out, and its
 * source index is simply absent.
 */
export function buildBottomTree(positions: ArrayLike<number>, indices: ArrayLike<number>, options: BottomTreeOptions = {}): BottomTree {
  if (positions.length % 3 !== 0 || indices.length % 3 !== 0) fail('Trace mesh needs xyz positions and whole triangles');
  const vertexCount = positions.length / 3, sourceTriangles = indices.length / 3;
  const rounded = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i++) {
    const value = positions[i];
    if (!(value > -MAX_COORDINATE && value < MAX_COORDINATE)) fail('Trace mesh positions must be finite and below 2^126 in magnitude');
    rounded[i] = value;
  }
  const flags = options.doubleSided === true ? DOUBLE_SIDED : 0;
  // v0, e1, e2 per kept triangle in source order, and the source index of each.
  const records = new Float32Array(sourceTriangles * 9);
  const source = new Uint32Array(sourceTriangles);
  const boxes = new Float32Array(sourceTriangles * 6);
  const boxWords = new Uint32Array(boxes.buffer);
  const corner = new Float64Array(6);
  let kept = 0, largest = 0;
  for (let t = 0; t < sourceTriangles; t++) {
    const ia = indices[t * 3], ib = indices[t * 3 + 1], ic = indices[t * 3 + 2];
    if (!(Number.isInteger(ia) && Number.isInteger(ib) && Number.isInteger(ic) && ia >= 0 && ib >= 0 && ic >= 0
      && ia < vertexCount && ib < vertexCount && ic < vertexCount)) fail('Trace mesh index is outside the vertex array');
    const a = ia * 3, b = ib * 3, c = ic * 3, r = kept * 9;
    for (let axis = 0; axis < 3; axis++) {
      records[r + axis] = rounded[a + axis];
      records[r + 3 + axis] = rounded[b + axis] - rounded[a + axis];
      records[r + 6 + axis] = rounded[c + axis] - rounded[a + axis];
    }
    const ux = records[r + 3], uy = records[r + 4], uz = records[r + 5];
    const vx = records[r + 6], vy = records[r + 7], vz = records[r + 8];
    if (uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0) continue;
    // The triangle as the test sees it: v0, v0 + e1, v0 + e2 in double.
    for (let axis = 0; axis < 3; axis++) {
      const v0 = records[r + axis], v1 = v0 + records[r + 3 + axis], v2 = v0 + records[r + 6 + axis];
      const low = Math.min(v0, v1, v2), high = Math.max(v0, v1, v2);
      corner[axis] = low; corner[3 + axis] = high;
      const magnitude = Math.max(-low, high);
      if (magnitude > largest) largest = magnitude;
    }
    const o = kept * 6;
    storeDown(corner, 0, boxes, boxWords, o); storeDown(corner, 1, boxes, boxWords, o + 1); storeDown(corner, 2, boxes, boxWords, o + 2);
    storeUp(corner, 3, boxes, boxWords, o + 3); storeUp(corner, 4, boxes, boxWords, o + 4); storeUp(corner, 5, boxes, boxWords, o + 5);
    source[kept++] = t;
  }
  if (kept === 0) fail('Trace mesh has no triangle with area');
  const pad = largest * PAD_SCALE;
  const builder = new TreeBuilder(kept);
  const nodeBuffer = new Float32Array((2 * kept - 1) * NODE_WORDS);
  const nodeCount = builder.build(boxes, kept, nodeBuffer, new Uint32Array(nodeBuffer.buffer), MAX_LEAF, pad);
  const nodes = nodeBuffer.slice(0, nodeCount * NODE_WORDS);
  const nodeWords = new Uint32Array(nodes.buffer);
  // Leaves hold their range of the builder's order, which is the range of triangle records written below.
  const triangles = new Float32Array(kept * TRIANGLE_WORDS);
  const triangleWords = new Uint32Array(triangles.buffer);
  const order = builder.order;
  for (let i = 0; i < kept; i++) {
    const from = order[i] * 9, to = i * TRIANGLE_WORDS;
    triangles[to] = records[from]; triangles[to + 1] = records[from + 1]; triangles[to + 2] = records[from + 2];
    triangles[to + 4] = records[from + 3]; triangles[to + 5] = records[from + 4]; triangles[to + 6] = records[from + 5];
    triangles[to + 8] = records[from + 6]; triangles[to + 9] = records[from + 7]; triangles[to + 10] = records[from + 8];
    triangleWords[to + TRIANGLE_MESH] = 0;
    triangleWords[to + TRIANGLE_INDEX] = source[order[i]];
    triangleWords[to + TRIANGLE_FLAGS] = flags;
  }
  return {
    nodes, nodeWords, nodeCount, triangles, triangleWords, triangleCount: kept, sourceTriangles, depth: builder.depth, pad,
  };
}
