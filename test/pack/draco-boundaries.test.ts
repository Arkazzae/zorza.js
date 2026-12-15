import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlbError } from '../../src/pack/glb.ts';
import { decodeEdgebreakerConnectivity, decodeSequentialConnectivity } from '../../src/pack/draco-connectivity.ts';
import { DracoReader } from '../../src/pack/draco-entropy.ts';
import {
  computeOriginalValues, MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM, MESH_PREDICTION_GEOMETRIC_NORMAL,
  MESH_PREDICTION_TEX_COORDS_PORTABLE, PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED, PREDICTION_TRANSFORM_WRAP,
  readTransform,
} from '../../src/pack/draco-prediction.ts';
import type { PredictionMesh } from '../../src/pack/draco-prediction.ts';
import { encodeRabs, encodeRawSymbols, leb128 } from './draco-encode.ts';
import { constantSymbols, i32 } from './draco-streams.ts';

const fail = (message: string): never => { throw new GlbError(message); };
const reader = (bytes: number[] = []): DracoReader => new DracoReader(Uint8Array.from(bytes), fail);
const wrap = () => readTransform(reader([...i32(-100), ...i32(100)]), PREDICTION_TRANSFORM_WRAP, 'test');
const octahedron = () => readTransform(reader([...i32(255), ...i32(127)]), PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED, 'test');

test('compressed sequential indices add and subtract their deltas across triangle boundaries', () => {
  // Start at zero, then +2, +3, −4, 0, +3, −4.
  const data = encodeRawSymbols([4, 6, 9, 0, 6, 9]);
  const r = reader([2, 6, 0, ...data, 0xff]);
  const mesh = decodeSequentialConnectivity(r, { faces: 2, points: 6 });
  assert.deepEqual([...mesh.cornerVertex], [2, 5, 1, 1, 4, 0]);
  assert.ok(r.features.has('sequential compressed indices'));
  assert.equal(r.u8('next field'), 0xff);
});

test('uncompressed sequential indices take the width on both sides of each point-count boundary', () => {
  const cases: { points: number; indices: number[]; bytes: number[] }[] = [
    { points: 255, indices: [1, 254, 17], bytes: [1, 254, 17] },
    { points: 256, indices: [1, 255, 17], bytes: [1, 0, 255, 0, 17, 0] },
    { points: 0xffff, indices: [260, 0xfffe, 17], bytes: [4, 1, 0xfe, 0xff, 17, 0] },
    { points: 0x10000, indices: [260, 0xffff, 17], bytes: [0x84, 2, 0xff, 0xff, 3, 17] },
    { points: 0x1fffff, indices: [260, 0x1ffffe, 17], bytes: [0x84, 2, 0xfe, 0xff, 0x7f, 17] },
    { points: 0x200000, indices: [260, 0x1fffff, 17], bytes: [4, 1, 0, 0, 0xff, 0xff, 0x1f, 0, 17, 0, 0, 0] },
  ];
  for (const { points, indices, bytes } of cases) {
    // Decode just one face, so testing a width boundary does not require millions of attribute values.
    const r = reader([1, ...leb128(points), 1, ...bytes, 0xff]);
    assert.deepEqual([...decodeSequentialConnectivity(r, { faces: 1, points }).cornerVertex], indices, `${points} points`);
    assert.equal(r.u8('next field'), 0xff);
  }
});

test('EdgeBreaker uses its last valence context for 7 and for larger valences', () => {
  // A fan of nine triangles: E starts the fan, then each R adds one neighbour to vertex 1.
  // The next R is read once in each context 2 to 6, then three times in context 7.
  const faces = 9, points = faces + 2;
  const start = encodeRabs([false], 255);
  const r = reader([
    2, points, faces, 0, faces, 0, 0,
    255, start.length, ...start,
    ...[1, 1, 1, 1, 1, 3].flatMap((count) => [count, ...constantSymbols(3, 2)]),
    0xff,
  ]);
  const expected = Array.from({ length: faces }, (_, face) => [face === 0 ? 0 : face + 1, 1, face + 2]).flat();
  assert.deepEqual([...decodeEdgebreakerConnectivity(r, { faces, points }).cornerVertex], expected);
  assert.equal(r.u8('next field'), 0xff);
});

