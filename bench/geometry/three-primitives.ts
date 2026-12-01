// The primitive generators of src/asset/primitives.ts against three.js r187's geometry classes, from the vendored
// three (sh bench/fetch-vendors.sh), in Node:
//
//   node bench/geometry/three-primitives.ts           # compare every case, print the largest differences
//   node bench/geometry/three-primitives.ts --write   # also write fingerprints of three's arrays to test/asset/three-primitives.json
//
// Every case calls the same generator with the same arguments on both sides and compares positions, normals and
// indices (three's non-indexed polyhedra count as indices 0, 1, 2, …), material groups, and uvs with v flipped
// (Zorza's is 1 − three's float32 v; src/asset/primitives.ts says why), and says whether the float32 arrays are
// equal bit for bit. The JSON keeps a fingerprint of each case's arrays from three: the vertex and index counts, the
// groups, a digest of the indices (integers, exact on every machine) and three weighted sums of each float array
// (uvs flipped), which test/asset/primitives.test.ts compares within a tolerance, since Math.sin and the other
// functions the generators call may differ in the last bit between JavaScript engines. So the test checks the
// layouts without the vendored engines (which nothing outside bench/ imports); with them present it also compares
// live and bit for bit, through referenceArrays() below. Exits 1 when a case differs by more than the tolerance.

import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as primitives from '../../src/asset/primitives.ts';
import { catmullRomCurve, cubicBezierCurve, quadraticBezierCurve, type Curve, type CurveType } from '../../src/asset/curves.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const THREE = join(HERE, '..', '.vendor', 'node_modules', 'three', 'build', 'three.core.js');
/** Where --write puts three's arrays. */
export const FIXTURE = join(HERE, '..', '..', 'test', 'asset', 'three-primitives.json');

/** A curve argument as JSON: the curve classes of both engines are made from it. */
export type CurveSpec =
  | { catmullRom: [points: number[][], closed: boolean, curveType: CurveType, tension: number] }
  | { quadratic: number[][] }
  | { cubic: number[][] };

/** A generator call: its name in primitives.ts (three's class is the name capitalised + 'Geometry'), its arguments. */
export interface Case {
  readonly fn: string;
  /** JSON; null stands for an argument left out (its default); a tube's path is a CurveSpec, a lathe's points pairs. */
  readonly args: readonly unknown[];
}

const helix = (n: number): number[][] => Array.from({ length: n }, (_, i) => [Math.cos(i * 0.9) * 1.2, i * 0.35, Math.sin(i * 0.9) * 1.2]);

/** Defaults, cut and partial shapes, several segment counts; small, so the JSON stays small. */
export const CASES: readonly Case[] = [
  { fn: 'box', args: [] },
  { fn: 'box', args: [1.5, 2, 0.75, 3, 2, 1] },
  { fn: 'box', args: [-1, 1, 2, 1, 1, 2] },
  { fn: 'plane', args: [2, 1, 3, 2] },
  { fn: 'circle', args: [1.5, 7, 0.3, 4] },
  { fn: 'ring', args: [0.4, 1.2, 9, 2, 0.5, 5] },
  { fn: 'sphere', args: [1.5, 8, 5] },
  { fn: 'sphere', args: [1, 8, 5, 0.4, 4, 0.3, 2] },
  { fn: 'cylinder', args: [0.5, 1, 2, 7, 3] },
  { fn: 'cylinder', args: [1, 0.5, 1.5, 6, 1, true, 0.5, 4] },
  { fn: 'cone', args: [1, 2, 9, 2] },
  { fn: 'capsule', args: [0.5, 1.2, 3, 7, 2] },
  { fn: 'capsule', args: [] },
  { fn: 'torus', args: [1, 0.3, 5, 9] },
  { fn: 'torus', args: [1.2, 0.4, 4, 7, 4, 0.5, 3] },
  { fn: 'torusKnot', args: [1, 0.3, 12, 4, 2, 3] },
  { fn: 'torusKnot', args: [1, 0.25, 15, 3, 3, 5] },
  { fn: 'lathe', args: [] },
  { fn: 'lathe', args: [[[0.2, -1], [0.6, -0.6], [0.5, 0], [0.8, 0.7], [0, 1]], 7, 0.3, 5] },
  { fn: 'tube', args: [null, 12, 0.3, 5] },
  { fn: 'tube', args: [{ catmullRom: [[[0, 0, 0], [1, 1, 0], [2, 0, 1], [3, 1, 2]], false, 'centripetal', 0.5] }, 14, 0.2, 5] },
  { fn: 'tube', args: [{ catmullRom: [[[0, 0, 0], [1, 0.5, 0], [1, 1, 1], [0, 1, 1.2]], true, 'chordal', 0.5] }, 12, 0.15, 5, true] },
  { fn: 'tube', args: [{ catmullRom: [helix(6), false, 'catmullrom', 0.3] }, 15, 0.1, 3] },
  { fn: 'tube', args: [{ cubic: [[0, 0, 0], [0, 2, 0], [2, 2, 1], [2, 0, 1]] }, 10, 0.2, 4] },
  { fn: 'tube', args: [{ quadratic: [[0, 0, 0], [0, 0, 2], [1, 1, 2]] }, 9, 0.25, 3] },
  { fn: 'tetrahedron', args: [] },
  { fn: 'tetrahedron', args: [1.5, 1] },
  { fn: 'octahedron', args: [1, 0] },
  { fn: 'octahedron', args: [1, 2] },
  { fn: 'icosahedron', args: [1, 0] },
  { fn: 'icosahedron', args: [2, 1] },
  { fn: 'dodecahedron', args: [1, 0] },
  { fn: 'dodecahedron', args: [1, 1] },
];

