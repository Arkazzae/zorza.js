import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GlbError } from '../../src/pack/glb.ts';
import { decodeDraco } from '../../src/pack/draco.ts';
import type { DracoBudget, DracoMesh } from '../../src/pack/draco.ts';
import { mulberry32 } from './fixtures.ts';
import { dracoMeshes, withBits } from './draco-meshes.ts';
import type { DracoMeshSpec } from './draco-meshes.ts';
import { encodeRabs, encodeRawSymbols, leb128 } from './draco-encode.ts';
import { constantSymbols, f32, i32, manyTables, separateTriangles } from './draco-streams.ts';
import { VECTORS } from './draco-vectors.ts';
import type { DracoVector } from './draco-vectors.ts';

const fail = (message: string): never => {
  throw new GlbError(message);
};
const unhex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const FREE: DracoBudget = { bytes() {}, steps() {} };
const decode = (data: Uint8Array, faces: number, points: number): DracoMesh => decodeDraco(data, { faces, points }, fail, FREE);
const refuses = (f: () => unknown, re: RegExp): void => {
  assert.throws(f, (e: unknown) => e instanceof GlbError && re.test(e.message));
};
const TYPED: Record<string, { from(a: ArrayLike<number>): ArrayBufferView }> = {
  f32: Float32Array, u8: Uint8Array, u16: Uint16Array, i16: Int16Array, u32: Uint32Array, i8: Int8Array, i32: Int32Array,
};
const MESHES = dracoMeshes();

function inputOf(v: DracoVector): DracoMeshSpec {
  return v.bits ? withBits(MESHES[v.mesh], v.bits, v.mesh) : MESHES[v.mesh];
}

/** The reference digest of a decoded mesh: indices as uint32, then each attribute per point in its type. */
function digest(mesh: DracoMesh, v: DracoVector, spec: DracoMeshSpec): string {
  const h = createHash('sha256');
  h.update(new Uint8Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength));
  spec.attributes.forEach((a, k) => {
    const decoded = mesh.attributes.find((x) => x.uniqueId === v.ids[k]);
    assert.ok(decoded, `${v.name}: attribute ${a.name} (id ${v.ids[k]})`);
    const typed = TYPED[a.type].from(decoded.values);
    h.update(new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength));
  });
  return h.digest('hex');
}

/** Largest extent over the components of an attribute: the range Draco quantizes over. */
function extent(values: ArrayLike<number>, components: number): number {
  let range = 0;
  for (let c = 0; c < components; c++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = c; i < values.length; i += components) {
      lo = Math.min(lo, values[i]);
      hi = Math.max(hi, values[i]);
    }
    range = Math.max(range, hi - lo);
  }
  return range;
}

/**
 * The decoded mesh against the encoder's input. Draco reorders points and triangles and turns corners, so the
 * comparison is between sets of triangles over positions, not index by index: every decoded triangle must match an
 * input triangle (its corners in the same cyclic order, each within half a quantization step), and the input
 * triangles left over must be degenerate ones (a repeated index, or two corners at one position), which EdgeBreaker
 * drops. Then every other
 * attribute is compared corner by corner on the matched triangles, within its own quantization.
 */
