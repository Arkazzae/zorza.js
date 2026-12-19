// Attributes of a Draco mesh, written from the Draco bitstream specification
// (version 2.2): "Attributes Decoder", "Boundary Decoder", "EdgeBreaker
// Traversal" (the depth-first traversers), "EdgeBreaker Traversal Prediction
// Degree", "Sequential Integer Attribute Decoder", "Sequential Quantization
// Attribute Decoder" and "Sequential Normal Attribute Decoder". Attribute
// seams, the corner-to-point map, each decoder's traversal order and the
// values through their prediction schemes (draco-prediction.ts), then
// dequantised to what the extension's accessors hold.

import { IntStack, RabsReader, decodeSymbols } from './draco-entropy.ts';
import type { DracoReader, Fail, Meter } from './draco-entropy.ts';
import { MESH_EDGEBREAKER_ENCODING, next, previous } from './draco-connectivity.ts';
import type { Connectivity } from './draco-connectivity.ts';
import {
  PREDICTION_NONE, PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED, SCHEME_NAMES, computeOriginalValues,
  readPredictionData,
} from './draco-prediction.ts';
import type { PredictionMesh } from './draco-prediction.ts';

const MESH_VERTEX_ATTRIBUTE = 0;
const MESH_CORNER_ATTRIBUTE = 1;
const MESH_TRAVERSAL_DEPTH_FIRST = 0;
const MESH_TRAVERSAL_PREDICTION_DEGREE = 1;

export const SEQUENTIAL_ATTRIBUTE_ENCODER_GENERIC = 0;
export const SEQUENTIAL_ATTRIBUTE_ENCODER_INTEGER = 1;
export const SEQUENTIAL_ATTRIBUTE_ENCODER_QUANTIZATION = 2;
export const SEQUENTIAL_ATTRIBUTE_ENCODER_NORMALS = 3;

/** Draco data types (att_dec_data_type), as the encoder writes them (draco.ts, note 6). */
export const DT_INT8 = 1, DT_UINT8 = 2, DT_INT16 = 3, DT_UINT16 = 4, DT_INT32 = 5, DT_UINT32 = 6, DT_FLOAT32 = 9;
const INTEGER_TYPES = [DT_INT8, DT_UINT8, DT_INT16, DT_UINT16, DT_INT32, DT_UINT32];

/** No glTF accessor type has more components (MAT4). */
const MAX_COMPONENTS = 16;
const MAX_PRIORITY = 3;

/** One decoded attribute, by the unique id the extension's `attributes` refer to. */
export interface DracoAttribute {
  uniqueId: number;
  /** att_dec_att_type: 0 position, 1 normal, 2 colour, 3 texture coordinate, 4 generic. */
  type: number;
  dataType: number;
  components: number;
  normalized: boolean;
  /** components values per point: floats for quantized and normal attributes, the integers themselves for integer ones. */
  values: Float32Array | Int32Array;
}

interface AttributeHeader {
  type: number;
  dataType: number;
  components: number;
  normalized: boolean;
  uniqueId: number;
  /** seq_att_dec_decoder_type: generic, integer, quantization or normals. */
  seqType: number;
}

interface DecoderHeader {
  /** att_dec_data_id: the attribute seams the decoder follows, −1 (255 in the stream) for the positions' connectivity. */
  data: number;
  /** att_dec_decoder_type: per vertex or per corner (EdgeBreaker); per vertex for sequential connectivity. */
  type: number;
  traversal: number;
  attributes: AttributeHeader[];
}

/** att_dec_att_type of a position. */
const ATTRIBUTE_POSITION = 0;

/** att_dec_data_id of a decoder that follows the positions' connectivity rather than seams of its own. */
const POSITION_DATA = 255;

/**
 * DecodeAttributeData: every attribute of every decoder, as values per point. `points` is the count the accessors
 * give; the corner-to-point map must produce exactly that many before any value is allocated.
 */
