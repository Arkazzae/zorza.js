/**
 * Record layouts of the ray-tracing core (decision G1). The same bytes are read by the TypeScript traversal here and
 * will be read by the WGSL traversal of 0.9.0, so every record is a whole number of `vec4` and every integer lives in
 * a fourth component.
 *
 * Node, 32 B, two vec4. One layout serves bottom trees (leaves hold triangles) and the top tree (leaves hold one
 * instance each).
 *
 * | word | vec4 | field       | type | meaning                                                                    |
 * | ---- | ---- | ----------- | ---- | -------------------------------------------------------------------------- |
 * | 0-2  | 0.xyz | min        | f32  | box minimum, padded and rounded down (see PADDING)                         |
 * | 3    | 0.w  | first       | u32  | interior: index of the first child, the second is first + 1                 |
 * |      |      |             |      | bottom leaf: index of the first triangle record; top leaf: instance index   |
 * | 4-6  | 1.xyz | max        | f32  | box maximum, padded and rounded up                                         |
 * | 7    | 1.w  | count       | u32  | 0 for an interior node; triangles in a bottom leaf (1-8); 1 in a top leaf   |
 *
 * Triangle, 48 B, three vec4: one vertex and two edges, the form the Möller-Trumbore test reads directly.
 *
 * | word | vec4 | field       | type | meaning                                                                    |
 * | ---- | ---- | ----------- | ---- | -------------------------------------------------------------------------- |
 * | 0-2  | 0.xyz | v0         | f32  | first vertex, the input vertex rounded to nearest                           |
 * | 3    | 0.w  | mesh        | u32  | index of the mesh in the scene that owns this record                        |
 * | 4-6  | 1.xyz | e1         | f32  | v1 − v0, both rounded to f32 first, the difference rounded to nearest       |
 * | 7    | 1.w  | triangle    | u32  | index of the triangle in the source index list (normals and UVs key on it)  |
 * | 8-10 | 2.xyz | e2         | f32  | v2 − v0, as e1                                                              |
 * | 11   | 2.w  | flags       | u32  | bit 0: DOUBLE_SIDED from the build options; bits 1-31 are zero              |
 *
 * The words are integers stored as the bits of the f32 slot, never converted to float. TypeScript writes and reads
 * them through a Uint32Array over the same ArrayBuffer as the Float32Array, and never reads a fourth component through
 * the Float32Array: an integer below 2^23 is a subnormal float, which a GPU may flush to zero, and copying a NaN
 * pattern through a JS number may change its bits. WGSL binds the same buffer as `array<vec4<u32>>`, reads the words
 * directly and recovers coordinates with `bitcast<f32>`. Every word stays below 0x7F800000 (indices are below 2^31),
 * so no word is an infinity or NaN pattern either.
 *
 * Instance, held by the TypeScript scene in doubles (24 numbers) and exported for WGSL as 64 B, four vec4:
 * rows (m00 m01 m02 px), (m10 m11 m12 py), (m20 m21 m22 pz) of the world-to-object map, local = M (world − p),
 * then (root node, mesh, flags, 0) as u32. Flag bit 0: M is the identity (translation only); bit 1: the object-to-
 * world map has a negative determinant, so the winding and the reported side flip.
 *
 * Padding. Boxes are computed in double from the triangle records exactly as the test sees them (v0, v0 + e1,
 * v0 + e2), widened by PAD_SCALE times the largest coordinate magnitude of the tree, and rounded outward to f32. The
 * widening covers the rounding of the double-precision triangle test, which can accept a hit a few double ulps outside
 * the exact triangle, so a hit found by testing the triangle never lies outside any box that contains the triangle.
 * The slab test itself is made conservative for the exact f32 box by scaling every far distance by SLAB_FAR (Ize 2013,
 * 1 + 2γ(3) in double).
 */

/** Words per node record (32 B). */
export const NODE_WORDS = 8;
/** Words per triangle record (48 B). */
export const TRIANGLE_WORDS = 12;
/** Doubles per instance in the TypeScript scene: M (9, row-major), p (3), A = M⁻¹ (9, row-major), unused (3). */
export const INSTANCE_DOUBLES = 24;
/** Words per instance in the TypeScript scene: root node, mesh, flags, unused. */
export const INSTANCE_WORDS = 4;

