// The arithmetic sin and cos of src/physics/math.ts (used by the setup helpers
// so that what they hand the world is the same in every JavaScript engine):
// within 2 ulp of Math.sin and Math.cos (themselves within 1 ulp of the true
// value) over the angles a game uses, exact where the answer is exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cos, sin, acos, atan2, invertSym, solveSym, solveSymLocked } from '../../src/physics/math.ts';
import { rng } from './helpers.ts';

/** Distance between a and b in units of the last place of b. */
function ulps(a: number, b: number): number {
  if (a === b) return 0;
  const m = Math.abs(b);
  const unit = m < 2.2250738585072014e-308 ? 5e-324 : 2 ** (Math.floor(Math.log2(m)) - 52);
  return Math.abs(a - b) / unit;
}

test('sin and cos agree with Math.sin and Math.cos within 2 ulp up to 20 000 rad', () => {
  let worst = 0, at = 0;
  for (let i = 0; i <= 300000; i++) {
    const range = i % 3 === 0 ? 4 : i % 3 === 1 ? 100 : 20000;
    const x = (i / 300000 - 0.5) * 2 * range;
    const e = Math.max(ulps(sin(x), Math.sin(x)), ulps(cos(x), Math.cos(x)));
    if (e > worst) { worst = e; at = x; }
  }
  assert.ok(worst <= 2, `${worst} ulp at ${at}`);
});

test('sin and cos within 1 ulp on the quarter turns a builder uses most (|x| ≤ 2π)', () => {
  let worst = 0;
  for (let i = 0; i <= 100000; i++) {
    const x = (i / 100000 - 0.5) * 4 * Math.PI;
    worst = Math.max(worst, ulps(sin(x), Math.sin(x)), ulps(cos(x), Math.cos(x)));
  }
  assert.ok(worst <= 1, `${worst} ulp`);
});

test('sin and cos: exact values, signed zero, symmetry, NaN', () => {
  assert.equal(sin(0), 0);
  assert.ok(Object.is(sin(-0), -0));
  assert.equal(cos(0), 1);
  assert.equal(sin(Math.PI / 2), 1);
  assert.equal(cos(Math.PI), -1);
  for (const x of [0.1, 0.7, 1.3, 2.9, 10, 123.4]) {
    assert.equal(sin(-x), -sin(x));
    assert.equal(cos(-x), cos(x));
  }
  assert.ok(Number.isNaN(sin(NaN)) && Number.isNaN(cos(NaN)) && Number.isNaN(sin(Infinity)) && Number.isNaN(cos(-Infinity)));
});

test('atan2 and acos invert sin and cos', () => {
  for (let i = -20; i <= 20; i++) {
    const a = i * 0.15;
    assert.ok(Math.abs(atan2(sin(a), cos(a)) - a) < 1e-15, `atan2 at ${a}`);
    if (a >= 0) assert.ok(Math.abs(acos(cos(a)) - a) < 1e-7, `acos at ${a}`);
  }
});

// ---- symmetric 3×3 solves (joint blocks) ----------------------------------------
// Layout [xx, yy, zz, xy, xz, yz].

/**
 * The solve of the parent of 38795c5f, before locked bodies were handled,
 * verbatim: Cramer's rule, zeros for an exactly zero determinant.
 */
function parentSolve(s: ArrayLike<number>, bx: number, by: number, bz: number): number[] {
  const a = s[0], d = s[1], f = s[2], b = s[3], c = s[4], e = s[5];
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  let det = a * A + b * B + c * C;
  if (det === 0) return [0, 0, 0];
  det = 1 / det;
  const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
  return [(A * bx + B * by + C * bz) * det, (B * bx + E * by + F * bz) * det, (C * bx + F * by + G * bz) * det];
}

/** The solve as it was before singular blocks were handled: Cramer's rule. */
function cramer(s: number[], bx: number, by: number, bz: number): number[] {
  const a = s[0], d = s[1], f = s[2], b = s[3], c = s[4], e = s[5];
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  const det = 1 / (a * A + b * B + c * C);
  const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
  return [(A * bx + B * by + C * bz) * det, (B * bx + E * by + F * bz) * det, (C * bx + F * by + G * bz) * det];
}

