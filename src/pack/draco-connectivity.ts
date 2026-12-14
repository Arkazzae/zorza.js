// Connectivity of a Draco mesh: sequential indices and the EdgeBreaker decoder
// with its standard and valence traversals, written from the Draco bitstream
// specification (version 2.2), "Sequential Connectivity Decoder", "EdgeBreaker
// Decoder", "EdgeBreaker Traversal" and "EdgeBreaker Traversal Valence". The
// corner table it builds (face_to_vertex, opposite_corners_, vertex_corners_)
// is what the attribute decoders (draco-attributes.ts) walk.
//
// The pseudocode's quadratic steps are replaced by equivalents (draco.ts,
// note 9): ReplaceVerts by a union-find over vertex ids, the topology split
// list scan by a map. Every walk around a vertex stops when it comes back to
// its start and counts against a work limit; every corner, vertex and stack
// access is checked.

import { BitReader, IntStack, RabsReader, decodeSymbols } from './draco-entropy.ts';
import type { DracoReader, Meter } from './draco-entropy.ts';

export const MESH_SEQUENTIAL_ENCODING = 0;
export const MESH_EDGEBREAKER_ENCODING = 1;

const SEQUENTIAL_COMPRESSED_INDICES = 0;
const SEQUENTIAL_UNCOMPRESSED_INDICES = 1;

const STANDARD_EDGEBREAKER = 0;
const PREDICTIVE_EDGEBREAKER = 1;
const VALENCE_EDGEBREAKER = 2;

const TOPOLOGY_C = 0;
const TOPOLOGY_S = 1;
const TOPOLOGY_L = 3;
const TOPOLOGY_R = 5;
const TOPOLOGY_E = 7;
/** edge_breaker_symbol_to_topology_id. */
const VALENCE_SYMBOLS = [TOPOLOGY_C, TOPOLOGY_S, TOPOLOGY_L, TOPOLOGY_R, TOPOLOGY_E];
const RIGHT_FACE_EDGE = 1;
const MIN_VALENCE = 2;
const MAX_VALENCE = 7;
const NUM_UNIQUE_VALENCES = 6;

/** What the accessors say the primitive holds; the header's counts must match before anything is allocated. */
export interface DracoLimits {
  /** Triangles: the indices accessor's count / 3. */
  faces: number;
  /** Points: the attribute accessors' count. */
  points: number;
}

/** The corner table of a decoded mesh. Corner c is corner c % 3 of face ⌊c / 3⌋. */
export interface Connectivity {
  method: number;
  faces: number;
  /** face_to_vertex, flattened: the position vertex of each corner. */
  cornerVertex: Int32Array;
  /** Sequential connectivity: the point count. EdgeBreaker: vertex ids, including those merged away. */
  vertices: number;
  /** EdgeBreaker only (empty for sequential). */
  opposite: Int32Array;
  vertexCorner: Int32Array;
  isVertexHole: Uint8Array;
  /** EdgeBreaker: attribute seam buffers and their zero probabilities. */
  seams: { probZero: number; data: Uint8Array }[];
  /** EdgeBreaker: the vertex ids S symbols emptied, in the order of the merges. */
  merged: Int32Array;
  /** The reader's meter: every array of the decode is allocated through it, every walk counted (draco-entropy.ts). */
  meter: Meter;
}

export function next(c: number): number {
  return c < 0 ? c : c % 3 === 2 ? c - 2 : c + 1;
}

export function previous(c: number): number {
  return c < 0 ? c : c % 3 === 0 ? c + 2 : c - 1;
}

// ---------------------------------------------------------------------------
// Sequential