test('equal decoded neighbour UVs need neither positions nor an orientation bit', () => {
  const meter = reader().meter;
  const mesh: PredictionMesh = {
    entryCorner: Int32Array.of(0, 1, 2), vertexEntry: Int32Array.of(0, 1, 2), cornerVertex: Int32Array.of(0, 1, 2),
    opposite: () => -1, position: () => fail('equal UVs must not read positions'), meter,
  };
  const uv = computeOriginalValues(MESH_PREDICTION_TEX_COORDS_PORTABLE, { transform: wrap(), orientations: new Uint8Array() },
    Int32Array.of(4, 9, 0, 0, 2, -3), 3, 2, mesh, meter, fail, 'UV');
  assert.deepEqual([...uv], [4, 9, 4, 9, 6, 6]);
});

test('a negative multi-parallelogram average truncates toward zero', () => {
  const meter = reader().meter;
  // Entries A, B, C, P, Q, D. The fan at D has two opposite faces, across AB and BC.
  const opposite = [6, 5, -1, 9, -1, 1, 0, -1, -1, 3, -1, -1];
  const mesh: PredictionMesh = {
    entryCorner: Int32Array.of(1, 2, 5, 6, 9, 0), vertexEntry: Int32Array.of(0, 1, 2, 3, 4, 5),
    cornerVertex: Int32Array.of(5, 0, 1, 5, 1, 2, 3, 1, 0, 4, 2, 1),
    opposite: (corner) => opposite[corner], position: () => fail('parallelograms only read topology and values'), meter,
  };
  const value = computeOriginalValues(MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM, {
    transform: wrap(), creases: [new Uint8Array(), Uint8Array.of(0, 0), new Uint8Array(), new Uint8Array()],
  }, Int32Array.of(-1, 1, -2, 2, 0, 0), 6, 1, mesh, meter, fail, 'parallelogram');
  // A + B − P = −1, B + C − Q = −2. The mean is −1.5, which predicts −1.
  assert.deepEqual([...value], [-1, 0, -2, 0, 0, -1]);
});

test('geometric normal prediction scales large areas and assigns positive remainder when z is zero', () => {
  const normals = (positions: number[][], flips: Uint8Array): Int32Array => {
    const meter = reader().meter;
    const mesh: PredictionMesh = {
      entryCorner: Int32Array.of(0, 1, 2), vertexEntry: Int32Array.of(0, 1, 2), cornerVertex: Int32Array.of(0, 1, 2),
      opposite: () => -1, position: (entry, out) => {
        for (let i = 0; i < 3; i++) out[i] = positions[entry][i];
      }, meter,
    };
    return computeOriginalValues(MESH_PREDICTION_GEOMETRIC_NORMAL, { transform: octahedron(), flips },
      new Int32Array(6), 3, 2, mesh, meter, fail, 'normal');
  };
  // Cross product (630000126, 640000129, 0). Halving and truncating gives ratio 63:64.
  assert.deepEqual([...normals([[0, 0, 0], [0, 0, 1], [640_000_129, -630_000_126, 0]], new Uint8Array(3))],
    [191, 127, 191, 127, 191, 127]);
  // Cross product (1, 1, 0) assigns the final unit of L1 length to positive z.
  assert.deepEqual([...normals([[0, 0, 0], [0, 0, 1], [1, -1, 0]], new Uint8Array(3))],
    [190, 128, 190, 128, 190, 128]);
  // Flipping a positive X normal puts it at the canonical far corner of the octahedron.
  assert.deepEqual([...normals([[0, 0, 0], [0, 0, 1], [0, -1, 0]], Uint8Array.of(0, 1, 0))],
    [127, 127, 254, 254, 127, 127]);
  // An area of (2^32−1)² along X wraps to a negative signed 64-bit value.
  const lo = -0x80000000, hi = 0x7fffffff;
  assert.deepEqual([...normals([[0, lo, hi], [0, lo, lo], [0, hi, lo]], new Uint8Array(3))],
    [254, 254, 254, 254, 254, 254]);
});