/** Node word offsets. */
export const NODE_FIRST = 3, NODE_COUNT = 7;
/** Triangle word offsets. */
export const TRIANGLE_MESH = 3, TRIANGLE_INDEX = 7, TRIANGLE_FLAGS = 11;
export const DOUBLE_SIDED = 1;
/** Instance flags. */
export const INSTANCE_IDENTITY = 1, INSTANCE_MIRRORED = 2;

/** A leaf holds at most this many triangles; the builder always splits a larger set. */
export const MAX_LEAF = 8;
/**
 * Depth bound of a bottom tree and of the top tree, counted in edges from the root. The builder keeps
 * depth + ⌈log2 ⌈n / leaf⌉⌉ ≤ MAX_DEPTH at every node of n items (see build.ts), so no leaf is deeper.
 */
export const MAX_DEPTH = 32;
/**
 * Traversal stack entries. The traversal pushes one sibling per level it descends and pops before it pushes again at
 * a level it has left, so the stack holds at most one entry per depth of the current node: MAX_DEPTH for the top tree
 * plus MAX_DEPTH for the bottom tree it is in.
 */
export const STACK_SIZE = 2 * MAX_DEPTH;

/** Box widening relative to the largest coordinate magnitude of a tree: 2^-21, four f32 ulps at that magnitude. */
export const PAD_SCALE = 2 ** -21;
/** Ize's factor for the far distance of a slab test in double, 1 + 2γ(3) rounded up: 1 + 4 × 2^-52. */
export const SLAB_FAR = 1 + 4 * 2 ** -52;
/**
 * A direction component smaller than this in magnitude is replaced by it in the box test only, so the reciprocal is
 * finite in double and in f32 (2^80 ≈ 1.2e24), and no slab produces 0 × ∞. The box padding exceeds the sideways drift
 * this allows over any distance a ray in this scene can travel, so no box that holds a hit is culled.
 */
export const TINY_DIRECTION = 2 ** -80;

/**
 * A hit needs |det| > DETERMINANT_NOISE × Σ|e1_i| (|m_i1| + |m_i2|), where m are the six products of the ray
 * direction and e2 that make up d × e2. That sum times 4 double ulps bounds the rounding error of det, so a smaller
 * determinant may be zero in exact arithmetic, and its u, v and t are noise that need not lie in any box of the
 * triangle: a ray running in a face's plane, or a face with no area at f32 precision. Above the threshold the relative
 * error of u, v and t is at most 2^-25, inside the box padding for hits within 8 times the tree's coordinate magnitude;
 * a determinant well above it, which is every non-grazing ray, has errors of a few double ulps. The threshold drops
 * rays within about 1.5e-8 rad of a face's plane.
 */
export const DETERMINANT_NOISE = 2 ** -26;

/** Smallest positive normal f32. Boxes never hold a subnormal, which a GPU may flush to zero. */
const MIN_NORMAL = 2 ** -126;

/**
 * Stores `source[at]` into `f32[i]` rounded toward −∞, skipping subnormals. Takes no double argument, so a call that
 * V8 does not inline boxes nothing.
 */
export function storeDown(source: Float64Array, at: number, f32: Float32Array, u32: Uint32Array, i: number): void {
  const x = source[at];
  f32[i] = x;
  const y = f32[i];
  if (y > x) {
    const bits = u32[i];
    if (y > 0) u32[i] = bits - 1;
    else if (y < 0) u32[i] = bits + 1;
    else f32[i] = -MIN_NORMAL;
  }
  const z = f32[i];
  if (z > 0 && z < MIN_NORMAL) f32[i] = 0;
  else if (z < 0 && z > -MIN_NORMAL) f32[i] = -MIN_NORMAL;
}

/** Stores `source[at]` into `f32[i]` rounded toward +∞, skipping subnormals. */
export function storeUp(source: Float64Array, at: number, f32: Float32Array, u32: Uint32Array, i: number): void {
  const x = source[at];
  f32[i] = x;
  const y = f32[i];
  if (y < x) {
    const bits = u32[i];
    if (y > 0) u32[i] = bits + 1;
    else if (y < 0) u32[i] = bits - 1;
    else f32[i] = MIN_NORMAL;
  }
  const z = f32[i];
  if (z > 0 && z < MIN_NORMAL) f32[i] = MIN_NORMAL;
  else if (z < 0 && z > -MIN_NORMAL) f32[i] = 0;
}