function compareWithInput(mesh: DracoMesh, v: DracoVector, spec: DracoMeshSpec): void {
  const at = spec.attributes.findIndex((a) => a.name === 'POSITION');
  const pos = spec.attributes[at];
  const P = pos.values, I = spec.indices;
  const D = mesh.attributes.find((x) => x.uniqueId === v.ids[at])!.values;
  // Quantized positions within half a step; integer ones exactly.
  const tol = pos.bits ? (extent(P, 3) / (2 ** pos.bits - 1)) * 0.5 * 1.0001 + 1e-6 : 1e-6;
  const cell = tol * 8;
  const key = (x: number, y: number, z: number): string => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  const buckets = new Map<string, number[]>();
  const centroid = (src: ArrayLike<number>, a: number, b: number, c: number, k: number): number => (src[a * 3 + k] + src[b * 3 + k] + src[c * 3 + k]) / 3;
  for (let t = 0; t < I.length / 3; t++) {
    const k = key(centroid(P, I[t * 3], I[t * 3 + 1], I[t * 3 + 2], 0), centroid(P, I[t * 3], I[t * 3 + 1], I[t * 3 + 2], 1), centroid(P, I[t * 3], I[t * 3 + 1], I[t * 3 + 2], 2));
    let list = buckets.get(k);
    if (!list) buckets.set(k, (list = []));
    list.push(t);
  }
  const used = new Uint8Array(I.length / 3);
  const near = (p: number, q: number): boolean => Math.abs(D[p * 3] - P[q * 3]) <= tol && Math.abs(D[p * 3 + 1] - P[q * 3 + 1]) <= tol && Math.abs(D[p * 3 + 2] - P[q * 3 + 2]) <= tol;
  const match: [number, number][] = []; // per decoded triangle: input triangle and rotation
  const X = mesh.indices;
  for (let f = 0; f < X.length / 3; f++) {
    const [a, b, c] = [X[f * 3], X[f * 3 + 1], X[f * 3 + 2]];
    const cx = centroid(D, a, b, c, 0), cy = centroid(D, a, b, c, 1), cz = centroid(D, a, b, c, 2);
    let found: [number, number] | null = null;
    search: for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      for (const t of buckets.get(key(cx + dx * cell, cy + dy * cell, cz + dz * cell)) ?? []) {
        if (used[t]) continue;
        for (let r = 0; r < 3; r++) {
          if (near(a, I[t * 3 + r]) && near(b, I[t * 3 + (r + 1) % 3]) && near(c, I[t * 3 + (r + 2) % 3])) {
            found = [t, r];
            break search;
          }
        }
      }
    }
    assert.ok(found, `${v.name}: decoded triangle ${f} matches no input triangle`);
    used[found[0]] = 1;
    match.push(found);
  }
  for (let t = 0; t < used.length; t++) {
    if (used[t]) continue;
    const [a, b, c] = [I[t * 3], I[t * 3 + 1], I[t * 3 + 2]];
    const same = (p: number, q: number): boolean => P[p * 3] === P[q * 3] && P[p * 3 + 1] === P[q * 3 + 1] && P[p * 3 + 2] === P[q * 3 + 2];
    assert.ok(same(a, b) || same(b, c) || same(a, c), `${v.name}: input triangle ${t} (${a}, ${b}, ${c}) is missing from the decoded mesh`);
  }
  // Other attributes, corner by corner.
  spec.attributes.forEach((a, k) => {
    if (k === at) return;
    const decoded = mesh.attributes.find((x) => x.uniqueId === v.ids[k])!;
    const n = a.components;
    const bits = a.bits ?? 0;
    const step = bits > 0 ? extent(a.values, n) / (2 ** bits - 1) : 0;
    match.forEach(([t, r], f) => {
      for (let corner = 0; corner < 3; corner++) {
        const p = X[f * 3 + corner], q = I[t * 3 + (r + corner) % 3];
        const got = Array.from(decoded.values.subarray(p * n, p * n + n)), want = Array.from(a.values).slice(q * n, q * n + n);
        const label = `${v.name}: ${a.name} of triangle ${f}, corner ${corner}`;
        if (a.kind === 'NORMAL' && bits > 0) {
          // Octahedral quantization: within a few steps of a (2^bits − 2)-wide grid over the square.
          const dot = got[0] * want[0] + got[1] * want[1] + got[2] * want[2];
          const cross = Math.hypot(got[1] * want[2] - got[2] * want[1], got[2] * want[0] - got[0] * want[2], got[0] * want[1] - got[1] * want[0]);
          assert.ok(Math.atan2(cross, dot) <= 4 / (2 ** bits - 2), `${label}: ${got} against ${want}`);
        } else if (bits > 0) {
          for (let c = 0; c < n; c++) assert.ok(Math.abs(got[c] - want[c]) <= step * 0.5 * 1.0001 + 1e-6, `${label}: ${got} against ${want}`);
        } else {
          // Unquantized floats and integers come back exactly.
          assert.deepEqual(got, a.type === 'f32' ? want.map(Math.fround) : want, label);
        }
      }
    });
  });
}

test('reference streams from draco3d 1.5.9 decode as its decoder does, and to the encoder\'s input', () => {
  for (const v of VECTORS) {
    const spec = inputOf(v);
    const mesh = decode(unhex(v.data), v.faces, v.points);
    assert.deepEqual([...mesh.features].sort(), v.features, `${v.name}: features`);
    assert.equal(digest(mesh, v, spec), v.reference, `${v.name}: the reference decoder's output, bit for bit`);
    if (v.indices) {
      assert.deepEqual([...mesh.indices], v.indices, `${v.name}: indices`);
      v.ids.forEach((id, k) => assert.deepEqual([...mesh.attributes.find((x) => x.uniqueId === id)!.values], v.values![k], `${v.name}: attribute ${id}`));
    }
    // A stream changed by hand to alter its output matches the reference decoder, not the encoder's input.
    if (!v.altersOutput) compareWithInput(mesh, v, spec);
  }
});

test('the reference streams reach every bitstream feature the decoder implements', () => {
  const seen = new Set(VECTORS.flatMap((v) => v.features));
  for (const f of [
    'sequential uncompressed indices', 'standard edgebreaker', 'valence edgebreaker', 'topology splits', 'split symbols',
    'depth-first traversal', 'prediction-degree traversal', 'per-vertex attributes', 'per-corner attributes',
    'generic encoder', 'integer encoder', 'quantized encoder', 'normal encoder', 'difference prediction', 'parallelogram prediction',
    'constrained multi-parallelogram prediction', 'texture coordinates prediction', 'geometric normal prediction',
    'wrap transform', 'octahedron transform', 'raw symbols', 'tagged symbols', 'metadata',
  ]) assert.ok(seen.has(f), f);
  // Index widths: 8 and 16 bits in sequential streams, past 16 bits in an EdgeBreaker one.
  assert.ok(VECTORS.some((v) => v.features.includes('sequential uncompressed indices') && v.points < 256));
  assert.ok(VECTORS.some((v) => v.features.includes('sequential uncompressed indices') && v.points >= 256));
  assert.ok(VECTORS.some((v) => v.points > 65535));
});