export function decodeAttributes(
  r: DracoReader, conn: Connectivity, points: number,
): { attributes: DracoAttribute[]; cornerPoint: Int32Array } {
  const fail = r.fail;
  const edgebreaker = conn.method === MESH_EDGEBREAKER_ENCODING;
  const decoders = readDecoderHeaders(r, edgebreaker);
  const meter = r.meter;
  const corners = conn.faces * 3;

  // Per decoder: the vertex of each corner, the encoding order of its vertices, and point → entry.
  const cornerVertex: Int32Array[] = [];
  const vertexCount: number[] = [];
  let cornerPoint: Int32Array;
  const entryCorner: Int32Array[] = [];
  const vertexEntry: Int32Array[] = [];
  const pointEntry: Int32Array[] = [];
  let seamEdge: Uint8Array[] = [];
  let opposite: ((c: number) => number)[] = [];

  if (edgebreaker) {
    const s = buildSeamsAndPoints(conn, decoders, fail);
    if (s.points !== points) fail(`holds ${s.points} points, but the attribute accessors have ${points}`);
    cornerPoint = s.cornerPoint;
    seamEdge = s.seamEdge;
    opposite = decoders.map((d) => {
      const opp = conn.opposite;
      if (d.data < 0 || d.type === MESH_VERTEX_ATTRIBUTE) return (c: number) => (c < 0 ? -1 : opp[c]);
      const seams = seamEdge[d.data];
      return (c: number) => (c < 0 || seams[c] ? -1 : opp[c]);
    });
    for (let i = 0; i < decoders.length; i++) {
      const own = decoders[i].data >= 0 && decoders[i].type === MESH_CORNER_ATTRIBUTE;
      cornerVertex.push(own ? s.attributeVertex[i] : conn.cornerVertex);
      vertexCount.push(own ? s.attributeVertices[i] : conn.vertices);
    }
    for (let i = 0; i < decoders.length; i++) {
      const order = traverse(conn, decoders, i, cornerVertex[i], vertexCount[i], s, fail);
      entryCorner.push(order.entryCorner);
      vertexEntry.push(order.vertexEntry);
      // UpdatePointToAttributeIndexMapping.
      const map = meter.i32(points, `attribute decoder ${i} point map`).fill(-1);
      meter.steps(corners + 2 * points, `attribute decoder ${i} point map`);
      const cv = cornerVertex[i], ve = order.vertexEntry;
      for (let c = 0; c < corners; c++) map[cornerPoint[c]] = ve[cv[c]];
      for (let p = 0; p < points; p++) if (map[p] < 0) fail(`attribute decoder ${i} gives point ${p} no value`);
      pointEntry.push(map);
    }
  } else {
    cornerPoint = conn.cornerVertex;
    const identity = meter.i32(points, 'point map');
    meter.steps(points, 'point map');
    for (let p = 0; p < points; p++) identity[p] = p;
    for (let i = 0; i < decoders.length; i++) {
      entryCorner.push(identity);
      vertexEntry.push(identity);
      pointEntry.push(identity);
    }
  }

  // Values, decoder by decoder (DecodePortableAttributes, DecodeDataNeededByPortableTransforms,
  // TransformAttributesToOriginalFormat).
  const attributes: DracoAttribute[] = [];
  // The positions the texture coordinate and normal predictions read: the integers of the first POSITION attribute,
  // and its decoder's point-to-entry map (draco.ts, note 19).
  let positions: Int32Array | null = null;
  let positionEntry: Int32Array | null = null;
  for (let i = 0; i < decoders.length; i++) {
    const d = decoders[i];
    const entries = entryCorner[i].length;
    const mesh: PredictionMesh | null = edgebreaker
      ? {
        entryCorner: entryCorner[i], vertexEntry: vertexEntry[i], cornerVertex: cornerVertex[i], opposite: opposite[i], meter,
        position: (entry, out) => {
          if (!positions || !positionEntry) return fail(`attribute decoder ${i} predicts from positions, but no 3-component integer or quantized POSITION attribute is decoded before it`);
          const m = positionEntry[cornerPoint[entryCorner[i][entry]]] * 3;
          out[0] = positions[m];
          out[1] = positions[m + 1];
          out[2] = positions[m + 2];
        },
      }
      : null;
    const portable: Int32Array[] = [];
    const raw: Float32Array[] = [];
    for (let j = 0; j < d.attributes.length; j++) {
      const a = d.attributes[j];
      const what = `attribute ${a.uniqueId}`;
      if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_GENERIC) {
        // The generic encoder: the values themselves, little-endian, in entry order, with no prediction (note 13).
        if (a.dataType !== DT_FLOAT32) fail(`${what} stores data type ${a.dataType} with the generic encoder; only 32-bit floats are read so`);
        const count = entries * a.components;
        r.need(count * 4, `${what} values`);
        const values = meter.f32(count, `${what} stored values`);
        meter.steps(count, `${what} stored values`);
        const dv = new DataView(r.data.buffer, r.data.byteOffset + r.pos, count * 4);
        for (let k = 0; k < count; k++) values[k] = dv.getFloat32(k * 4, true);
        r.pos += count * 4;
        raw[j] = values;
        portable.push(meter.i32(0, `${what} portable values`));
        continue;
      }
      const scheme = r.i8(`${what} prediction scheme`);
      if (scheme === PREDICTION_NONE) {
        fail(`${what} has no prediction scheme (-2); the specification decodes no values for it`);
      }
      if (!(scheme in SCHEME_NAMES)) fail(`${what} has prediction scheme ${scheme}, which the specification does not define`);
      const transformType = r.i8(`${what} prediction transform`);
      r.features.add(`${SCHEME_NAMES[scheme]} prediction`);
      r.features.add(transformType === 1 ? 'wrap transform' : transformType === 3 ? 'octahedron transform' : `transform ${transformType}`);
      const compressed = r.u8(`${what} compression flag`);
      if (compressed === 0) fail(`${what} stores its values uncompressed, which the specification does not describe`);
      // GetNumComponents: a normal's portable values are two octahedral coordinates.
      const components = a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_NORMALS ? 2 : a.components;
      if (transformType === PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED && components !== 2) {
        fail(`${what} uses the normal octahedron transform on ${components} components; it transforms 2`);
      }
      const count = entries * components;
      const symbols = decodeSymbols(r, count, components, what);
      const corr = meter.i32(count, `${what} corrections`);
      meter.steps(count, `${what} corrections`);
      if (transformType === PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED) {
        for (let k = 0; k < count; k++) corr[k] = symbols[k];
      } else {
        // ConvertSymbolToSignedInt.
        for (let k = 0; k < count; k++) {
          const s = symbols[k];
          const half = Math.floor(s / 2);
          corr[k] = s % 2 === 0 ? half : -half - 1;
        }
      }
      const data = readPredictionData(r, scheme, transformType, entries, what);
      const values = computeOriginalValues(scheme, data, corr, entries, components, mesh, meter, fail, what);
      // Only the integer and quantized encoders keep three integers per entry; the normal encoder keeps two.
      const integers = a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_INTEGER || a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_QUANTIZATION;
      if (!positions && a.type === ATTRIBUTE_POSITION && a.components === 3 && integers) {
        positions = values;
        positionEntry = pointEntry[i];
      }
      portable.push(values);
    }
    const transforms: { bits: number; min?: Float32Array; range?: number }[] = [];
    for (const a of d.attributes) {
      const what = `attribute ${a.uniqueId}`;
      if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_NORMALS) {
        transforms.push({ bits: r.u8(`${what} quantization bits`) });
      } else if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_QUANTIZATION) {
        const min = meter.f32(a.components, `${what} minimum`);
        for (let c = 0; c < a.components; c++) min[c] = r.f32(`${what} minimum`);
        const range = r.f32(`${what} range`);
        transforms.push({ min, range, bits: r.u8(`${what} quantization bits`) });
      } else {
        transforms.push({ bits: 0 });
      }
    }
    for (let j = 0; j < d.attributes.length; j++) {
      const a = d.attributes[j];
      const p = portable[j];
      const what = `attribute ${a.uniqueId}`;
      const outComponents = a.components;
      const map = pointEntry[i];
      let values: Float32Array | Int32Array;
      if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_INTEGER) {
        const out = meter.i32(points * outComponents, `${what} values`);
        meter.steps(points * outComponents, `${what} values`);
        for (let q = 0; q < points; q++) for (let c = 0; c < outComponents; c++) out[q * outComponents + c] = p[map[q] * outComponents + c];
        values = out;
      } else if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_QUANTIZATION) {
        const t = transforms[j];
        values = dequantize(p, entries, a.components, t.bits, t.min as Float32Array, t.range as number, map, points, meter, fail, what);
      } else if (a.seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_GENERIC) {
        const src = raw[j], out = meter.f32(points * outComponents, `${what} values`);
        meter.steps(points * outComponents, `${what} values`);
        for (let q = 0; q < points; q++) for (let c = 0; c < outComponents; c++) out[q * outComponents + c] = src[map[q] * outComponents + c];
        values = out;
      } else {
        if (a.components !== 3) fail(`${what} is a normal with ${a.components} components; normals have 3`);
        values = octahedralNormals(p, transforms[j].bits, map, points, meter, fail, what);
      }
      attributes.push({ uniqueId: a.uniqueId, type: a.type, dataType: a.dataType, components: a.components, normalized: a.normalized, values });
    }
  }
  return { attributes, cornerPoint };
}