function mul(s: number[], x: ArrayLike<number>): number[] {
  return [s[0] * x[0] + s[3] * x[1] + s[4] * x[2], s[3] * x[0] + s[1] * x[1] + s[5] * x[2], s[4] * x[0] + s[5] * x[1] + s[2] * x[2]];
}

/** Σ over the vectors v of w·v·vᵀ, as a symmetric block. */
function gram(...terms: [number, number[]][]): number[] {
  const s = [0, 0, 0, 0, 0, 0];
  for (const [w, v] of terms) {
    s[0] += w * v[0] * v[0]; s[1] += w * v[1] * v[1]; s[2] += w * v[2] * v[2];
    s[3] += w * v[0] * v[1]; s[4] += w * v[0] * v[2]; s[5] += w * v[1] * v[2];
  }
  return s;
}

function solve(s: number[], b: number[]): Float64Array {
  const out = new Float64Array(b);
  solveSym(out, 0, s, 0);
  return out;
}

/** solveSymLocked; `definite` 0 for a point block, 1 for an angular one. */
function solveLocked(s: number[], b: number[], definite = 0): Float64Array {
  const out = new Float64Array(b);
  solveSymLocked(out, 0, s, 0, definite);
  return out;
}

/** Q·diag(l)·Qᵀ for the rotation Q of the unit quaternion q, as a symmetric block. */
function spectral(q: number[], l: number[]): number[] {
  const [x, y, z, w] = q;
  const Q = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
  return gram(...[0, 1, 2].map(k => [l[k], [Q[0][k], Q[1][k], Q[2][k]]] as [number, number[]]));
}

function unitQuat(r: () => number): number[] {
  const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
  const n = Math.hypot(...q);
  return q.map(v => v / n);
}

const near = (x: ArrayLike<number>, y: ArrayLike<number>, tol: number): boolean =>
  Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) <= tol * Math.max(1, Math.hypot(y[0], y[1], y[2]));

test('solveSym: a regular block gives exactly what Cramer\'s rule gave before', () => {
  const r = rng(7);
  for (let i = 0; i < 2000; i++) {
    const scale = 10 ** (r() * 12 - 6);
    const s = gram([scale * (0.1 + r()), [r() - 0.5, r() - 0.5, r() - 0.5]], [scale * (0.1 + r()), [r() - 0.5, r() - 0.5, r() - 0.5]], [scale * (0.1 + r()), [r() - 0.5, r() - 0.5, r() - 0.5]]);
    s[0] += scale * 0.01; s[1] += scale * 0.01; s[2] += scale * 0.01;
    const b = [r() - 0.5, r() - 0.5, r() - 0.5];
    assert.deepEqual(Array.from(solve(s, b)), cramer(s, b[0], b[1], b[2]));
  }
});

test('full-rank hinge point blocks retain a small residual independently of scale', () => {
  const r = rng(43);
  for (let i = 0; i < 128; i++) {
    const q = unitQuat(r), l = 0.2 + 0.8 * r(), x = [r() - 0.5, r() - 0.5, r() - 0.5];
    for (const factor of [0.5, 2]) {
      // Choose the small eigenvalue so det / trace³ falls on either side of √ε.
      const small = factor * Math.sqrt(Number.EPSILON) * (1 + l) ** 3 / l;
      for (const scale of [1e-30, 1, 1e30]) {
        const s = spectral(q, [scale, scale * l, scale * small]);
        const b = mul(s, x), result = new Float64Array(b);
        solveSymLocked(result, 0, s, 0, 0, true);
        if (factor > 1) assert.deepEqual(result, solve(s, b));
        else {
          const residual = mul(s, result).map((v, j) => v - b[j]);
          assert.ok(Math.hypot(...residual) < 1e-12 * scale, `scale ${scale}, residual ${residual}`);
        }
      }
    }
  }
});