// ---------------------------------------------------------------------------
// Hostile input

const byName = (name: string): DracoVector => VECTORS.find((v) => v.name === name)!;
const bytesOf = (name: string): Uint8Array => unhex(byName(name).data);

test('every truncation of a stream fails with GlbError', () => {
  for (const name of ['box speed 2', 'noise sequential', 'skinned sequential', 'holed speed 8', 'holed metadata speed 5', 'skinned speed 0', 'ring speed 4']) {
    const v = byName(name), data = unhex(v.data);
    // Every length up to 300 bytes, then every 13th: each section boundary of these streams is reached either way.
    for (let n = 0; n < data.length; n += n < 300 ? 1 : 13) {
      assert.throws(() => decode(data.subarray(0, n), v.faces, v.points), (e: unknown) => e instanceof GlbError, `${name} cut to ${n} bytes`);
    }
  }
});

test('the header: magic, version, encoder type and method, flags', () => {
  const v = byName('box speed 5'), good = unhex(v.data);
  const patched = (at: number, b: number): Uint8Array => {
    const out = good.slice();
    out[at] = b;
    return out;
  };
  refuses(() => decode(patched(4, 0x58), v.faces, v.points), /^does not start with DRACO$/);
  refuses(() => decode(patched(6, 1), v.faces, v.points), /^is bitstream version 2\.1; KHR_draco_mesh_compression uses version 2\.2$/);
  refuses(() => decode(patched(5, 1), v.faces, v.points), /^is bitstream version 1\.2; KHR_draco_mesh_compression uses version 2\.2$/);
  refuses(() => decode(patched(7, 0), v.faces, v.points), /^is a point cloud; KHR_draco_mesh_compression holds triangle meshes$/);
  refuses(() => decode(patched(7, 2), v.faces, v.points), /^has encoder type 2; the specification defines 0 \(point cloud\) and 1 \(triangular mesh\)$/);
  refuses(() => decode(patched(8, 2), v.faces, v.points), /^has encoder method 2; the specification defines 0 \(sequential\) and 1 \(EdgeBreaker\)$/);
  refuses(() => decode(patched(9, 1), v.faces, v.points), /^has header flags 0x1; the specification defines only the metadata flag 0x8000$/);
  refuses(() => decode(patched(11, 1), v.faces, v.points), /^uses the predictive EdgeBreaker traversal \(type 1\), which the specification names but does not define$/);
  refuses(() => decode(patched(11, 3), v.faces, v.points), /^has EdgeBreaker traversal type 3; the specification defines 0 \(standard\) and 2 \(valence\)$/);
});

/** The offset just past an EdgeBreaker stream's connectivity header (traversal byte and five counts). */
function headerEnd(data: Uint8Array): number {
  let pos = 12;
  for (let k = 0; k < 5; k++) {
    if (k === 2) {
      pos++;
      continue;
    }
    while (data[pos++] >= 0x80);
  }
  return pos;
}

/** The length of the LEB128 value at `pos`. */
function leb128Length(data: Uint8Array, pos: number): number {
  let n = 1;
  while (data[pos + n - 1] >= 0x80) n++;
  return n;
}

/** An EdgeBreaker stream with some of its connectivity header fields replaced. */
function edgebreakerWith(data: Uint8Array, change: Partial<Record<'vertices' | 'faces' | 'attributeData' | 'symbols' | 'splitSymbols', number>>): Uint8Array {
  let pos = 12;
  const varint = (): number => {
    let v = 0, shift = 0;
    for (;;) {
      const b = data[pos++];
      v += (b & 0x7f) * 2 ** shift;
      shift += 7;
      if (b < 0x80) return v;
    }
  };
  const f = { vertices: varint(), faces: varint(), attributeData: data[pos++], symbols: varint(), splitSymbols: varint() };
  Object.assign(f, change);
  return Uint8Array.from([...data.subarray(0, 12), ...leb128(f.vertices), ...leb128(f.faces), f.attributeData, ...leb128(f.symbols), ...leb128(f.splitSymbols), ...data.subarray(pos)]);
}

