// Decoder for Draco-compressed glTF primitives (KHR_draco_mesh_compression),
// written from the Draco bitstream specification, version 2.2, and the
// Khronos extension text. It runs in the packer only: glb.ts hands a decoded
// primitive's indices and attributes to the accessors that name them, as if
// the file had stored them uncompressed.
//
// Layout: this file reads the header and metadata and returns the mesh;
// draco-entropy.ts holds the byte, bit and rANS decoders,
// draco-connectivity.ts the sequential and EdgeBreaker connectivity,
// draco-attributes.ts the seams, points, traversals and dequantisation, and
// draco-prediction.ts the prediction schemes and transforms.
//
// Accepted: triangular meshes (encoder_type 1) of bitstream version 2.2, with
// sequential or EdgeBreaker connectivity (standard and valence traversals),
// depth-first and prediction-degree attribute traversals, the difference,
// parallelogram, constrained multi-parallelogram, texture coordinate and
// geometric normal predictions, the wrap and normal octahedron canonicalized
// transforms, generic (32-bit float), integer, quantized and normal
// attributes, tagged and raw symbols, and metadata, which is skipped. Refused
// with a message: point clouds, other versions, header flags other than
// metadata, the predictive EdgeBreaker traversal (type 1, named but not
// defined), mesh predictions over sequential connectivity, and what the
// specification names without a decoding process (prediction NONE, values
// stored uncompressed, generic attributes of types other than float32).
//
// Every input is untrusted. The header's triangle and point counts must equal
// what the accessors say before anything is allocated, every other count is
// checked against them or against the bytes left, every read is bounded, the
// metadata is walked without recursion to a fixed depth, and walks around
// vertices stop on a cycle and share a step limit. Every array the decoder
// allocates, output and working memory alike, goes through one meter
// (draco-entropy.ts) that charges its bytes to the file's budget before it
// exists; growing lists double, each larger array charged first. Every loop
// whose length the stream gives is charged to the budget in steps before it
// runs, and walks, whose lengths it does not give, in blocks as they go.
//
// Details the specification leaves open or gets wrong, and how each was
// settled. "Vectors" are the black-box reference streams of
// test/pack/draco-vectors.ts, made with the public draco3d npm package, version
// 1.5.9, through its exported encoder and decoder only (its source was not
// read); "the census" is a wider scratch run of 89 streams of the same kind
// and 100 more on axes the vectors hold fixed (attribute order and types,
// unequal encoding and decoding speeds, no value deduplication, a second UV
// set, tangents), every one of which this decoder reproduces bit for bit.
//  1. Order and layout follow the specification's pseudocode wherever the
//     vectors agree with it, which is everywhere the notes below do not name.
//  2. f[n] and ReadBits: the text says bits are read "from high to low order".
//     The vectors read the other way: the first bit of a byte is its least
//     significant one, and an n-bit value is assembled from its least
//     significant bit up. Every standard EdgeBreaker symbol buffer, topology
//     split edge bit and tagged value decodes only this way.
//  3. DecodeTaggedSymbols calls ResetBitReader after every value; the vectors
//     store the raw bits of all values as one run after the rANS data, padded
//     to a byte once, after the last value. 65 census streams use tagged
//     symbols, of one, two and three components.
//  4. EdgeBreakerAttributeTraverser_ProcessCorner has lost the line
//     `if (IsFaceVisited(right_face_id)) {` before its last if/else, as its
//     unbalanced braces show; it is restored as in
//     EdgeBreakerTraverser_ProcessCorner. Settled by the vectors with
//     per-corner attribute decoders.
//  5. DecodePortableAttributes and TransformAttributesToOriginalFormat loop
//     over att_dec_num_attributes.back(); read as the current decoder's count.
//     No encoder setting gives decoders of different sizes, so a vector was
//     made by hand: box sequential with its one decoder split into decoders
//     of 2 and 1 attributes, which the reference decodes to the unsplit
//     output and which only the current decoder's count reads.
//  6. att_dec_data_type values are not listed. The vectors give 1 int8,
//     2 uint8, 3 int16, 4 uint16, 5 int32, 6 uint32 and 9 float32, each in a
//     vector (int8 and uint32 in typed speed 5); other values are refused for
//     the integer, quantized and normal encoders.
//  7. IsOnPositionBoundary indexes seam list −1 for decoder 0. For decoder 0 a
//     vertex is on the boundary when it has no corner or when swinging left
//     from its corner leaves the mesh (UpdateVertexToCornerMap has made that
//     corner its left-most). Settled by the vectors with open boundaries
//     (holed grid, scatter, degenerate, non-manifold).
//  8. Vertex ids that S symbols emptied. With attribute seams (two or more
//     attribute decoders) points are numbered over the vertex ids in order,
//     skipping the empty ones, as Attribute_AssignPointsToCorners says. With
//     one decoder the reference numbers them otherwise: each emptied id, in
//     the order of the merges, takes the highest id still in use above it,
//     and points follow the ids. Every single-decoder census stream with
//     split symbols decodes only this way.
//  9. The pseudocode's quadratic steps are replaced by equivalents: ReplaceVerts
//     by a union-find over vertex ids, IsVertexOnAttributeSeam's list scan by a
//     flag per vertex, the topology_split_id scan by a map. Every vector with
//     split symbols and topology splits checks that the results are the same.
// 10. Attribute_AssignPointsToCorners, for a vertex not on a hole, looks for
//     the first corner of another attribute vertex starting from
//     vertex_corners_[v]; the reference starts one swing to the right of it.
//     15 census streams (box, cylinder, icosahedron, torus knot and skinned
//     cylinder at speeds 0, 2 and 5) number points differently with the text's
//     start and all match with this one.
// 11. DequantizeFloat (|v| times 1/max, the sign put back, times the range)
//     differs in the last bit from the reference. The reference's values are
//     float32(float32(v × float32(range / max)) + min), which matched all 20,270
//     quantized values of a census sample and every vector.
// 12. OctaherdalCoordsToUnitVector gives the reference's directions but not
//     its bits. The arithmetic that matches all 6,136 normals of a census
//     sample and every vector, in float32: s and t times float32(1 / maxValue),
//     y = 2s − 1, z = 2t − 1, x = 1 − |y| − |z|, a negative x folded into y
//     and z, then each times float32(1 / sqrt(x² + y² + z²)).
// 13. SEQUENTIAL_ATTRIBUTE_ENCODER_GENERIC (0) has a constant but no syntax.
//     The vectors store its values as they are, little-endian float32, entries
//     times components in entry order, with no prediction, transform or
//     compression bytes before them. Only float32 is read so: the encoder
//     uses the integer encoder for every integer type.
// 14. GetNumComponents gives 2 for a normal only under the difference
//     prediction; the geometric normal prediction's values are two octahedral
//     coordinates as well (its own pseudocode indexes data_id * 2). 2 for every
//     scheme; settled by the geometric normal vectors.
// 15. TransformAttributesToOriginalFormat_Normal reads
//     pred_trasnform_normal_max_q_val, which only the octahedron transform
//     stores; the quantization bits DecodeDataNeededByPortableTransforms reads
//     for every normal are used instead. The encoder writes the two in
//     agreement, so a vector was changed by hand (box sequential, normal bits
//     8: the bits set to 8 under a transform made for 10); the reference
//     follows the bits, and so does this decoder.
// 16. Sequential connectivity builds no corner table, so the mesh prediction
//     schemes are refused there; the encoder only writes the difference
//     prediction with it.
// 17. A read past the start of a binary rANS buffer (RabsDescRead has no
//     guard) and an rANS state at or past base × 256 fail; valid streams
//     never do either. A decoder's data id must name one of the
//     num_attribute_data seam buffers or be 255 (note 18), every seam buffer
//     must be followed by a decoder, and every decoder must have attributes:
//     the encoder writes nothing else, and an empty decoder or an unused
//     buffer would cost arrays per corner for nothing. Bytes after the last
//     attribute are ignored.
// 18. att_dec_data_id, which the text parses but never uses, names the
//     attribute seams a decoder follows (255: the positions' connectivity).
//     The text assumes decoder i follows seams i − 1, which holds only when
//     the positions' decoder comes first. The encoder orders decoders by when
//     their attributes were added: from speed 4 up every one, below that the
//     ones the positions' predictions need after the positions, so a colour
//     added before POSITION decodes first at every speed. Each decoder
//     follows the seams its data id names, a decoder with 255 traverses as
//     the positions' decoder does, and Attribute_AssignPointsToCorners walks
//     the decoders with seams in the order of their data ids (the text's
//     loop over attribute data), not of the decoders. Settled by vectors
//     (reordered speed 5, creased positions last speed 2 and 5; creased
//     speed 2 has normals on seam set 1 predicted across their own seams)
//     and a scratch sweep of 144 attribute orders at speeds 0, 2, 3 and 5.
// 19. The texture coordinate and normal predictions read "the positions",
//     which the text writes as attribute 0 of decoder 0
//     (seq_int_att_dec_original_values[0][0], indices_map_[0]). They are the
//     first attribute of type POSITION, through its own decoder's point map,
//     wherever that decoder sits; their integers come from the quantized or
//     the integer encoder (int16 positions). Settled by vectors (integer
//     speed 2, creased positions last speed 2).
// 20. The texture coordinate prediction's IntSqrt(cx_norm2 · pn_norm2): the
//     reference forms the product in uint64, wrapping past 2^64, and roots
//     the wrapped value. Both arithmetic paths share that root, so they agree
//     by construction. Settled by vectors: giant speed 2 (24 predictions past
//     2^64 with every value under 2^15) and sphere 20-bit speed 0 (217 on the
//     64-bit path).
// 21. How many triangles the bytes of a stream can hold, checked before the
//     arrays they size exist: uncompressed sequential indices take their
//     width each, a standard EdgeBreaker symbol at least one bit, a topology
//     split two bytes, and an EdgeBreaker mesh has at most two triangles per
//     symbol plus one per split. Valence EdgeBreaker symbols, compressed
//     sequential indices and every rANS-coded value have no such bound: a
//     one-symbol table codes any count of them at no cost, and the reference
//     decodes 1,000,000 separate triangles with an int16 POSITION from a
//     785-byte valence stream. Those decodes are bounded by the file's
//     budget, charged before each array exists. Valence context counters may
//     hold more symbols than the mesh reads (the reference accepts that), but
//     no context more than the mesh has.
//
// Features the encoder never wrote, so covered by reading the specification
// only: sequential compressed indices (connectivity_method 0) and 32-bit
// uncompressed indices (2^21 points or more; 21-bit varint indices, past
// 65,535 points, were checked in the census but are too large for a vector),
// and the prediction-degree traversal of an attribute decoder after the
// first (121 pairs of encoding and decoding speeds never gave one).