export function decodeSequentialConnectivity(r: DracoReader, limits: DracoLimits): Connectivity {
  const faces = r.varU32('num_faces');
  const points = r.varU32('num_points');
  const method = r.u8('connectivity_method');
  r.features.add(method === SEQUENTIAL_COMPRESSED_INDICES ? 'sequential compressed indices' : 'sequential uncompressed indices');
  if (faces !== limits.faces) r.fail(`holds ${faces} triangles, but the indices accessor has ${limits.faces}`);
  if (points !== limits.points) r.fail(`holds ${points} points, but the attribute accessors have ${limits.points}`);
  const corners = faces * 3;
  // Uncompressed indices take 1, 2 or 4 bytes each, or a LEB128 of at least one: the bytes left bound the triangles
  // (draco.ts, note 21).
  if (method === SEQUENTIAL_UNCOMPRESSED_INDICES) r.need(corners * (points < 1 << 16 ? (points < 256 ? 1 : 2) : points < 1 << 21 ? 1 : 4), 'the indices');
  const meter = r.meter;
  meter.limitWalks(corners);
  const cornerVertex = meter.i32(corners, 'corner table');
  meter.steps(corners, 'the indices');
  if (method === SEQUENTIAL_COMPRESSED_INDICES) {
    const symbols = decodeSymbols(r, corners, 1, 'the indices');
    let last = 0;
    for (let i = 0; i < corners; i++) {
      // The face of corner i is i / 3 and its slot i % 3: face_to_vertex flattened in face order.
      const s = symbols[i];
      const diff = Math.floor(s / 2);
      last += s % 2 === 1 ? -diff : diff;
      if (last < 0 || last >= points) r.fail(`index ${i} is ${last}, outside the ${points} points`);
      cornerVertex[i] = last;
    }
  } else if (method === SEQUENTIAL_UNCOMPRESSED_INDICES) {
    for (let i = 0; i < corners; i++) {
      let v: number;
      if (points < 256) v = r.u8('the indices');
      else if (points < 1 << 16) v = r.u16('the indices');
      else if (points < 1 << 21) v = r.varU32('the indices');
      else v = r.u32('the indices');
      if (v >= points) r.fail(`index ${i} is ${v}, outside the ${points} points`);
      cornerVertex[i] = v;
    }
  } else {
    r.fail(`has sequential connectivity method ${method}; the specification defines 0 (compressed) and 1 (uncompressed)`);
  }
  return {
    method: MESH_SEQUENTIAL_ENCODING, faces, cornerVertex, vertices: points, opposite: meter.i32(0, 'corner table'),
    vertexCorner: meter.i32(0, 'vertex table'), isVertexHole: meter.u8(0, 'vertex table'), seams: [], meter,
    merged: meter.i32(0, 'merged vertices'),
  };
}

// ---------------------------------------------------------------------------
// EdgeBreaker