test('counts that the accessors or the rest of the header cannot allow fail before anything is allocated', () => {
  const v = byName('box speed 5'), data = unhex(v.data);
  refuses(() => decode(data, v.faces + 1, v.points), /^holds 48 triangles, but the indices accessor has 49$/);
  refuses(() => decode(data, v.faces, v.points + 1), /^holds 54 points, but the attribute accessors have 55$/);
  refuses(() => decode(edgebreakerWith(data, { faces: 0xffffffff }), v.faces, v.points), /^holds 4294967295 triangles, but the indices accessor has 48$/);
  refuses(() => decode(edgebreakerWith(data, { symbols: 49 }), v.faces, v.points), /^has 49 EdgeBreaker symbols for 48 triangles$/);
  refuses(() => decode(edgebreakerWith(data, { splitSymbols: 49 }), v.faces, v.points), /^has 49 split symbols among 48 symbols$/);
  refuses(() => decode(edgebreakerWith(data, { vertices: 0xffffffff }), v.faces, v.points), /^has 4294967295 vertices for \d+ EdgeBreaker symbols$/);
  refuses(() => decode(edgebreakerWith(data, { vertices: 3 }), v.faces, v.points), /^EdgeBreaker adds vertex \d+, past the \d+ the header allows$/);
  // A topology split that names a symbol past the stream's: box speed 5 has two, whose first source delta follows the header.
  assert.ok(v.features.includes('topology splits'));
  const splits = edgebreakerWith(data, {});
  const at = splits.length - (data.length - headerEnd(data));
  assert.ok(splits[at] > 0, 'the stream has topology splits');
  const far = Uint8Array.from([...splits.subarray(0, at + 1), ...leb128(500), ...splits.subarray(at + 1 + leb128Length(splits, at + 1))]);
  refuses(() => decode(far, v.faces, v.points), /^topology split 0 joins symbols 500 and -?\d+, outside the 48 symbols$/);
  const s = byName('box sequential'), seq = unhex(s.data);
  refuses(() => decode(seq, s.faces, s.points - 1), /^holds 54 points, but the attribute accessors have 53$/);
  // An index past the points: box sequential stores 8-bit indices after its 3-byte connectivity header.
  const bad = seq.slice();
  bad[11 + 3] = 54;
  refuses(() => decode(bad, s.faces, s.points), /^index 0 is 54, outside the 54 points$/);
});

/** The offset of a sequential stream's first attribute prediction byte (8-bit indices, one-byte unique ids). */
function firstPredictionByte(data: Uint8Array, faces: number): number {
  let pos = 11 + 3 + faces * 3; // header, num_faces, num_points, method; 8-bit indices
  const decoders = data[pos++];
  for (let i = 0; i < decoders; i++) {
    const n = data[pos++];
    pos += n * 5 + n; // five header bytes and one encoder type per attribute
  }
  return pos;
}

test('the bytes a stream has bound the triangles it can declare, before any array of that size exists', () => {
  /** Decodes with a budget that records each charge; refuses with `re`, having charged only `allowed` kinds. */
  const before = (data: Uint8Array, faces: number, points: number, re: RegExp, allowed: string[] = []): void => {
    const kinds: string[] = [];
    refuses(() => decodeDraco(data, { faces, points }, fail, { bytes: (n, what) => kinds.push(what), steps() {} }), re);
    assert.deepEqual(kinds.filter((k) => !allowed.includes(k)), [], kinds.join(', '));
  };
  // Uncompressed sequential indices: 100,000 triangles of 8-bit indices need 300,000 bytes after the header.
  const s = byName('box sequential'), seq = unhex(s.data);
  const many = Uint8Array.from([...seq.subarray(0, 11), ...leb128(100000), ...seq.subarray(12)]);
  before(many, 100000, s.points, /^the stream ends at byte \d+ while reading the indices \(300000 bytes from byte 16\)$/);
  // Standard EdgeBreaker: a symbol takes at least a bit, and box speed 5 has 14 bytes of them.
  const v = byName('box speed 5'), data = unhex(v.data);
  before(edgebreakerWith(data, { faces: 200, symbols: 200 }), 200, v.points, /^has 200 EdgeBreaker symbols, more than its symbol buffer of 14 bytes holds$/, ['topology splits']);
  // Every EdgeBreaker mesh: a triangle per symbol and one per corner left on the stack, here 48 symbols and 1 split.
  before(edgebreakerWith(data, { faces: 100 }), 100, v.points, /^has 100 triangles, more than 48 EdgeBreaker symbols and 1 topology splits can make$/);
  // A topology split takes two bytes.
  const wide = edgebreakerWith(data, { faces: 100000, symbols: 100000 });
  const at = headerEnd(wide);
  const splits = Uint8Array.from([...wide.subarray(0, at), ...leb128(50000), ...wide.subarray(at + leb128Length(wide, at))]);
  before(splits, 100000, v.points, /^has 50000 topology splits, more than the \d+ bytes left can describe$/);
});