// ---------------------------------------------------------------------------
// Headers (ParseAttributeDecodersData)

function readDecoderHeaders(r: DracoReader, edgebreaker: boolean): DecoderHeader[] {
  const fail = r.fail;
  const count = r.u8('num_attributes_decoders');
  const decoders: DecoderHeader[] = [];
  for (let i = 0; i < count; i++) decoders.push({ data: -1, type: MESH_VERTEX_ATTRIBUTE, traversal: MESH_TRAVERSAL_DEPTH_FIRST, attributes: [] });
  if (edgebreaker) {
    for (let i = 0; i < count; i++) {
      const data = r.u8('att_dec_data_id');
      decoders[i].data = data === POSITION_DATA ? -1 : data;
      const type = r.u8('att_dec_decoder_type');
      const traversal = r.u8('att_dec_traversal_method');
      if (type !== MESH_VERTEX_ATTRIBUTE && type !== MESH_CORNER_ATTRIBUTE) fail(`attribute decoder ${i} has type ${type}; the specification defines 0 (per vertex) and 1 (per corner)`);
      if (traversal !== MESH_TRAVERSAL_DEPTH_FIRST && traversal !== MESH_TRAVERSAL_PREDICTION_DEGREE) {
        fail(`attribute decoder ${i} has traversal ${traversal}; the specification defines 0 (depth first) and 1 (prediction degree)`);
      }
      decoders[i].type = type;
      decoders[i].traversal = traversal;
      r.features.add(type === MESH_CORNER_ATTRIBUTE ? 'per-corner attributes' : 'per-vertex attributes');
      r.features.add(traversal === MESH_TRAVERSAL_DEPTH_FIRST ? 'depth-first traversal' : 'prediction-degree traversal');
    }
  }
  const ids = new Set<number>();
  for (let i = 0; i < count; i++) {
    const n = r.varU32('att_dec_num_attributes');
    // The encoder writes a decoder only for attributes; an empty one would still cost its seams and traversal.
    if (n === 0) fail(`attribute decoder ${i} has no attributes`);
    // Each attribute takes at least six bytes of header.
    if (n > (r.end - r.pos) / 6) fail(`attribute decoder ${i} has ${n} attributes, more than the rest of the stream can describe`);
    for (let j = 0; j < n; j++) {
      const type = r.u8('att_dec_att_type');
      const dataType = r.u8('att_dec_data_type');
      const components = r.u8('att_dec_num_components');
      const normalized = r.u8('att_dec_normalized');
      const uniqueId = r.varU32('att_dec_unique_id');
      if (components < 1 || components > MAX_COMPONENTS) fail(`attribute ${uniqueId} has ${components} components; 1 to ${MAX_COMPONENTS} are possible`);
      if (ids.has(uniqueId)) fail(`attribute id ${uniqueId} is used twice`);
      ids.add(uniqueId);
      decoders[i].attributes.push({ type, dataType, components, normalized: normalized !== 0, uniqueId, seqType: 0 });
    }
    for (const a of decoders[i].attributes) {
      const seqType = r.u8('seq_att_dec_decoder_type');
      if (seqType > SEQUENTIAL_ATTRIBUTE_ENCODER_NORMALS) fail(`attribute ${a.uniqueId} has attribute encoder ${seqType}; the specification defines 0 to 3`);
      const integer = INTEGER_TYPES.includes(a.dataType);
      if (seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_INTEGER && !integer) fail(`attribute ${a.uniqueId} has the integer encoder for data type ${a.dataType}, which is not an integer type`);
      if ((seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_QUANTIZATION || seqType === SEQUENTIAL_ATTRIBUTE_ENCODER_NORMALS) && a.dataType !== DT_FLOAT32) {
        fail(`attribute ${a.uniqueId} quantizes data type ${a.dataType}; only 32-bit floats (${DT_FLOAT32}) are quantized`);
      }
      a.seqType = seqType;
      r.features.add(['generic', 'integer', 'quantized', 'normal'][seqType] + ' encoder');
    }
  }
  return decoders;
}