/** Arrays of one generated geometry: Zorza's uvs as generated, three's as three gives them. */
export interface Arrays {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly groups: readonly { start: number; count: number; materialIndex: number }[];
}

const curveOf = (spec: CurveSpec): Curve => {
  if ('catmullRom' in spec) return catmullRomCurve(spec.catmullRom[0], spec.catmullRom[1], spec.catmullRom[2], spec.catmullRom[3]);
  if ('quadratic' in spec) return quadraticBezierCurve(spec.quadratic[0], spec.quadratic[1], spec.quadratic[2]);
  return cubicBezierCurve(spec.cubic[0], spec.cubic[1], spec.cubic[2], spec.cubic[3]);
};

/** Zorza's arrays for a case. */
export function zorzaArrays(c: Case): Arrays {
  const args = c.args.map((a, i) => {
    if (a === null) return undefined;
    if (c.fn === 'tube' && i === 0) return curveOf(a as CurveSpec);
    return a;
  });
  const fn = (primitives as unknown as Record<string, (...a: unknown[]) => primitives.Geometry>)[c.fn];
  if (typeof fn !== 'function') throw new Error(`no generator ${c.fn}`);
  return fn(...args);
}

/** The vendored three.js (build/three.core.js), or null when bench/.vendor is absent. */
export async function loadThree(): Promise<Record<string, any> | null> {
  if (!existsSync(THREE)) return null;
  return await import(pathToFileURL(THREE).href) as Record<string, any>;
}

/** three's arrays for a case: its float32 attributes as they are, indices 0, 1, 2, … for a non-indexed geometry. */
export function referenceArrays(three: Record<string, any>, c: Case): Arrays {
  const v3 = (p: number[]): unknown => new three.Vector3(p[0], p[1], p[2]);
  const args = c.args.map((a, i) => {
    if (a === null) return undefined;
    if (c.fn === 'tube' && i === 0) {
      const spec = a as CurveSpec;
      if ('catmullRom' in spec) return new three.CatmullRomCurve3(spec.catmullRom[0].map(v3), spec.catmullRom[1], spec.catmullRom[2], spec.catmullRom[3]);
      if ('quadratic' in spec) return new three.QuadraticBezierCurve3(...spec.quadratic.map(v3));
      return new three.CubicBezierCurve3(...spec.cubic.map(v3));
    }
    if (c.fn === 'lathe' && i === 0) return (a as number[][]).map(p => new three.Vector2(p[0], p[1]));
    return a;
  });
  const cls = three[c.fn[0].toUpperCase() + c.fn.slice(1) + 'Geometry'];
  const g = new cls(...args);
  const position = g.getAttribute('position').array as Float32Array;
  const count = position.length / 3;
  const indices = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, i) => i);
  return {
    positions: Float32Array.from(position),
    normals: Float32Array.from(g.getAttribute('normal').array as Float32Array),
    uvs: Float32Array.from(g.getAttribute('uv').array as Float32Array),
    indices,
    groups: (g.groups as { start: number; count: number; materialIndex: number }[]).map(x => ({ start: x.start, count: x.count, materialIndex: x.materialIndex })),
  };
}

/** Largest differences between Zorza's arrays and three's (uvs compared as u, 1 − v), and whether the rest is equal. */
export interface Difference {
  readonly vertices: [zorza: number, three: number];
  readonly position: number;
  readonly normal: number;
  readonly uv: number;
  /** Float32 values of positions and normals that are not bit-identical. */
  readonly inexact: number;
  readonly indices: boolean;
  readonly groups: boolean;
}

export function compare(ours: Arrays, three: Arrays): Difference {
  const n = ours.positions.length / 3, m = three.positions.length / 3;
  let position = n === m ? 0 : Infinity, normal = n === m ? 0 : Infinity, uv = n === m ? 0 : Infinity, inexact = 0;
  if (n === m) {
    for (let i = 0; i < n * 3; i++) {
      position = Math.max(position, Math.abs(ours.positions[i] - three.positions[i]));
      normal = Math.max(normal, Math.abs(ours.normals[i] - three.normals[i]));
      if (ours.positions[i] !== three.positions[i] && !(ours.positions[i] === 0 && three.positions[i] === 0)) inexact++;
      if (ours.normals[i] !== three.normals[i] && !(ours.normals[i] === 0 && three.normals[i] === 0)) inexact++;
    }
    for (let i = 0; i < n; i++) {
      uv = Math.max(uv, Math.abs(ours.uvs[i * 2] - three.uvs[i * 2]), Math.abs(ours.uvs[i * 2 + 1] - (1 - three.uvs[i * 2 + 1])));
    }
  }
  const indices = ours.indices.length === three.indices.length && ours.indices.every((v, i) => v === three.indices[i]);
  const groups = JSON.stringify(ours.groups) === JSON.stringify(three.groups);
  return { vertices: [n, m], position, normal, uv, inexact, indices, groups };
}