test('solveSymLocked: a block with a zero row solves the other two and leaves that row at zero', () => {
  // A planar-xy body against a static one: diag(im, im, 0) + izz·(r × ez)(r × ez)ᵀ.
  const im = 0.24, izz = 60, rx = 1, ry = 0.5;
  const s = [im + izz * ry * ry, im + izz * rx * rx, 0, -izz * rx * ry, 0, 0];
  const x = solveLocked(s, [1, 2, 0.7]);
  const det = s[0] * s[1] - s[3] * s[3];
  assert.ok(near(x, [(s[1] * 1 - s[3] * 2) / det, (s[0] * 2 - s[3] * 1) / det, 0], 1e-14), `${Array.from(x)}`);
  assert.equal(x[2], 0);
  // Each axis on its own.
  for (const k of [0, 1, 2]) {
    const d = [1, 2, 3];
    d[k] = 0;
    const blk = [d[0], d[1], d[2], 0, 0, 0];
    for (const definite of [0, 1]) {
      const y = solveLocked(blk, [1, 1, 1], definite);
      assert.ok(near(y, d.map(v => (v ? 1 / v : 0)), 1e-15), `${Array.from(y)}`);
      assert.equal(y[k], 0);
    }
    // Two zero rows leave one axis.
    const one = [0, 0, 0, 0, 0, 0];
    one[k] = 4;
    for (const definite of [0, 1]) assert.deepEqual(Array.from(solveLocked(one, [1, 2, 3], definite)), [0, 1, 2].map(i => (i === k ? (k + 1) / 4 : 0)));
  }
  // A block without locks never has such a row; if it did, its determinant, exactly
  // zero, would send it on to the same minimum-norm solve (before: zeros).
  assert.ok(near(solve(s, [1, 2, 0.7]), x, 1e-14), `${Array.from(solve(s, [1, 2, 0.7]))}`);
});

test('solveSymLocked: the block left after the zero rows is solved however ill-conditioned it is', () => {
  // An angular block (definite): a thin body locked about x and joined to a
  // static one, lying in the yz plane, condition up to 1e12. A determinant test
  // would send it to the singular solve, which drops the body's own axis.
  const r = rng(3);
  for (let i = 0; i < 200; i++) {
    const t = r() * Math.PI, cond = 10 ** (r() * 12);
    const u = [Math.cos(t), Math.sin(t)], scale = 10 ** (r() * 8 - 4);
    const p = scale * (1 + (cond - 1) * u[0] * u[0]), q = scale * (cond - 1) * u[0] * u[1], rr = scale * (1 + (cond - 1) * u[1] * u[1]);
    const s = [0, p, rr, 0, 0, q];
    const b = [r() - 0.5, r() - 0.5, r() - 0.5];
    const x = solveLocked(s, b, 1);
    const det = p * rr - q * q;
    assert.equal(x[0], 0);
    const want = [(rr * b[1] - q * b[2]) / det, (p * b[2] - q * b[1]) / det];
    assert.ok(Math.hypot(x[1] - want[0], x[2] - want[1]) <= Math.max(1e-12, 1e-14 * cond) * Math.hypot(want[0], want[1]), `condition ${cond}: ${Array.from(x)} vs ${want}`);
  }
});

test('solveSym: rank 2 without a zero row gives the minimum-norm solution', () => {
  // A body that cannot translate, held at arm r: [r]× I⁻¹ [r]×ᵀ, null along r.
  const r = [-0.6, 0.5, 0.35];
  const u0 = [0, r[2], -r[1]], u1 = [-r[2], 0, r[0]], u2 = [r[1], -r[0], 0];
  const inv = [3, 5, 7];
  // [r]× diag(inv) [r]×ᵀ = Σ inv_i (r × e_i)(r × e_i)ᵀ, with r × e_i the columns u_i.
  const s = gram([inv[0], [u0[0], u1[0], u2[0]]], [inv[1], [u0[1], u1[1], u2[1]]], [inv[2], [u0[2], u1[2], u2[2]]]);
  const target = [0.3, -0.2, 0.1];
  const b = mul(s, target);
  const x = solveLocked(s, b);
  assert.ok(near(mul(s, x), b, 1e-12), `residual ${mul(s, x)} vs ${b}`);
  const rl = Math.hypot(r[0], r[1], r[2]);
  assert.ok(Math.abs((x[0] * r[0] + x[1] * r[1] + x[2] * r[2]) / rl) < 1e-12 * Math.hypot(x[0], x[1], x[2]), 'component along the null vector');
  // A right-hand side along the null vector (rows that cannot be met) adds nothing.
  const y = solveLocked(s, [b[0] + 5 * r[0], b[1] + 5 * r[1], b[2] + 5 * r[2]]);
  assert.ok(near(y, x, 1e-12), `${Array.from(y)} vs ${Array.from(x)}`);
  // The same at any scale: a heavy pair has a tiny block, a light one a huge one.
  for (const k of [1e-30, 1e-110, 1e30, 1e100]) {
    const z = solveLocked(s.map(v => v * k), b);
    assert.ok(near(z.map(v => v * k), x, 1e-12), `scale ${k}: ${Array.from(z)}`);
  }
});