// ---------------------------------------------------------------------------
// Seams and points (DecodeAttributeSeams, RecomputeVerticesInternal, Attribute_AssignPointsToCorners)

interface SeamsAndPoints {
  /** Per attribute data a (the seams a decoder with att_dec_data_id a follows): is_edge_on_seam_ per corner, and
   * IsVertexOnAttributeSeam per position vertex. */
  seamEdge: Uint8Array[];
  seamVertex: Uint8Array[];
  /** Per decoder: attribute vertex of each corner, their count and vertex_to_left_most_corner_map_ (positions' for −1). */
  attributeVertex: Int32Array[];
  attributeVertices: number[];
  leftMost: Int32Array[];
  cornerPoint: Int32Array;
  points: number;
}

function buildSeamsAndPoints(conn: Connectivity, decoders: DecoderHeader[], fail: Fail): SeamsAndPoints {
  const { opposite: opp, cornerVertex: cv, vertexCorner, isVertexHole, meter } = conn;
  const corners = conn.faces * 3;
  const slots = conn.vertices;
  // DecodeAttributeSeams reads every seam buffer; each decoder names the one it follows (draco.ts, note 18).
  const data = conn.seams.length;
  decoders.forEach((d, i) => {
    if (d.data >= data) fail(`attribute decoder ${i} follows attribute seams ${d.data}, but the stream has ${data}`);
  });
  // The encoder writes one seam buffer for each decoder with seams of its own; one that no decoder follows would
  // still cost a flag per corner and per vertex.
  for (let a = 0; a < data; a++) {
    if (!decoders.some((d) => d.data === a)) fail(`the stream has attribute seams ${a}, which no attribute decoder follows`);
  }
  const seamEdge: Uint8Array[] = [], seamVertex: Uint8Array[] = [];
  const readers: RabsReader[] = [];
  for (let a = 0; a < data; a++) {
    seamEdge.push(meter.u8(corners, 'attribute seams'));
    seamVertex.push(meter.u8(slots, 'attribute seams'));
    readers.push(new RabsReader(conn.seams[a].data, conn.seams[a].probZero, fail, `the seams of attribute decoder ${a + 1}`));
  }
  meter.steps(corners * (1 + data), 'attribute seams');
  for (let c = 0; c < corners; c++) {
    const o = opp[c];
    if (o >= 0 && o < c) continue;
    for (let a = 0; a < data; a++) {
      if (o >= 0 && !readers[a].read()) continue;
      seamEdge[a][c] = 1;
      seamVertex[a][cv[next(c)]] = 1;
      seamVertex[a][cv[previous(c)]] = 1;
      if (o >= 0) {
        seamEdge[a][o] = 1;
        seamVertex[a][cv[next(o)]] = 1;
        seamVertex[a][cv[previous(o)]] = 1;
      }
    }
  }
  const swingLeft0 = (c: number): number => next(c < 0 ? -1 : opp[next(c)]);
  const swingRight0 = (c: number): number => previous(c < 0 ? -1 : opp[previous(c)]);
  // UpdateVertexToCornerMap: a vertex on a hole keeps its left-most corner.
  meter.steps(slots, 'vertex table');
  for (let v = 0; v < slots; v++) {
    if (!isVertexHole[v]) continue;
    const first = vertexCorner[v];
    if (first < 0) continue;
    let c = first, act = swingLeft0(first);
    while (act >= 0 && act !== first) {
      meter.walk();
      c = act;
      act = swingLeft0(act);
    }
    if (act !== first) vertexCorner[v] = c;
  }
  const attributeVertex: Int32Array[] = [], attributeVertices: number[] = [], leftMost: Int32Array[] = [];
  for (let i = 0; i < decoders.length; i++) {
    const a = decoders[i].data;
    if (a < 0) {
      attributeVertex.push(cv);
      attributeVertices.push(slots);
      leftMost.push(meter.i32(0, `attribute decoder ${i} vertices`));
      continue;
    }
    const map = meter.i32(corners, `attribute decoder ${i} vertices`).fill(-1);
    meter.steps(2 * corners + slots, `attribute decoder ${i} vertices`);
    const left = new IntStack(meter, `attribute decoder ${i} vertices`);
    const seams = seamEdge[a];
    // SwingLeft(i, c): across seams only for a decoder with its own corners (Opposite).
    const corner = decoders[i].type === MESH_CORNER_ATTRIBUTE;
    const swingLeftA = (c: number): number => next(corner && seams[next(c)] ? -1 : opp[next(c)]);
    let count = 0;
    for (let v = 0; v < slots; v++) {
      const c = vertexCorner[v];
      if (c < 0) continue;
      let vertex = count++;
      let first = c;
      if (seamVertex[a][v]) {
        let act = swingLeftA(first);
        while (act >= 0 && act !== c) {
          meter.walk();
          first = act;
          act = swingLeftA(act);
        }
      }
      map[first] = vertex;
      left.push(first);
      let act = swingRight0(first);
      while (act >= 0 && act !== first) {
        meter.walk();
        if (seams[next(act)]) {
          vertex = count++;
          left.push(act);
        }
        map[act] = vertex;
        act = swingRight0(act);
      }
    }
    for (let c = 0; c < corners; c++) if (map[c] < 0) fail(`attribute decoder ${i} leaves corner ${c} without a vertex`);
    attributeVertex.push(map);
    attributeVertices.push(count);
    leftMost.push(left.values());
  }
  // Attribute_AssignPointsToCorners, over the vertices in the order of their ids. Without attribute seams the
  // ids are made dense first: each id a merge emptied takes the highest id in use above it, in the order of the
  // merges (draco.ts, note 8).
  const order = meter.i32(slots, 'points');
  // The ids, the merges, the corners; each step around a vertex compares the vertices of every splitting decoder.
  meter.steps(3 * slots + 2 * corners * (1 + decoders.length), 'points');
  for (let v = 0; v < slots; v++) order[v] = v;
  if (data === 0) {
    const valid = meter.u8(slots, 'points');
    for (let v = 0; v < slots; v++) valid[v] = vertexCorner[v] >= 0 ? 1 : 0;
    let last = slots - 1;
    for (const hole of conn.merged) {
      while (last > hole && !valid[last]) last--;
      if (last <= hole) continue;
      order[hole] = last;
      order[last] = hole;
      valid[hole] = 1;
      valid[last] = 0;
      last--;
    }
  }
  // The decoders whose seams split points: every one that follows seams of its own, in the order of their data ids.
  const splitting = decoders.map((d, i) => (d.data >= 0 ? i : -1)).filter((i) => i >= 0).sort((a, b) => decoders[a].data - decoders[b].data);
  const cornerPoint = meter.i32(corners, 'points').fill(-1);
  let points = 0;
  for (let k = 0; k < slots; k++) {
    const v = order[k];
    let c = vertexCorner[v];
    if (c < 0) continue;
    let first = c;
    if (!isVertexHole[v]) {
      search: for (const i of splitting) {
        if (!seamVertex[decoders[i].data][v]) continue;
        // The search starts one swing right of the vertex's corner (draco.ts, note 10).
        const from = swingRight0(c) >= 0 ? swingRight0(c) : c;
        const own = attributeVertex[i][from];
        let act = swingRight0(from);
        while (act >= 0 && act !== from) {
          meter.walk();
          if (attributeVertex[i][act] !== own) {
            first = act;
            break search;
          }
          act = swingRight0(act);
        }
      }
    }
    c = first;
    cornerPoint[c] = points++;
    let prev = c;
    c = swingRight0(c);
    while (c >= 0 && c !== first) {
      meter.walk();
      let seam = false;
      for (const i of splitting) {
        if (attributeVertex[i][c] !== attributeVertex[i][prev]) {
          seam = true;
          break;
        }
      }
      cornerPoint[c] = seam ? points++ : cornerPoint[prev];
      prev = c;
      c = swingRight0(c);
    }
  }
  for (let c = 0; c < corners; c++) if (cornerPoint[c] < 0) fail(`corner ${c} belongs to no point`);
  return { seamEdge, seamVertex, attributeVertex, attributeVertices, leftMost, cornerPoint, points };
}

