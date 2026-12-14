import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualityFixtures, seeded, sphereMesh } from '../../bench/cluster-lod/quality/fixtures.ts';
import {
  boundingSphere, closestPointOnTriangle, nearestPoint, prepareSurface, surfaceDistance, type SurfaceMesh,
} from '../../bench/cluster-lod/quality/measure.ts';

// Stated sampling error of the measure, checked below:
// - each one-sided maximum is at most the true one and at least the true one minus the sample spacing
//   (the covering radius), because distance to a surface is 1-Lipschitz;
// - mean and RMS are stratified estimates of the area integrals; on the analytic cases below they land
//   within 0.5% of the exact value at the spacing used, and halving the spacing moves them by under 0.5%.

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} differs from ${expected} by more than ${tolerance}`);

/** An axis-aligned square [x0, x1] × [y0, y1] at height z, as a grid of n × n quads. */
function square(x0: number, x1: number, y0: number, y1: number, z: number, n = 1): { positions: number[]; indices: number[] } {
  const positions: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * j / n, z);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
    }
  }
  return { positions, indices };
}

// ---------------------------------------------------------------------------------------------------------
// The nearest point

test('Simplifier quality: closest point on a triangle in each of its seven regions', () => {
  const a = [0, 0, 0], b = [1, 0, 0], c = [0, 1, 0];
  const cases: [string, number[], number[]][] = [
    ['corner a', [-1, -1, 0.5], [0, 0, 0]],
    ['corner b', [2, -0.5, 0], [1, 0, 0]],
    ['corner c', [-0.5, 2, -0.3], [0, 1, 0]],
    ['edge ab', [0.5, -1, 0.3], [0.5, 0, 0]],
    ['edge ac', [-1, 0.25, 0], [0, 0.25, 0]],
    ['edge bc', [1, 1, 0.2], [0.5, 0.5, 0]],
    ['face', [0.2, 0.3, 0.7], [0.2, 0.3, 0]],
  ];
  for (const [region, p, expected] of cases) {
    const { point, distance } = closestPointOnTriangle(p, a, b, c);
    for (let k = 0; k < 3; k++) close(point[k], expected[k], 1e-15, `${region} coordinate ${k}`);
    close(distance, Math.hypot(p[0] - expected[0], p[1] - expected[1], p[2] - expected[2]), 1e-15, `${region} distance`);
  }
  // Random triangles and points: the answer lies in the triangle and satisfies the projection inequality
  // (p - q) · (v - q) <= 0 at each corner v, which characterises the closest point of a convex set.
  const random = seeded(0xc105e);
  const r = () => 4 * random() - 2;
  for (let n = 0; n < 20000; n++) {
    const t = [[r(), r(), r()], [r(), r(), r()], [r(), r(), r()]], p = [r(), r(), r()];
    const { point: q, beta, gamma, distance } = closestPointOnTriangle(p, t[0], t[1], t[2]);
    assert.ok(beta >= 0 && gamma >= 0 && beta + gamma <= 1 + 1e-12, `case ${n}: weights ${beta}, ${gamma}`);
    const scale = 1e-9 * (1 + distance) * 16;
    for (const v of t) {
      const dot = (p[0] - q[0]) * (v[0] - q[0]) + (p[1] - q[1]) * (v[1] - q[1]) + (p[2] - q[2]) * (v[2] - q[2]);
      assert.ok(dot <= scale, `case ${n}: a corner is closer than the answer (${dot})`);
    }
  }
});

test('Simplifier quality: the hierarchy finds the same nearest distance as a scan of every triangle', () => {
  const mesh = sphereMesh(3, 0x51ab), surface = prepareSurface(mesh, 0.05);
  const random = seeded(0xbeef);
  for (let n = 0; n < 2000; n++) {
    const p = [3 * random() - 1.5, 3 * random() - 1.5, 3 * random() - 1.5];
    let scan = Infinity;
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const corner = (k: number) => Array.from(mesh.positions.subarray(3 * mesh.indices[t + k], 3 * mesh.indices[t + k] + 3));
      scan = Math.min(scan, closestPointOnTriangle(p, corner(0), corner(1), corner(2)).distance);
    }
    assert.equal(nearestPoint(surface, p).distance, scan, `point ${n}`);
  }
});

// ---------------------------------------------------------------------------------------------------------
// The distance

test('Simplifier quality: a mesh against itself measures zero, including across UV seams', () => {
  for (const { name, mesh, hasUvs } of qualityFixtures()) {
    const q = surfaceDistance(mesh, mesh, { uvs: hasUvs });
    // Closest points are recomputed in float64 from the same corners: only rounding remains.
    for (const [what, value] of [['max', q.max], ['rms', q.rms], ['mean', q.mean]] as const) {
      assert.ok(value <= 1e-12 * q.radius, `${name}: ${what} ${value}`);
    }
    assert.ok(q.normal!.max < 1e-4, `${name}: normal ${q.normal!.max} degrees`);
    if (hasUvs) {
      assert.ok(q.uv!.max < 1e-12, `${name}: UV ${q.uv!.max}`);
      // Without wrapping, a seam vertex is nearest to both charts at distance zero: only the tie rule keeps
      // it from reading the other chart, a whole repeat away.
      const plain = surfaceDistance(mesh, mesh, { uvs: true, wrapUvs: false });
      assert.ok(plain.uv!.max < 1e-12, `${name}: UV ${plain.uv!.max} without wrapping; a seam picked the other chart`);
    } else assert.equal(q.uv, null);
  }
});

test('Simplifier quality: a plane offset by d measures d from both sides', () => {
  const d = 0.1;
  // Equal extents: every point of either plane is d from the other.
  const fine = square(-1, 1, -1, 1, 0, 16), coarse = square(-1, 1, -1, 1, d);
  const equal = surfaceDistance(fine, coarse, { spacing: 0.02 });
  for (const side of [equal.forward, equal.backward, equal]) {
    close(side.max, d, 1e-12, 'max'); close(side.rms, d, 1e-12, 'rms'); close(side.mean, d, 1e-12, 'mean');
  }
  for (const offset of [d, -d]) {
    // The offset square covers the middle quarter: its points are d away, the rest of the large square is
    // further, with its nearest points on the small square's edges and corners.
    const a = 1, b = 0.5, c = a - b, large = square(-a, a, -a, a, 0), small = square(-b, b, -b, b, offset);
    const q = surfaceDistance(large, small, { spacing: 0.01 });
    const largeArea = 4 * a * a, smallArea = 4 * b * b;
    // Mean of d² + r² over the large square, r being the in-plane distance to the small one.
    const meanSquare = d * d + (8 * b * c ** 3 / 3 + 8 * c ** 4 / 3) / largeArea;
    // Mean of sqrt(d² + r²): side strips in closed form, corner squares by a 400 × 400 midpoint rule.
    const strip = (c * Math.hypot(d, c) + d * d * Math.asinh(c / d)) / 2;
    let corner = 0;
    for (let i = 0; i < 400; i++) for (let j = 0; j < 400; j++) corner += Math.hypot(d, c * (i + 0.5) / 400, c * (j + 0.5) / 400);
    corner *= (c / 400) ** 2;
    const meanForward = (4 * b * b * d + 8 * b * strip + 4 * corner) / largeArea;
    close(q.forward.max, Math.sqrt(d * d + 2 * c * c), 1e-12, 'forward max at the far corners');
    close(q.forward.rms, Math.sqrt(meanSquare), 0.005 * Math.sqrt(meanSquare), 'forward rms');
    close(q.forward.mean, meanForward, 0.005 * meanForward, 'forward mean');
    for (const [what, value] of [['max', q.backward.max], ['rms', q.backward.rms], ['mean', q.backward.mean]] as const) close(value, d, 1e-12, `backward ${what}`);
    const rms = Math.sqrt((largeArea * meanSquare + smallArea * d * d) / (largeArea + smallArea));
    const mean = (largeArea * meanForward + smallArea * d) / (largeArea + smallArea);
    close(q.max, Math.sqrt(d * d + 2 * c * c), 1e-12, 'two-sided max');
    close(q.rms, rms, 0.005 * rms, 'two-sided rms pools both surfaces');
    close(q.mean, mean, 0.005 * mean, 'two-sided mean pools both surfaces');
  }
});

test('Simplifier quality: two triangulations of the same four corners differ inside, not at the vertices', () => {
  // Corners alternate between heights 0 and h. Split along one diagonal the surface is the valley h|x - y|,
  // along the other the ridge h(1 - |1 - x - y|). Every vertex lies on both, yet the vertical gap is a
  // pyramid of height h: mean h/3, RMS h/sqrt(6). With slopes of order h the surface distance equals the
  // vertical gap to a relative 2h², far below the sampling error.
  const h = 1e-3, positions = [0, 0, 0, 1, 0, h, 1, 1, 0, 0, 1, h];
  const valley = { positions, indices: [0, 1, 2, 0, 2, 3] }, crest = { positions, indices: [0, 1, 3, 1, 2, 3] };
  const spacing = 0.005, q = surfaceDistance(valley, crest, { spacing });
  for (const [what, side] of [['forward', q.forward], ['backward', q.backward], ['two-sided', q]] as const) {
    close(side.mean, h / 3, 0.005 * h / 3, `${what} mean`);
    close(side.rms, h / Math.sqrt(6), 0.005 * h / Math.sqrt(6), `${what} rms`);
    // The gap peaks at the centre, which is no vertex: a sample within the spacing reaches it to sqrt(2) h spacing.
    assert.ok(side.max <= h && side.max >= h * (1 - Math.SQRT2 * spacing) - 2 * h ** 3, `${what} max ${side.max}`);
  }
});

test('Simplifier quality: a sphere of radius r against one of radius r + d measures d within the faceting', () => {
  const r = 1, d = 0.05, base = sphereMesh(5, 1, 0);
  // Rotate the outer sphere so its vertices fall on faces, edges and corners of the inner one.
  const axis = [1, 2, 3].map(v => v / Math.hypot(1, 2, 3)), angle = 0.4, cs = Math.cos(angle), sn = Math.sin(angle);
  const rotate = (x: number, y: number, z: number) => {
    const dot = axis[0] * x + axis[1] * y + axis[2] * z;
    const cross = [axis[1] * z - axis[2] * y, axis[2] * x - axis[0] * z, axis[0] * y - axis[1] * x];
    return [x * cs + cross[0] * sn + axis[0] * dot * (1 - cs), y * cs + cross[1] * sn + axis[1] * dot * (1 - cs), z * cs + cross[2] * sn + axis[2] * dot * (1 - cs)];
  };
  const inner = { positions: Array.from(base.positions, v => v * r), indices: base.indices };
  const outer = { positions: [] as number[], indices: base.indices };
  for (let v = 0; v < base.positions.length; v += 3) outer.positions.push(...rotate(base.positions[v], base.positions[v + 1], base.positions[v + 2]).map(x => x * (r + d)));
  // Each polyhedron lies between its inscribed sphere (the nearest face plane) and its circumscribed one,
  // so every point-to-surface distance lies in [inB - r, (r + d) - inA].
  const inscribed = (m: { positions: number[]; indices: ArrayLike<number> }) => {
    let low = Infinity;
    for (let t = 0; t < m.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map(k => m.positions.slice(3 * m.indices[t + k], 3 * m.indices[t + k] + 3));
      const u = [0, 1, 2].map(k => b[k] - a[k]), w = [0, 1, 2].map(k => c[k] - a[k]);
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      low = Math.min(low, Math.abs(n[0] * a[0] + n[1] * a[1] + n[2] * a[2]) / Math.hypot(...n));
    }
    return low;
  };
  const outerRadius = Math.max(...Array.from({ length: outer.positions.length / 3 }, (_, v) => Math.hypot(...outer.positions.slice(3 * v, 3 * v + 3))));
  const innerRadius = Math.max(...Array.from({ length: inner.positions.length / 3 }, (_, v) => Math.hypot(...inner.positions.slice(3 * v, 3 * v + 3))));
  const low = inscribed(outer) - innerRadius, high = outerRadius - inscribed(inner);
  assert.ok(high - low < 0.03 * d, `the faceting band [${low}, ${high}] is narrow enough to test d`);
  const q = surfaceDistance(inner, outer, { spacingFraction: 1 / 64 });
  for (const [what, side] of [['forward', q.forward], ['backward', q.backward], ['two-sided', q]] as const) {
    for (const [stat, value] of [['max', side.max], ['rms', side.rms], ['mean', side.mean]] as const) {
      assert.ok(value >= low - 1e-12 && value <= high + 1e-12, `${what} ${stat} ${value} outside [${low}, ${high}]`);
    }
  }
});

test('Simplifier quality: swapping the two meshes swaps the one-sided results exactly', () => {
  const pairs: [string, SurfaceMesh, SurfaceMesh][] = [
    ['plane and its middle quarter', square(-1, 1, -1, 1, 0), square(-0.5, 0.5, -0.5, 0.5, 0)],
    ['fine and coarse sphere', sphereMesh(5, 0x51ab), sphereMesh(3, 0x51ab)],
  ];
  for (const [name, a, b] of pairs) {
    const spacing = 0.01, ab = surfaceDistance(a, b, { spacing }), ba = surfaceDistance(b, a, { spacing });
    assert.equal(ab.max, ba.max, `${name}: max`);
    assert.equal(ab.rms, ba.rms, `${name}: rms`);
    assert.equal(ab.mean, ba.mean, `${name}: mean`);
    assert.deepEqual(ab.forward, ba.backward, `${name}: forward and backward swap`);
    assert.notEqual(ab.forward.rms, ab.backward.rms, `${name}: the pair is not symmetric itself`);
  }
});

test('Simplifier quality: halving the sample spacing moves the figures by less than the stated bound', () => {
  const fine = sphereMesh(5, 0x51ab), coarse = sphereMesh(3, 0x51ab);
  const { radius } = boundingSphere(fine.positions, fine.indices);
  const at = (fraction: number) => surfaceDistance(fine, coarse, { spacingFraction: fraction });
  const h = at(1 / 64), half = at(1 / 128);
  // On the coarse surface every triangle is longer than the spacing, so halving it quadruples its samples
  // up to the rounding of ceil(edge / spacing).
  assert.ok(half.backward.areaSamples >= 3 * h.backward.areaSamples, `${h.backward.areaSamples} then ${half.backward.areaSamples} samples`);
  close(half.max, h.max, radius / 64, 'max within the coarser spacing (the Lipschitz bound)');
  close(half.max, h.max, 0.01 * h.max, 'max within 1%');
  close(half.rms, h.rms, 0.005 * h.rms, 'rms within 0.5%');
  close(half.mean, h.mean, 0.005 * h.mean, 'mean within 0.5%');
  close(half.normal!.mean, h.normal!.mean, 0.005 * h.normal!.mean, 'mean normal deviation within 0.5%');
});

// ---------------------------------------------------------------------------------------------------------
// Attributes

test('Simplifier quality: normal and UV deviation at the nearest source point', () => {
  const s = 0.2, flat = square(0, 1, 0, 1, 0, 4);
  const tilted = { positions: flat.positions.map((v, i) => i % 3 === 2 ? s * flat.positions[i - 2] : v), indices: flat.indices };
  const q = surfaceDistance(flat, tilted, { spacing: 0.01 });
  const angle = Math.atan(s) * 180 / Math.PI;
  close(q.normal!.mean, angle, 1e-9, 'face normals tilted by atan(s)');
  close(q.normal!.max, angle, 1e-9, 'face normals tilted by atan(s), max');
  assert.equal(q.uv, null, 'no UVs, no UV deviation');

  const uvs = Array.from({ length: flat.positions.length / 3 }, (_, v) => [flat.positions[3 * v], flat.positions[3 * v + 1]]).flat();
  const shifted = uvs.map((u, i) => u + (i % 2 ? 0.03 : -0.04));
  const moved = surfaceDistance({ ...flat, uvs }, { ...flat, uvs: shifted }, { spacing: 0.01 });
  close(moved.uv!.mean, 0.05, 1e-12, 'UVs shifted by (−0.04, 0.03)');
  close(moved.uv!.max, 0.05, 1e-12, 'UVs shifted, max');
  assert.equal(surfaceDistance({ ...flat, uvs }, { ...flat, uvs: shifted }, { spacing: 0.01, uvs: false }).uv, null);
  // A whole repeat shows the same texels: zero by default, one with wrapping off.
  const repeat = uvs.map((u, i) => u + (i % 2 ? 0 : 1));
  close(surfaceDistance({ ...flat, uvs }, { ...flat, uvs: repeat }, { spacing: 0.01 }).uv!.max, 0, 1e-12, 'one repeat, wrapped');
  close(surfaceDistance({ ...flat, uvs }, { ...flat, uvs: repeat }, { spacing: 0.01, wrapUvs: false }).uv!.max, 1, 1e-12, 'one repeat, not wrapped');
});