export function decodeEdgebreakerConnectivity(r: DracoReader, limits: DracoLimits): Connectivity {
  const fail = r.fail;
  const traversal = r.u8('edgebreaker_traversal_type');
  if (traversal === PREDICTIVE_EDGEBREAKER) {
    fail('uses the predictive EdgeBreaker traversal (type 1), which the specification names but does not define');
  }
  if (traversal !== STANDARD_EDGEBREAKER && traversal !== VALENCE_EDGEBREAKER) {
    fail(`has EdgeBreaker traversal type ${traversal}; the specification defines 0 (standard) and 2 (valence)`);
  }
  r.features.add(traversal === STANDARD_EDGEBREAKER ? 'standard edgebreaker' : 'valence edgebreaker');
  const encodedVertices = r.varU32('num_encoded_vertices');
  const faces = r.varU32('num_faces');
  const attributeData = r.u8('num_attribute_data');
  const symbols = r.varU32('num_encoded_symbols');
  const splitSymbols = r.varU32('num_encoded_split_symbols');
  if (faces !== limits.faces) fail(`holds ${faces} triangles, but the indices accessor has ${limits.faces}`);
  const corners = faces * 3;
  if (symbols > faces) fail(`has ${symbols} EdgeBreaker symbols for ${faces} triangles`);
  if (splitSymbols > symbols) fail(`has ${splitSymbols} split symbols among ${symbols} symbols`);
  // Each symbol adds at most three vertices.
  if (encodedVertices > 3 * symbols) fail(`has ${encodedVertices} vertices for ${symbols} EdgeBreaker symbols`);
  const slots = encodedVertices + splitSymbols;

  // Topology splits: ProcessSplitData. Source ids ascend, so IsTopologySplit takes them from the back.
  const splits = r.varU32('num_topology_splits');
  if (splits > symbols) fail(`has ${splits} topology splits for ${symbols} symbols`);
  // Each split takes two LEB128 values.
  if (splits > (r.end - r.pos) / 2) fail(`has ${splits} topology splits, more than the ${r.end - r.pos} bytes left can describe`);
  // Each symbol makes a triangle, and each corner the symbols leave on the stack (one per E symbol or topology
  // split) at most one more, closing a hole (ProcessInteriorEdges).
  if (faces > 2 * symbols + splits) fail(`has ${faces} triangles, more than ${symbols} EdgeBreaker symbols and ${splits} topology splits can make`);
  if (splits > 0) r.features.add('topology splits');
  if (splitSymbols > 0) r.features.add('split symbols');
  const meter = r.meter;
  meter.limitWalks(corners);
  const sourceId = meter.i32(splits, 'topology splits'), splitId = meter.i32(splits, 'topology splits');
  const splitEdge = meter.u8(splits, 'topology splits');
  meter.steps(splits, 'topology splits');
  let lastId = 0;
  for (let i = 0; i < splits; i++) {
    const source = lastId + r.varU32('source_id_delta');
    const split = source - r.varU32('split_id_delta');
    if (source >= symbols || split < 0) fail(`topology split ${i} joins symbols ${source} and ${split}, outside the ${symbols} symbols`);
    sourceId[i] = source;
    splitId[i] = split;
    lastId = source;
  }
  if (splits > 0) {
    const bits = new BitReader(r.data, fail, 'the topology split edges', r.pos, r.end);
    for (let i = 0; i < splits; i++) splitEdge[i] = bits.read(1);
    r.pos = bits.endByte();
  }

  // Traversal data (EdgebreakerTraversalStart).
  let symbolBits: BitReader | null = null;
  if (traversal === STANDARD_EDGEBREAKER) {
    const size = r.varU64('eb_symbol_buffer_size');
    const start = r.pos;
    r.need(size, 'the EdgeBreaker symbols');
    // A symbol takes one bit (C) or three.
    if (symbols > 8 * size) fail(`has ${symbols} EdgeBreaker symbols, more than its symbol buffer of ${size} bytes holds`);
    r.pos += size;
    symbolBits = new BitReader(r.data, fail, 'the EdgeBreaker symbols', start, start + size);
  }
  const startProbZero = r.u8('eb_start_face_buffer_prob_zero');
  const startFaces = r.bytes(r.varU32('eb_start_face_buffer_size'), 'the start faces');
  const seams: { probZero: number; data: Uint8Array }[] = [];
  for (let i = 0; i < attributeData; i++) {
    const probZero = r.u8('an attribute seam probability');
    seams.push({ probZero, data: r.bytes(r.varU32('an attribute seam size'), 'attribute seams') });
  }
  const contextSymbols: Uint32Array[] = [];
  const contextLeft = meter.i32(NUM_UNIQUE_VALENCES, 'valence contexts');
  if (traversal === VALENCE_EDGEBREAKER) {
    for (let i = 0; i < NUM_UNIQUE_VALENCES; i++) {
      const count = r.varU32('a valence context counter');
      if (count > symbols) fail(`valence context ${i} holds ${count} symbols, more than the ${symbols} of the mesh`);
      contextLeft[i] = count;
      contextSymbols.push(count > 0 ? decodeSymbols(r, count, 1, `valence context ${i}`) : meter.u32(0, `valence context ${i} symbols`));
    }
  }

  // The corner table and the decoding state (DecodeEdgeBreakerConnectivity).
  const cornerVertex = meter.i32(corners, 'corner table');
  // Filling the tables, the symbols, and the last pass over the corners.
  meter.steps(2 * corners + 3 * slots + symbols, 'corner table');
  const opposite = meter.i32(corners, 'corner table').fill(-1);
  const vertexCorner = meter.i32(slots, 'vertex table').fill(-1);
  const isVertexHole = meter.u8(slots, 'vertex table').fill(1);
  const valences = traversal === VALENCE_EDGEBREAKER ? meter.i32(slots, 'vertex table') : null;
  const parent = meter.i32(slots, 'vertex table');
  for (let i = 0; i < slots; i++) parent[i] = i;
  let faceCount = 0;
  let lastVertex = -1;
  const stack = new IntStack(meter, 'EdgeBreaker stack');
  // The corners a topology split leaves for the S symbol it names: split k's corner (−1 until its source symbol
  // records it), and the splits in the order the S symbols take them: by decoder symbol, then as recorded (from
  // the back).
  const splitCorner = meter.i32(splits, 'topology splits').fill(-1);
  const splitSymbol = (k: number): number => symbols - splitId[k] - 1;
  const splitOrder = meter.i32(splits, 'topology splits');
  meter.steps(splits * (33 - Math.clz32(splits)), 'topology splits');
  for (let k = 0; k < splits; k++) splitOrder[k] = k;
  splitOrder.sort((a, b) => splitSymbol(a) - splitSymbol(b) || b - a);
  let nextSplit = 0;
  let splitsLeft = splits;
  /** Vertex ids emptied by S symbols, in the order they were merged. */
  const mergedOrder = new IntStack(meter, 'merged vertices');

  /** The vertex a merged id now stands for (ReplaceVerts, as a union-find). */
  const find = (v: number): number => {
    let root = v;
    while (parent[root] !== root) root = parent[root];
    while (parent[v] !== root) {
      const up = parent[v];
      parent[v] = root;
      v = up;
    }
    return root;
  };
  const vertexAt = (c: number): number => {
    if (c < 0 || c >= faceCount * 3) fail(`EdgeBreaker reaches corner ${c}, outside the ${faceCount} triangles decoded so far`);
    return find(cornerVertex[c]);
  };
  const setOpposite = (c: number, o: number): void => {
    const end = faceCount * 3;
    if (c < 0 || o < 0 || c >= end || o >= end || c === o) fail(`EdgeBreaker pairs corners ${c} and ${o}, which cannot be opposite`);
    if (opposite[c] >= 0 || opposite[o] >= 0) fail(`EdgeBreaker pairs corner ${c} with ${o}, but one of them already has an opposite`);
    opposite[c] = o;
    opposite[o] = c;
  };
  const mapCorner = (c: number, v: number): void => {
    if (v >= slots) fail(`EdgeBreaker reaches vertex ${v}, past the ${slots} the header allows`);
    if (v >= 0) vertexCorner[v] = c;
  };
  const top = (): number => {
    if (stack.length === 0) fail('EdgeBreaker needs an active corner, but none is left');
    return stack.top();
  };
  const pushFace = (a: number, b: number, c: number): number => {
    if (faceCount >= faces) fail(`EdgeBreaker decodes more than the ${faces} triangles of the header`);
    const at = faceCount * 3;
    cornerVertex[at] = a;
    cornerVertex[at + 1] = b;
    cornerVertex[at + 2] = c;
    faceCount++;
    return at;
  };
  /** Follows `step` from c while the corner has an opposite; fails on a cycle. */
  const walk = (c: number, forward: boolean): number => {
    const start = c;
    while (opposite[c] >= 0) {
      meter.walk();
      c = forward ? next(opposite[c]) : previous(opposite[c]);
      if (c === start) fail(`EdgeBreaker walks around corner ${start} without reaching an open edge`);
    }
    return c;
  };
  const addValence = (v: number, n: number): void => {
    if (valences) valences[v] += n;
  };

  let context = -1;
  let lastSymbol = -1;
  for (let i = 0; i < symbols; i++) {
    // EdgebreakerDecodeSymbol.
    if (symbolBits) {
      lastSymbol = symbolBits.read(1);
      if (lastSymbol !== TOPOLOGY_C) lastSymbol |= symbolBits.read(2) << 1;
    } else if (context < 0) {
      lastSymbol = TOPOLOGY_E;
    } else {
      if (contextLeft[context] === 0) fail(`valence context ${context} runs out of symbols at symbol ${i}`);
      const id = contextSymbols[context][--contextLeft[context]];
      if (id >= VALENCE_SYMBOLS.length) fail(`valence symbol ${id} at symbol ${i} is not one of the five EdgeBreaker symbols`);
      lastSymbol = VALENCE_SYMBOLS[id];
    }
    // NewActiveCornerReached.
    const corner = 3 * i;
    let vert: number, nextV: number, prevV: number;
    let checkSplit = false;
    if (lastSymbol === TOPOLOGY_C) {
      const a = top();
      const b = walk(previous(a), false);
      vert = vertexAt(next(a));
      nextV = vertexAt(next(b));
      prevV = vertexAt(previous(a));
      pushFace(vert, nextV, prevV);
      setOpposite(a, corner + 1);
      setOpposite(b, corner + 2);
      stack.setTop(corner);
      addValence(nextV, 1);
      addValence(prevV, 1);
      isVertexHole[vert] = 0;
      mapCorner(corner, vert);
      mapCorner(corner + 1, nextV);
      mapCorner(corner + 2, prevV);
    } else if (lastSymbol === TOPOLOGY_S) {
      const b = top();
      stack.pop();
      while (nextSplit < splits && splitSymbol(splitOrder[nextSplit]) < i) nextSplit++;
      for (; nextSplit < splits && splitSymbol(splitOrder[nextSplit]) === i; nextSplit++) {
        const c = splitCorner[splitOrder[nextSplit]];
        if (c >= 0) stack.push(c);
      }
      const a = top();
      vert = vertexAt(previous(a));
      nextV = vertexAt(next(a));
      prevV = vertexAt(previous(b));
      const merged = vertexAt(next(b));
      pushFace(vert, nextV, prevV);
      setOpposite(a, corner + 2);
      setOpposite(b, corner + 1);
      stack.setTop(corner);
      mapCorner(corner, vert);
      mapCorner(corner + 1, nextV);
      mapCorner(corner + 2, prevV);
      addValence(vert, valences ? valences[merged] : 0);
      if (merged !== vert) parent[merged] = vert;
      addValence(nextV, 1);
      addValence(prevV, 1);
      // UpdateCornersAfterMerge(corner + 1, vert): swing left from the merged vertex's corner in b's face.
      let c = next(b);
      const start = c;
      while (c >= 0) {
        meter.walk();
        mapCorner(c, vert);
        c = next(opposite[next(c)]);
        if (c === start) break;
      }
      vertexCorner[merged] = -1;
      if (merged !== vert) mergedOrder.push(merged);
    } else if (lastSymbol === TOPOLOGY_R || lastSymbol === TOPOLOGY_L) {
      const a = top();
      checkSplit = true;
      if (++lastVertex >= slots) fail(`EdgeBreaker adds vertex ${lastVertex}, past the ${slots} the header allows`);
      if (lastSymbol === TOPOLOGY_R) {
        vert = vertexAt(previous(a));
        nextV = vertexAt(next(a));
        prevV = lastVertex;
        pushFace(vert, nextV, prevV);
        setOpposite(corner + 2, a);
        addValence(vert, 1);
        addValence(nextV, 1);
        addValence(prevV, 2);
      } else {
        vert = vertexAt(next(a));
        nextV = lastVertex;
        prevV = vertexAt(previous(a));
        pushFace(vert, nextV, prevV);
        setOpposite(corner + 1, a);
        addValence(vert, 1);
        addValence(nextV, 2);
        addValence(prevV, 1);
      }
      stack.setTop(corner);
      mapCorner(corner + 2, prevV);
      mapCorner(corner, vert);
      mapCorner(corner + 1, nextV);
    } else if (lastSymbol === TOPOLOGY_E) {
      checkSplit = true;
      vert = lastVertex + 1;
      nextV = vert + 1;
      prevV = nextV + 1;
      if (prevV >= slots) fail(`EdgeBreaker adds vertex ${prevV}, past the ${slots} the header allows`);
      pushFace(vert, nextV, prevV);
      stack.push(corner);
      addValence(vert, 2);
      addValence(nextV, 2);
      addValence(prevV, 2);
      lastVertex = prevV;
      mapCorner(corner, vert);
      mapCorner(corner + 1, nextV);
      mapCorner(corner + 2, prevV);
    } else {
      return fail(`EdgeBreaker symbol ${i} has the bit pattern ${lastSymbol}, which is not a symbol`);
    }
    if (valences) {
      const valence = valences[nextV];
      context = Math.min(MAX_VALENCE, Math.max(MIN_VALENCE, valence)) - MIN_VALENCE;
    }
    if (checkSplit) {
      const encoderId = symbols - i - 1;
      while (splitsLeft > 0 && sourceId[splitsLeft - 1] === encoderId) {
        splitsLeft--;
        const act = top();
        const newActive = splitEdge[splitsLeft] === RIGHT_FACE_EDGE ? next(act) : previous(act);
        splitCorner[splitsLeft] = newActive;
      }
    }
  }

  // ProcessInteriorEdges: faces that close holes, one bit per corner left on the stack.
  const start = new RabsReader(startFaces, startProbZero, fail, 'the start faces');
  meter.steps(stack.length, 'the start faces');
  while (stack.length > 0) {
    const a = stack.pop();
    if (!start.read()) continue;
    const b = walk(previous(a), false);
    const c = walk(next(a), true);
    const nextA = vertexAt(next(a));
    const nextB = vertexAt(next(b));
    const nextC = vertexAt(next(c));
    const corner = pushFace(nextB, nextC, nextA);
    setOpposite(corner, a);
    setOpposite(corner + 1, b);
    setOpposite(corner + 2, c);
    mapCorner(corner, nextB);
    mapCorner(corner + 1, nextC);
    mapCorner(corner + 2, nextA);
    isVertexHole[nextB] = 0;
    isVertexHole[nextC] = 0;
    isVertexHole[nextA] = 0;
  }
  if (faceCount !== faces) fail(`EdgeBreaker decodes ${faceCount} triangles, but the header says ${faces}`);
  for (let c = 0; c < corners; c++) cornerVertex[c] = find(cornerVertex[c]);
  return {
    method: MESH_EDGEBREAKER_ENCODING, faces, cornerVertex, vertices: slots, opposite, vertexCorner, isVertexHole, seams, meter,
    merged: mergedOrder.values(),
  };
}