// ---------------------------------------------------------------------------
// Traversals (EdgebreakerGenerateSequence)

function traverse(
  conn: Connectivity, decoders: DecoderHeader[], i: number, cv: Int32Array, vertices: number, s: SeamsAndPoints, fail: Fail,
): { entryCorner: Int32Array; vertexEntry: Int32Array } {
  const faces = conn.faces;
  const opp = conn.opposite;
  const meter = conn.meter;
  const d = decoders[i];
  const at = `attribute decoder ${i} traversal`;
  const faceVisited = meter.u8(faces, at);
  const vertexVisited = meter.u8(vertices, at);
  const vertexEntry = meter.i32(vertices, at).fill(-1);
  meter.steps(vertices + faces, at);
  const order = meter.i32(vertices, at);
  let entries = 0;
  const visit = (v: number, c: number): void => {
    vertexVisited[v] = 1;
    vertexEntry[v] = entries;
    order[entries++] = c;
  };
  const isFaceVisited = (c: number): boolean => c < 0 || faceVisited[(c / 3) | 0] === 1;
  const right = (c: number): number => (c < 0 ? -1 : opp[next(c)]);
  const leftOf = (c: number): number => (c < 0 ? -1 : opp[previous(c)]);
  const vertexCorner = conn.vertexCorner;
  const position = d.data < 0;
  const seamVertex = position ? null : s.seamVertex[d.data];
  const seamEdge = position ? null : s.seamEdge[d.data];
  const swingLeft0 = (c: number): number => next(c < 0 ? -1 : opp[next(c)]);
  /** IsOnPositionBoundary (draco.ts, note 7). */
  const onPositionBoundary = (v: number): boolean => {
    const c = vertexCorner[v];
    if (c < 0) return true;
    if (position) return swingLeft0(c) < 0;
    if (d.type === MESH_VERTEX_ATTRIBUTE) return (seamVertex as Uint8Array)[conn.cornerVertex[c]] === 1;
    return false;
  };
  /** IsOnBoundary for an attribute decoder's vertex: its own seams, or the position boundary. */
  const onBoundary = (v: number): boolean => {
    if (d.type === MESH_VERTEX_ATTRIBUTE) return onPositionBoundary(v);
    const c = s.leftMost[i][v];
    if (c < 0) return true;
    return (seamVertex as Uint8Array)[conn.cornerVertex[c]] === 1;
  };

  if (d.traversal === MESH_TRAVERSAL_DEPTH_FIRST) {
    const stack = new IntStack(meter, at);
    for (let f = 0; f < faces; f++) {
      let corner = 3 * f;
      if (faceVisited[f]) continue;
      stack.push(corner);
      const nv = cv[next(corner)], pv = cv[previous(corner)];
      if (!vertexVisited[nv]) visit(nv, next(corner));
      if (!vertexVisited[pv]) visit(pv, previous(corner));
      while (stack.length > 0) {
        corner = stack.top();
        if (isFaceVisited(corner)) {
          stack.pop();
          continue;
        }
        for (;;) {
          meter.walk();
          faceVisited[(corner / 3) | 0] = 1;
          const v = cv[corner];
          if (!vertexVisited[v]) {
            const boundary = position ? onPositionBoundary(v) : onBoundary(v) || onPositionBoundary(conn.cornerVertex[corner]);
            visit(v, corner);
            if (!boundary) {
              corner = right(corner);
              if (corner < 0) fail(`the traversal of attribute decoder ${i} leaves an inner vertex through an open edge`);
              continue;
            }
          }
          const r = seamEdge && seamEdge[next(corner)] ? -1 : right(corner);
          const l = seamEdge && seamEdge[previous(corner)] ? -1 : leftOf(corner);
          if (isFaceVisited(r)) {
            if (isFaceVisited(l)) {
              stack.pop();
              break;
            }
            corner = l;
          } else if (isFaceVisited(l)) {
            corner = r;
          } else {
            stack.setTop(l);
            stack.push(r);
            break;
          }
        }
      }
    }
  } else {
    // PredictionDegree_TraverseFromCorner.
    const degree = meter.i32(vertices, at);
    const stacks = [new IntStack(meter, at), new IntStack(meter, at), new IntStack(meter, at)];
    let best = 0;
    const priority = (c: number): number => {
      const v = cv[c];
      let p = 0;
      if (!vertexVisited[v]) p = ++degree[v] > 1 ? 1 : 2;
      return Math.min(p, MAX_PRIORITY - 1);
    };
    const add = (c: number, p: number): void => {
      stacks[p].push(c);
      if (p < best) best = p;
    };
    const pop = (): number => {
      for (let k = best; k < MAX_PRIORITY; k++) {
        if (stacks[k].length > 0) {
          best = k;
          return stacks[k].pop();
        }
      }
      return -1;
    };
    for (let f = 0; f < faces; f++) {
      let corner = 3 * f;
      if (faceVisited[f]) continue;
      stacks[0].push(corner);
      best = 0;
      const tv = cv[corner], nv = cv[next(corner)], pv = cv[previous(corner)];
      if (!vertexVisited[nv]) visit(nv, next(corner));
      if (!vertexVisited[pv]) visit(pv, previous(corner));
      if (!vertexVisited[tv]) visit(tv, corner);
      while ((corner = pop()) >= 0) {
        if (isFaceVisited(corner)) continue;
        for (;;) {
          meter.walk();
          faceVisited[(corner / 3) | 0] = 1;
          const v = cv[corner];
          if (!vertexVisited[v]) visit(v, corner);
          const r = seamEdge && seamEdge[next(corner)] ? -1 : right(corner);
          const l = seamEdge && seamEdge[previous(corner)] ? -1 : leftOf(corner);
          const rVisited = isFaceVisited(r), lVisited = isFaceVisited(l);
          if (!lVisited) {
            const p = priority(l);
            if (rVisited && p <= best) {
              corner = l;
              continue;
            }
            add(l, p);
          }
          if (!rVisited) {
            const p = priority(r);
            if (p <= best) {
              corner = r;
              continue;
            }
            add(r, p);
          }
          break;
        }
      }
    }
  }
  return { entryCorner: order.subarray(0, entries), vertexEntry };
}