test('solveSymLocked: rank 1, a zero block, and determinants out of range', () => {
  const u = [0.2, -0.4, 0.8], w = 3;
  const s = gram([w, u]);
  const x = solveLocked(s, [1, 1, 1]);
  // Pseudo-inverse of w·u·uᵀ: u·(u·b) / (w·|u|⁴).
  const u2 = u[0] * u[0] + u[1] * u[1] + u[2] * u[2], ub = u[0] + u[1] + u[2];
  assert.ok(near(x, u.map(v => v * ub / (w * u2 * u2)), 1e-14), `${Array.from(x)}`);
  assert.deepEqual(Array.from(solveLocked([0, 0, 0, 0, 0, 0], [1, 2, 3])), [0, 0, 0]);
  assert.deepEqual(Array.from(solveLocked([0, 0, 0, 0, 0, 0], [1, 2, 3], 1)), [0, 0, 0]);
  assert.deepEqual(Array.from(solve([0, 0, 0, 0, 0, 0], [1, 2, 3])), [0, 0, 0]);
  // Regular blocks whose determinant underflows (subnormal) or overflows still
  // solve, where Cramer's rule alone gives Infinity, NaN or zeros.
  for (const k of [1e-105, 1e-200, 1e110, 1e200]) {
    const blk = [2 * k, 3 * k, 4 * k, 0.5 * k, 0.1 * k, -0.2 * k];
    for (const z of [solve(blk, [1, 2, 3]), solveLocked(blk, [1, 2, 3]), solveLocked(blk, [1, 2, 3], 1)]) {
      const back = mul(blk, z);
      assert.ok(near(back, [1, 2, 3], 1e-12), `scale ${k}: ${Array.from(z)}`);
    }
  }
});

test('solveSym: full-rank blocks get the pre-lock solve bit for bit, up to condition 1e12', () => {
  // Joints between bodies without locks: 38795c5f promised bit-identical states,
  // and its determinant test sent ill-conditioned blocks (a thin rod's angular
  // block has eigenvalues near (1, e, e)) to the singular solve.
  const r = rng(11);
  const forms: ((e: number) => number[])[] = [e => [1, e, e], e => [1, 1, e], e => [1, Math.sqrt(e), e], () => [1 + r(), 1 + r(), 1 + r()]];
  let n = 0;
  for (const form of forms) {
    for (const cond of [1, 1e2, 1e4, 1e6, 1e8, 1e10, 1e12]) {
      for (let i = 0; i < 150; i++) {
        const scale = 10 ** (r() * 20 - 10);
        const s = spectral(unitQuat(r), form(1 / cond).map(v => v * scale));
        const b = [r() - 0.5, r() - 0.5, r() - 0.5].map(v => v * 10 ** (r() * 6 - 3));
        assert.deepEqual(Array.from(solve(s, b)), parentSolve(s, b[0], b[1], b[2]), `condition ${cond}, block ${s}`);
        n++;
      }
    }
  }
  assert.equal(n, 4200);
});