test('attribute headers and prediction data the specification does not define fail with GlbError', () => {
  const s = byName('box sequential'), seq = unhex(s.data);
  const at = firstPredictionByte(seq, s.faces);
  const patched = (offset: number, b: number): Uint8Array => {
    const out = seq.slice();
    out[at + offset] = b;
    return out;
  };
  assert.equal(seq[at], 0, 'difference prediction');
  refuses(() => decode(patched(0, 0xfe), s.faces, s.points), /^attribute 0 has no prediction scheme \(-2\); the specification decodes no values for it$/);
  refuses(() => decode(patched(0, 3), s.faces, s.points), /^attribute 0 has prediction scheme 3, which the specification does not define$/);
  refuses(() => decode(patched(0, 1), s.faces, s.points), /^attribute 0 uses the parallelogram prediction, which needs EdgeBreaker connectivity$/);
  refuses(() => decode(patched(1, 2), s.faces, s.points), /^attribute 0 has prediction transform 2; the specification defines 1 \(wrap\) and 3 \(normal octahedron canonicalized\)$/);
  refuses(() => decode(patched(2, 0), s.faces, s.points), /^attribute 0 stores its values uncompressed, which the specification does not describe$/);
  // The normal octahedron transform on the three-component position: it would fill two values of each entry.
  refuses(() => decode(patched(1, 3), s.faces, s.points), /^attribute 0 uses the normal octahedron transform on 3 components; it transforms 2$/);
  // Attribute headers: 300 attributes in a decoder, zero components, an id used twice, an unknown encoder.
  const header = 11 + 3 + s.faces * 3 + 1;
  const withByte = (offset: number, b: number): Uint8Array => {
    const out = seq.slice();
    out[header + offset] = b;
    return out;
  };
  refuses(() => decode(Uint8Array.from([...seq.subarray(0, header), ...leb128(300), ...seq.subarray(header + 1)]), s.faces, s.points),
    /^attribute decoder 0 has 300 attributes, more than the rest of the stream can describe$/);
  refuses(() => decode(withByte(3, 0), s.faces, s.points), /^attribute 0 has 0 components; 1 to 16 are possible$/);
  refuses(() => decode(withByte(1 + 5 + 4, 0), s.faces, s.points), /^attribute id 0 is used twice$/);
});

/** The bytes a decode charges to its budget, summed by kind (attribute and decoder numbers dropped), and in all. */
function ledger(data: Uint8Array, faces: number, points: number): { kinds: Record<string, number>; total: number } {
  const kinds: Record<string, number> = {};
  let total = 0;
  decodeDraco(data, { faces, points }, fail, {
    bytes(n, what) {
      const kind = what.replace(/^attribute (decoder )?\d+ /, '');
      kinds[kind] = (kinds[kind] ?? 0) + n;
      total += n;
    },
    steps() {},
  });
  return { kinds, total };
}

test('every array the decoder allocates is charged to the budget before it exists', () => {
  // Sequential connectivity: the corner table and the point map, then each attribute's symbol table, symbols,
  // corrections, portable and dequantized values, and the values the accessors take; the indices last.
  const s = byName('box sequential'), seq = unhex(s.data);
  assert.deepEqual(ledger(seq, s.faces, s.points).kinds, {
    'corner table': 576, 'vertex table': 0, 'merged vertices': 0, 'point map': 216, 'symbol table': 4152, 'bit lengths': 216,
    symbols: 1512, corrections: 1512, 'portable values': 1512, prediction: 28, minimum: 20, 'dequantized values': 1080,
    values: 1728, indices: 576,
  });
  // EdgeBreaker, with a topology split and two attribute decoders on seams of their own: the splits, the corner and
  // vertex tables, the stacks and lists, the seams, each decoder's vertices, traversal and point map, the points.
  const e = byName('box speed 5'), eb = unhex(e.data);
  const { kinds, total } = ledger(eb, e.faces, e.points);
  assert.deepEqual(kinds, {
    'topology splits': 17, 'valence contexts': 24, 'corner table': 1152, 'vertex table': 324, 'EdgeBreaker stack': 64,
    'merged vertices': 64, 'attribute seams': 360, vertices: 2048, points: 720, traversal: 1632, 'point map': 648,
    'symbol table': 1956, 'bit lengths': 344, symbols: 1248, corrections: 1248, 'portable values': 1248, prediction: 48,
    minimum: 20, 'dequantized values': 816, values: 1728, indices: 576,
  });
  // A budget one byte short refuses at the last array, the indices, before it exists.
  let charged = 0;
  refuses(() => decodeDraco(eb, { faces: e.faces, points: e.points }, fail, {
    bytes(n, what) {
      charged += n;
      if (charged > total - 1) throw new GlbError(`over budget: ${what} (${n})`);
    },
    steps() {},
  }), /^over budget: indices \(576\)$/);
  // A position header that claims 16 components is charged for them, and refused, before its symbols exist.
  const greedy = seq.slice();
  greedy[11 + 3 + s.faces * 3 + 1 + 3] = 16;
  refuses(() => decodeDraco(greedy, { faces: s.faces, points: s.points }, fail, {
    bytes(n, what) {
      if (n > 3000) throw new GlbError(`over budget: ${what} (${n})`);
    },
    steps() {},
  }), /^over budget: attribute 0 symbols \(3456\)$/);
});