import { DracoReader } from './draco-entropy.ts';
import type { DracoBudget, Fail } from './draco-entropy.ts';
import {
  MESH_EDGEBREAKER_ENCODING, MESH_SEQUENTIAL_ENCODING, decodeEdgebreakerConnectivity, decodeSequentialConnectivity,
} from './draco-connectivity.ts';
import type { DracoLimits } from './draco-connectivity.ts';
import { decodeAttributes } from './draco-attributes.ts';
import type { DracoAttribute } from './draco-attributes.ts';

export type { DracoLimits } from './draco-connectivity.ts';
export type { DracoAttribute } from './draco-attributes.ts';
export type { DracoBudget } from './draco-entropy.ts';
export { DT_FLOAT32, DT_INT16, DT_INT32, DT_INT8, DT_UINT16, DT_UINT32, DT_UINT8 } from './draco-attributes.ts';

/** A decoded primitive: triangles over points, and each attribute's value per point. */
export interface DracoMesh {
  /** Point indices, three per triangle, in the order the stream decodes them. */
  indices: Uint32Array;
  points: number;
  attributes: DracoAttribute[];
  /** The bitstream features the stream used, by name (sequential, valence edgebreaker, parallelogram prediction, …). */
  features: Set<string>;
}

const MAJOR = 2;
const MINOR = 2;
const TRIANGULAR_MESH = 1;
const POINT_CLOUD = 0;
const METADATA_FLAG_MASK = 0x8000;
/** Sub-metadata nests no deeper than this. */
const MAX_METADATA_DEPTH = 32;