/** What the test accepts: positions and normals within 1e-6 (they are bit-identical here), uvs within 1e-6. */
export const TOLERANCE = 1e-6;

export const passes = (d: Difference): boolean =>
  d.vertices[0] === d.vertices[1] && d.position <= TOLERANCE && d.normal <= TOLERANCE && d.uv <= TOLERANCE && d.indices && d.groups;

/** A short SHA-256 digest of an array's bytes (little-endian, as every platform the engine runs on stores them). */
export const digest = (a: Float32Array | Uint32Array): string =>
  createHash('sha256').update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest('hex').slice(0, 24);

/** Digests of a geometry's arrays and their counts, for a comparison bit for bit; `flipV` turns three's uvs into Zorza's. */
export function digestsOf(a: Arrays, flipV: boolean): { vertices: number; indices: number; digests: Record<string, string> } {
  const uvs = Float32Array.from(a.uvs);
  if (flipV) for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
  return {
    vertices: a.positions.length / 3,
    indices: a.indices.length,
    digests: { positions: digest(a.positions), normals: digest(a.normals), uvs: digest(uvs), indices: digest(a.indices) },
  };
}

/** The multipliers of the three weight sequences of a fingerprint (the primes of xxHash). */
const MULTIPLIERS = [2654435761, 2246822519, 3266489917];

/**
 * Three sums of `a[i] · w(i)`, with weights in [−0.5, 0.5) from integer hashes of i, so a value that moved, or two
 * that swapped places, changes them; a difference in the last bit of a few values does not, beyond SUM_TOLERANCE.
 */
export function weightedSums(a: ArrayLike<number>): number[] {
  return MULTIPLIERS.map(m => {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * ((((i + 1) * m) % 4294967296) / 4294967296 - 0.5);
    return sum;
  });
}

/** How far a fingerprint's sum may be from the generator's: float32 rounding of a few hundred values, with room. */
export const SUM_TOLERANCE = 1e-4;

/** What the JSON keeps of one case. */
export interface Fingerprint {
  readonly vertices: number;
  readonly indices: number;
  readonly indexDigest: string;
  readonly sums: { readonly positions: number[]; readonly normals: number[]; readonly uvs: number[] };
  readonly groups: readonly { start: number; count: number; materialIndex: number }[];
}

/** A geometry's fingerprint; `flipV` turns three's uvs into Zorza's. */
export function fingerprintOf(a: Arrays, flipV: boolean): Fingerprint {
  const uvs = Float32Array.from(a.uvs);
  if (flipV) for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
  return {
    vertices: a.positions.length / 3,
    indices: a.indices.length,
    indexDigest: digest(a.indices),
    sums: { positions: weightedSums(a.positions), normals: weightedSums(a.normals), uvs: weightedSums(uvs) },
    groups: a.groups,
  };
}

async function main(): Promise<void> {
  const three = await loadThree();
  if (!three) {
    console.error(`three.js is not vendored (${THREE}): run sh bench/fetch-vendors.sh`);
    process.exit(2);
  }
  const write = process.argv.includes('--write');
  let failed = 0;
  const rows: string[] = [];
  const fixture: unknown[] = [];
  for (const c of CASES) {
    const ref = referenceArrays(three, c);
    const ours = zorzaArrays(c);
    const d = compare(ours, ref);
    const bits = JSON.stringify(digestsOf(ours, false).digests) === JSON.stringify(digestsOf(ref, true).digests);
    if (!passes(d)) failed++;
    rows.push(
      `${passes(d) ? 'ok  ' : 'FAIL'} ${c.fn.padEnd(12)} ${JSON.stringify(c.args).slice(0, 50).padEnd(50)} ` +
        `v ${String(d.vertices[0]).padStart(4)} | pos ${d.position.toExponential(1)} nrm ${d.normal.toExponential(1)} uv ${d.uv.toExponential(1)} ` +
        `| idx ${d.indices ? '=' : '≠'} groups ${d.groups ? '=' : '≠'} | bit for bit ${bits ? 'yes' : 'no'}`,
    );
    fixture.push({ fn: c.fn, args: c.args, ...fingerprintOf(ref, true) });
  }
  console.log(`three.js r${three.REVISION} against src/asset/primitives.ts, ${CASES.length} cases (uv: Zorza's v against 1 − three's)`);
  for (const r of rows) console.log(r);
  if (write) {
    const lines = fixture.map(f => '  ' + JSON.stringify(f));
    writeFileSync(FIXTURE, `{\n "three": "${three.REVISION}",\n "cases": [\n${lines.join(',\n')}\n ]\n}\n`);
    console.log(`wrote ${FIXTURE}`);
  }
  if (failed > 0) {
    console.error(`${failed} of ${CASES.length} cases differ`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