// ---------------------------------------------------------------------------
// Original format

const f32 = Math.fround;

/** SequentialQuantizationAttributeDecoder_DequantizeValues, then point by point. */
function dequantize(
  values: Int32Array, entries: number, components: number, bits: number, min: Float32Array, range: number, map: Int32Array, points: number,
  meter: Meter, fail: Fail, what: string,
): Float32Array {
  if (bits < 1 || bits > 30) fail(`${what} has ${bits} quantization bits; 1 to 30 are possible`);
  // One step of the grid, then value × step + minimum, each in 32-bit floats (draco.ts, note 11).
  const step = f32(range / ((1 << bits) - 1));
  const decoded = meter.f32(entries * components, `${what} dequantized values`);
  meter.steps((entries + points) * components, `${what} values`);
  for (let k = 0; k < decoded.length; k++) decoded[k] = f32(f32(f32(values[k]) * step) + min[k % components]);
  const out = meter.f32(points * components, `${what} values`);
  for (let p = 0; p < points; p++) for (let c = 0; c < components; c++) out[p * components + c] = decoded[map[p] * components + c];
  return out;
}

/** TransformAttributesToOriginalFormat_Normal: octahedral coordinates to unit vectors, in 32-bit floats. */
function octahedralNormals(values: Int32Array, bits: number, map: Int32Array, points: number, meter: Meter, fail: Fail, what: string): Float32Array {
  if (bits < 2 || bits > 30) fail(`${what} has ${bits} quantization bits; 2 to 30 are possible`);
  const maxValue = (1 << bits) - 2;
  const scale = f32(1 / maxValue);
  const out = meter.f32(points * 3, `${what} values`);
  meter.steps(points, `${what} values`);
  const n = [0, 0, 0];
  for (let p = 0; p < points; p++) {
    const e = map[p] * 2;
    octahedralToUnit(f32(f32(values[e]) * scale), f32(f32(values[e + 1]) * scale), n);
    out[p * 3] = n[0];
    out[p * 3 + 1] = n[1];
    out[p * 3 + 2] = n[2];
  }
  return out;
}

/**
 * OctaherdalCoordsToUnitVector, in the arithmetic that reproduces the reference decoder bit for bit (draco.ts,
 * note 12): the coordinates mapped to [−1, 1], x = 1 − |y| − |z|, the corners folded back, then normalised.
 */
function octahedralToUnit(s: number, t: number, out: number[]): void {
  let y = f32(f32(s * 2) - 1);
  let z = f32(f32(t * 2) - 1);
  const x = f32(f32(1 - Math.abs(y)) - Math.abs(z));
  const fold = x < 0 ? -x : 0;
  y = y < 0 ? f32(y + fold) : f32(y - fold);
  z = z < 0 ? f32(z + fold) : f32(z - fold);
  const norm = f32(f32(f32(x * x) + f32(y * y)) + f32(z * z));
  if (norm < 1e-6) {
    out[0] = out[1] = out[2] = 0;
    return;
  }
  const d = f32(1 / f32(Math.sqrt(norm)));
  out[0] = f32(x * d);
  out[1] = f32(y * d);
  out[2] = f32(z * d);
}