test('solveSym solves a regular block whose two small eigenvalues are equal (condition 1e6)', () => {
  // S = ε·1 + (1 − ε)·n·nᵀ, n = (1, 1, 1)/√3: eigenvalues 1, ε, ε, all positive.
  // The inverse angular mass of a thin rod lying along a diagonal has this shape.
  const eps = 1e-6, k = (1 - eps) / 3;
  const s = [eps + k, eps + k, eps + k, k, k, k];
  const b = [2, -1, -1];
  const x = solve(s, b);
  // b is orthogonal to n, so x = b / ε.
  assert.ok(near(mul(s, x), b, 1e-4), `x = ${Array.from(x)}, S·x = ${mul(s, x)}`);
  assert.ok(Math.abs(x[0] - 2e6) < 2e-4 * 2e6, `x = ${Array.from(x)}, expected (2e6, -1e6, -1e6)`);
});

test('solveSym: a block singular without any lock stays finite and is the pre-lock answer wherever that was finite', () => {
  // No joint between bodies without locks builds one (their blocks are positive
  // definite), but if one did: rank-deficient blocks and blocks beyond double
  // precision (eigenvalues 1, ε, ε with ε below 1e-8), at every scale. Where the
  // determinant has a usable reciprocal, Cramer's rule gives exactly what it
  // gave before; where it is exactly zero, subnormal or out of range (before:
  // zeros, Infinity or NaN), the block is solved at unit scale, singular ones
  // by the minimum-norm least-squares solution.
  const r = rng(5);
  let same = 0, replaced = 0;
  const usable = (s: number[]): boolean => {
    const det = 1 / (s[0] * (s[1] * s[2] - s[5] * s[5]) + s[3] * (s[4] * s[5] - s[3] * s[2]) + s[4] * (s[3] * s[5] - s[4] * s[1]));
    return det !== 0 && Number.isFinite(det);
  };
  for (const l of [[1, 0, 0], [1, 1, 0], [1, 1e-9, 1e-9], [1, 1e-12, 1e-12], [1, 1e-17, 1e-17], [1, 1e-20, 0], [2, 3, 4]]) {
    for (let i = 0; i < 300; i++) {
      const scale = 10 ** (r() * 500 - 250);
      // Half the blocks unrotated, so that singular ones have exactly zero rows.
      const s = spectral(i & 1 ? unitQuat(r) : [0, 0, 0, 1], l.map(v => v * scale));
      const b = [r() - 0.5, r() - 0.5, r() - 0.5];
      const x = Array.from(solve(s, b)), old = parentSolve(s, b[0], b[1], b[2]);
      assert.ok(x.every(Number.isFinite), `${l} at scale ${scale}: ${x}`);
      if (usable(s)) { assert.deepEqual(x, old); same++; continue; }
      replaced++;
      if (i & 1) continue;
      // Unrotated: b over the eigenvalues, those of a singular block that are zero
      // or below 1e-10 of its trace counting as zero (the minimum-norm solution).
      const singular = l.includes(0);
      const want = b.map((v, k) => (l[k] > (singular ? 1e-10 : 0) ? v / (l[k] * scale) : 0));
      if (want.every(Number.isFinite)) assert.ok(near(x, want, 1e-12), `${l} at scale ${scale}: ${x}, expected ${want}`);
    }
  }
  assert.ok(same > 500 && replaced > 500, `${same} as before, ${replaced} replaced`);
});

test('invertSym: a subnormal determinant counts as singular instead of giving Infinity', () => {
  const out = new Float64Array(6);
  invertSym(out, 0, [2, 3, 4, 0.5, 0.1, -0.2], 0);
  const inv = new Float64Array(6);
  invertSym(inv, 0, out, 0);
  assert.ok(near([inv[0], inv[1], inv[2]], [2, 3, 4], 1e-14) && near([inv[3], inv[4], inv[5]], [0.5, 0.1, -0.2], 1e-14));
  // Inertia of a cube of side 5e-22 m: det ≈ 1e-313.
  const i = 5e-105;
  invertSym(out, 0, [i, i, i, 0, 0, 0], 0);
  assert.deepEqual(Array.from(out), [0, 0, 0, 0, 0, 0]);
  invertSym(out, 0, [1, 1, 0, 0, 0, 0], 0);
  assert.deepEqual(Array.from(out), [0, 0, 0, 0, 0, 0]);
});