test('the decoder allocates only through its meter', () => {
  // Every typed array of the decoder is made by Meter (draco-entropy.ts), which charges it first; nothing else that
  // allocates in proportion to the stream is left.
  for (const file of ['draco.ts', 'draco-entropy.ts', 'draco-connectivity.ts', 'draco-attributes.ts', 'draco-prediction.ts']) {
    let text = readFileSync(new URL(`../../src/pack/${file}`, import.meta.url), 'utf8');
    if (file === 'draco-entropy.ts') {
      const meter = /\nexport class Meter \{[\s\S]*?\n\}\n/;
      assert.match(text, meter);
      text = text.replace(meter, '');
    }
    const found = text.match(/new (Big)?(Int|Uint|Float)(8|16|32|64|8Clamped)Array\(|(Int|Uint|Float)(8|16|32|64)Array\.(from|of)\(|new Array\(|Array\.from\(|\.slice\(|new ArrayBuffer\(/g);
    assert.equal(found, null, `${file} allocates outside the meter: ${found?.join(', ')}`);
  }
});

test('a decoder\'s data id must name a seam buffer, and bytes after the last attribute are ignored', () => {
  const v = byName('box speed 5'), data = unhex(v.data);
  // The attribute decoders' table: three decoders, the first on the positions' connectivity (data id 255, per vertex,
  // depth first), the next on seam buffer 0.
  const table = [3, 0xff, 0, 0, 0];
  const at = data.findIndex((_, i) => table.every((b, k) => data[i + k] === b));
  assert.ok(at > 0 && data.findIndex((_, i) => i > at && table.every((b, k) => data[i + k] === b)) < 0, 'one decoder table');
  const far = data.slice();
  far[at + 4] = 5;
  refuses(() => decode(far, v.faces, v.points), /^attribute decoder 1 follows attribute seams 5, but the stream has 2$/);
  const longer = Uint8Array.from([...data, 1, 2, 3]);
  assert.equal(digest(decode(longer, v.faces, v.points), v, inputOf(v)), v.reference);
});

test('metadata is skipped, to a bounded depth', () => {
  const v = byName('holed metadata speed 5');
  assert.ok(v.features.includes('metadata'));
  // A stream that is only a header and metadata nested 40 levels deep.
  const deep: number[] = [...new TextEncoder().encode('DRACO'), 2, 2, 1, 1, 0x00, 0x80, ...leb128(0)];
  for (let i = 0; i < 40; i++) deep.push(...leb128(0), ...leb128(1), 1, 0x6b);
  deep.push(0, 0);
  refuses(() => decode(Uint8Array.from(deep), 1, 3), /^metadata nests deeper than 32 levels$/);
});

test('streams with random bytes changed decode or fail with GlbError, and nothing else', () => {
  const rand = mulberry32(2026);
  let refused = 0, decoded = 0;
  for (const v of VECTORS) {
    if (v.points > 1000) continue;
    const good = unhex(v.data);
    for (let k = 0; k < 40; k++) {
      const data = good.slice();
      for (let m = 1 + Math.floor(rand() * 3); m > 0; m--) data[Math.floor(rand() * data.length)] = Math.floor(rand() * 256);
      try {
        decode(data, v.faces, v.points);
        decoded++;
      } catch (e) {
        assert.ok(e instanceof GlbError, `${v.name}, mutation ${k}: ${(e as Error).stack}`);
        refused++;
      }
    }
  }
  // A changed byte inside the value data often decodes to other values: that is fine, as long as nothing else throws.
  assert.ok(refused > 100 && decoded > 100, `${refused} refused, ${decoded} decoded`);
});

test('a POSITION held by the normal encoder is never read as positions', () => {
  // One triangle; POSITION (3 components) stored with the normal encoder, so two octahedral values per entry, and a
  // TEXCOORD predicted from positions. Read as three per entry, the positions ran past their end into NaN.
  const orientation = encodeRabs([true], 128);
  const data = separateTriangles(1, 0, [
    1, 0xff, 0, 0, ...leb128(2), 0, 9, 3, 0, 0, 3, 9, 2, 0, 1, 3, 2,
    0, 1, 1, ...encodeRawSymbols([0, 0, 2, 2, 0, 0]), ...i32(0), ...i32(10),
    5, 1, 1, ...encodeRawSymbols([0, 0, 2, 0, 0, 0]), ...i32(1), 128, ...leb128(orientation.length), ...orientation, ...i32(0), ...i32(10),
    8, ...f32(0), ...f32(0), ...f32(1), 8,
  ]);
  refuses(() => decode(data, 1, 3), /^attribute decoder 0 predicts from positions, but no 3-component integer or quantized POSITION attribute is decoded before it$/);
});

/** A hostile case of draco-hostile.ts in a process of its own: how it ended, its decode's processor time, peak memory. */
function hostile(name: string, size: number, budget?: number | 'control', steps?: number): { outcome: string; ms: number; rss: number; charged: number } {
  const script = fileURLToPath(new URL('./draco-hostile.ts', import.meta.url));
  const args = [script, name, String(size), ...(budget === undefined ? [] : [String(budget)]), ...(steps === undefined ? [] : [String(steps)])];
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, `${name} ${size}: ${run.stderr || run.signal}`);
  return JSON.parse(run.stdout);
}
const MB = 1 << 20;

test('a symbol table costs what its bytes and the symbols it serves pay for', () => {
  // 8,000 attributes of one triangle, each with a one-symbol table of precision 2^20 in 8 bytes of input. A look-up
  // table of 2^20 entries for each of their three symbols took 4 MiB apiece: 32 GiB filled, 190 MB more memory at
  // its peak and 2.9 s of processor time.
  const data = manyTables(8000, 14);
  const kinds = new Map<string, number>();
  decodeDraco(data, { faces: 1, points: 3 }, fail, {
    bytes(n, what) {
      const kind = what.replace(/^attribute \d+ /, '');
      kinds.set(kind, (kinds.get(kind) ?? 0) + n);
    },
    steps() {},
  });
  assert.equal(kinds.get('symbol table'), 8000 * 12, 'one entry of value, probability and sum per table');
  assert.equal(kinds.get('symbol look-up table'), undefined);
  const control = hostile('tables', 8000, 'control'), run = hostile('tables', 8000);
  assert.equal(run.outcome, 'decoded');
  assert.ok(run.rss - control.rss < 48 * MB, `peak memory grew by ${((run.rss - control.rss) / MB).toFixed(1)} MB`);
  assert.ok(run.ms < 500, `the decode took ${run.ms.toFixed(0)} ms`);
});

test('a stream of a few kilobytes that declares millions of triangles meets the budget before its arrays exist', () => {
  // 4,000,000 separate triangles and one uint8 attribute in 2,917 bytes: a valence stream codes any count of symbols
  // with a one-symbol table at no cost. Its output, 96 MB, fits a budget of 100 MiB; when only the output was
  // charged, the decode went on to 2.4 s of processor time and 650 MB more memory at its peak.
  const control = hostile('faces', 4000000, 'control'), run = hostile('faces', 4000000, 100 * MB);
  assert.match(run.outcome, /^over budget: /);
  assert.ok(run.rss - control.rss < 120 * MB, `peak memory grew by ${((run.rss - control.rss) / MB).toFixed(1)} MB`);
  assert.ok(run.ms < 500, `the decode took ${run.ms.toFixed(0)} ms`);
});

test('attribute decoders without attributes, and seams that no decoder follows, are refused before they cost more', () => {
  // A decoder without attributes, after the connectivity of 1,000,000 separate triangles (761 bytes): refused once
  // its header is read, with only the connectivity charged.
  const kinds = new Set<string>();
  refuses(() => decodeDraco(separateTriangles(1000000, 0, [1, 255, 0, 0, 0]), { faces: 1000000, points: 3000000 }, fail, {
    bytes: (n, what) => kinds.add(what),
    steps() {},
  }), /^attribute decoder 0 has no attributes$/);
  assert.ok(kinds.has('corner table') && [...kinds].every((k) => !/^(attribute|points|indices)/.test(k)), [...kinds].join(', '));
  // Two seam buffers, and one decoder that follows the first: the second would cost a flag per corner and vertex.
  const attribute = [4, 2, 1, 0, 0, 1, 0, 1, 1, ...constantSymbols(0), ...i32(0), ...i32(0)];
  const unused = separateTriangles(10, 2, [1, 0, 1, 0, 1, ...attribute]);
  refuses(() => decode(unused, 10, 30), /^the stream has attribute seams 1, which no attribute decoder follows$/);
  assert.equal(decode(separateTriangles(10, 1, [1, 0, 1, 0, 1, ...attribute]), 10, 30).attributes.length, 1);
  // The reviewer's streams, each in a process of its own. 255 decoders without attributes, each on a seam buffer of
  // its own, over 20,000 separate triangles (1,589 bytes): they took 3.1 s and 312 MB at the peak.
  const empty = hostile('empty decoders', 20000), emptyControl = hostile('empty decoders', 20000, 'control');
  assert.equal(empty.outcome, 'attribute decoder 0 has no attributes');
  assert.ok(empty.rss - emptyControl.rss < 32 * MB, `peak memory grew by ${((empty.rss - emptyControl.rss) / MB).toFixed(1)} MB`);
  assert.ok(empty.ms < 300, `the decode took ${empty.ms.toFixed(0)} ms`);
  // The same over 60,000 triangles in a GLB packed with the default budget: 6.1 s and 1,002 MB at the peak.
  const glb = hostile('empty decoders glb', 60000), glbControl = hostile('empty decoders glb', 60000, 'control');
  assert.equal(glb.outcome, "d.glb: meshes[0].primitives[0] ('m') (KHR_draco_mesh_compression): attribute decoder 0 has no attributes");
  assert.ok(glb.rss - glbControl.rss < 32 * MB, `peak memory grew by ${((glb.rss - glbControl.rss) / MB).toFixed(1)} MB`);
  assert.ok(glb.ms < 300, `the pack took ${glb.ms.toFixed(0)} ms`);
  // With one real attribute in each of the 255 decoders the stream is valid, and its working arrays several times
  // its 61 MB of output: a 64 MiB budget refuses it at the array that would pass the budget. When only the output was
  // charged, it decoded on to 400 MB more memory at its peak.
  const real = hostile('decoders', 20000, 64 * MB), realControl = hostile('decoders', 20000, 'control');
  assert.match(real.outcome, /^over budget: /);
  assert.ok(real.rss - realControl.rss < 100 * MB, `peak memory grew by ${((real.rss - realControl.rss) / MB).toFixed(1)} MB`);
});

test('every loop whose length the stream gives is charged to the budget in steps before it runs', () => {
  /** The steps a decode charges, summed by kind, and in all. */
  const steps = (data: Uint8Array, faces: number, points: number): { kinds: Record<string, number>; total: number } => {
    const kinds: Record<string, number> = {};
    let total = 0;
    decodeDraco(data, { faces, points }, fail, {
      bytes() {},
      steps(n, what) {
        const kind = what.replace(/^attribute (decoder )?\d+ /, '');
        kinds[kind] = (kinds[kind] ?? 0) + n;
        total += n;
      },
    });
    return { kinds, total };
  };
  const s = byName('box sequential');
  assert.deepEqual(steps(unhex(s.data), s.faces, s.points).kinds, {
    'the indices': 144, 'point map': 54, symbols: 810, corrections: 378, 'portable values': 162, values: 594, indices: 144,
  });
  // EdgeBreaker adds the corner table, the splits, the seams, each decoder's vertices, traversal and point map, the
  // points, and the walks around vertices, in blocks of 4,096.
  const e = byName('box speed 5'), eb = unhex(e.data);
  const { kinds, total } = steps(eb, e.faces, e.points);
  assert.deepEqual(kinds, {
    'topology splits': 3, 'corner table': 444, 'walks around vertices': 4096, 'the start faces': 1, 'attribute seams': 432,
    'vertex table': 36, vertices: 648, points: 1260, traversal: 288, 'point map': 756, symbols: 700, corrections: 312,
    'portable values': 140, values: 528, indices: 144,
  });
  let taken = 0;
  refuses(() => decodeDraco(eb, { faces: e.faces, points: e.points }, fail, {
    bytes() {},
    steps(n, what) {
      taken += n;
      if (taken > total - 1) throw new GlbError(`over steps: ${what} (${n})`);
    },
  }), /^over steps: indices \(144\)$/);
  // 255 decoders with one attribute each, each on a seam buffer of its own, over 20,000 separate triangles (7,836
  // bytes): the seams alone are 60,000 corners times 256 steps. Under a budget of 2^23 steps the stream is refused
  // before that loop; when only the walks were charged it decoded on, 1.6 s and 440 MB more memory at its peak.
  const run = hostile('decoders', 20000, Infinity, 1 << 23), control = hostile('decoders', 20000, 'control');
  assert.match(run.outcome, /^over steps: attribute seams \(15360000\)/);
  assert.ok(run.ms < 300, `the decode took ${run.ms.toFixed(0)} ms`);
  assert.ok(run.rss - control.rss < 64 * MB, `peak memory grew by ${((run.rss - control.rss) / MB).toFixed(1)} MB`);
});

test('prediction degree starts a fresh traversal at each attribute seam', () => {
  // Keep the closed box topology, replace both seam sets with one that cuts
  // every edge. Every face must now visit next, previous, tip independently.
  const box = byName('box speed 5'), data = unhex(box.data);
  const seam = data.findIndex((b, i) => b === 0xc0 && data[i + 1] === 9);
  assert.ok(seam > 14);
  const prefix = data.slice(0, seam);
  prefix[14] = 1;
  const bits = encodeRabs(new Array<boolean>(box.faces * 3 / 2).fill(true), 128);
  const corners = box.faces * 3;
  const bytes = Uint8Array.from([...prefix, 128, ...leb128(bits.length), ...bits,
    1, 0, 1, 1, // one decoder on seam set 0, per corner, prediction degree
    1, 4, 9, 1, 0, 0, 0, // one generic scalar float, id 0, raw
    ...Array.from({ length: corners }, (_, i) => f32(i)).flat()]);
  const mesh = decode(bytes, box.faces, corners);
  const values = mesh.attributes[0].values;
  for (let c = 0; c < corners; c += 3) {
    assert.deepEqual([0, 1, 2].map(i => values[mesh.indices[c + i]]), [c + 2, c, c + 1]);
  }
});