/**
 * Decodes one Draco stream into a mesh of `limits.faces` triangles and `limits.points` points, or fails through
 * `fail` (which must not return). `budget` is charged with every array's size before it is allocated, and with
 * the steps of every loop the stream sizes before it runs.
 */
export function decodeDraco(data: Uint8Array, limits: DracoLimits, fail: Fail, budget: DracoBudget): DracoMesh {
  const r = new DracoReader(data, fail, 0, data.length, new Set(), budget);
  const features = r.features;
  const magic = r.bytes(5, 'the header');
  if (String.fromCharCode(...magic) !== 'DRACO') fail('does not start with DRACO');
  const major = r.u8('the version'), minor = r.u8('the version');
  if (major !== MAJOR || minor !== MINOR) fail(`is bitstream version ${major}.${minor}; KHR_draco_mesh_compression uses version 2.2`);
  const encoderType = r.u8('the encoder type');
  if (encoderType === POINT_CLOUD) fail('is a point cloud; KHR_draco_mesh_compression holds triangle meshes');
  if (encoderType !== TRIANGULAR_MESH) fail(`has encoder type ${encoderType}; the specification defines 0 (point cloud) and 1 (triangular mesh)`);
  const method = r.u8('the encoder method');
  if (method !== MESH_SEQUENTIAL_ENCODING && method !== MESH_EDGEBREAKER_ENCODING) {
    fail(`has encoder method ${method}; the specification defines 0 (sequential) and 1 (EdgeBreaker)`);
  }
  const flags = r.u16('the header flags');
  if ((flags & ~METADATA_FLAG_MASK) !== 0) fail(`has header flags 0x${flags.toString(16)}; the specification defines only the metadata flag 0x8000`);
  if (flags & METADATA_FLAG_MASK) {
    features.add('metadata');
    skipMetadata(r);
  }
  const conn = method === MESH_SEQUENTIAL_ENCODING ? decodeSequentialConnectivity(r, limits) : decodeEdgebreakerConnectivity(r, limits);
  const { attributes, cornerPoint } = decodeAttributes(r, conn, limits.points);
  const corners = conn.faces * 3;
  const indices = r.meter.u32(corners, 'indices');
  r.meter.steps(corners, 'indices');
  for (let c = 0; c < corners; c++) indices[c] = cornerPoint[c];
  return { indices, points: limits.points, attributes, features };
}

/** DecodeMetadata, read and dropped: each attribute's metadata after its id, then the file's. */
function skipMetadata(r: DracoReader): void {
  const count = r.varU32('num_att_metadata');
  for (let i = 0; i < count; i++) {
    r.varU32('att_metadata_id');
    skipElement(r);
  }
  skipElement(r);
}

/** DecodeMetadataElement with an explicit stack: each frame is an element whose sub-metadata are still to read. */
function skipElement(r: DracoReader): void {
  const stack: { depth: number; left: number }[] = [];
  const open = (d: number): void => {
    if (d > MAX_METADATA_DEPTH) r.fail(`metadata nests deeper than ${MAX_METADATA_DEPTH} levels`);
    const entries = r.varU32('a metadata entry count');
    for (let e = 0; e < entries; e++) {
      r.bytes(r.u8('a metadata key size'), 'a metadata key');
      r.bytes(r.u8('a metadata value size'), 'a metadata value');
    }
    stack.push({ depth: d, left: r.varU32('a sub-metadata count') });
  };
  open(0);
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.left === 0) {
      stack.pop();
      continue;
    }
    top.left--;
    r.bytes(r.u8('a sub-metadata key size'), 'a sub-metadata key');
    open(top.depth + 1);
  }
}
