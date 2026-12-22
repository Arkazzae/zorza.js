// Sizes and generation times of the two experiments against the built-in sphere and torus at equal error:
// node examples/nurbs-marching-cubes-experiment/measure.ts
// The error is the largest distance from the analytic surface over points of every triangle (vertices lie on it, so
// the insides decide). Each generator gets its smallest listed size that meets the target.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere, torus, type Geometry } from '../../src/asset/primitives.ts';
import { marchingCubes, sampleField, type ScalarField } from './marching-cubes.ts';
import { nurbsSphere, nurbsTorus, tessellateNurbs } from './nurbs.ts';

type Distance = (x: number, y: number, z: number) => number;

function error(g: Geometry, distance: Distance): number {
  const STEPS = 6;
  let worst = 0;
  const p = g.positions;
  for (let i = 0; i < g.indices.length; i += 3) {
    const a = g.indices[i] * 3, b = g.indices[i + 1] * 3, c = g.indices[i + 2] * 3;
    for (let u = 0; u <= STEPS; u++) for (let v = 0; u + v <= STEPS; v++) {
      const s = u / STEPS, t = v / STEPS, r = 1 - s - t;
      worst = Math.max(worst, Math.abs(distance(r * p[a] + s * p[b] + t * p[c], r * p[a + 1] + s * p[b + 1] + t * p[c + 1], r * p[a + 2] + s * p[b + 2] + t * p[c + 2])));
    }
  }
  return worst;
}

function median(run: () => unknown): number {
  for (let i = 0; i < 3; i++) run();
  const times: number[] = [];
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[7];
}

const LIMIT = 1 << 23;
const ball: Distance = (x, y, z) => 1 - Math.hypot(x, y, z);
const ringY: Distance = (x, y, z) => 0.4 - Math.hypot(Math.hypot(x, z) - 1, y);
const ringZ: Distance = (x, y, z) => ringY(x, z, y);

const ballField = (n: number): ScalarField => sampleField(ball, [n, n, n], 2.2 / n, [-1.1, -1.1, -1.1]);
const ringField = (n: number): ScalarField => {
  const h = 3 / n, high = Math.ceil(1 / h);
  return sampleField(ringY, [n, high, n], h, [-1.5, -high * h / 2, -1.5]);
};

interface Generator {
  readonly name: string;
  readonly distance: Distance;
  readonly make: (n: number) => Geometry;
  readonly field?: (n: number) => ScalarField;
}

const shapes: Record<string, Generator[]> = {
  'sphere, radius 1': [
    { name: 'sphere()', distance: ball, make: (n) => sphere(1, 2 * n, n) },
    { name: 'NURBS', distance: ball, make: (n) => tessellateNurbs(nurbsSphere(1), { segments: { u: 2 * n, v: n }, maxTriangles: LIMIT }) },
    { name: 'Marching Cubes', distance: ball, make: (n) => marchingCubes(ballField(n), { maxTriangles: LIMIT }), field: ballField },
  ],
  'torus, radii 1 and 0.4': [
    { name: 'torus()', distance: ringZ, make: (n) => torus(1, 0.4, n, Math.round(2.5 * n)) },
    { name: 'NURBS', distance: ringY, make: (n) => tessellateNurbs(nurbsTorus(1, 0.4), { segments: { u: Math.round(2.5 * n), v: n }, maxTriangles: LIMIT }) },
    { name: 'Marching Cubes', distance: ringY, make: (n) => marchingCubes(ringField(n), { maxTriangles: LIMIT }), field: ringField },
  ],
};

console.log('shape | target error | generator | n | error | triangles | vertices | Geometry bytes | mesh bytes | generate ms | of which sampling ms');
for (const [shape, generators] of Object.entries(shapes)) {
  for (const target of [0.01, 0.003, 0.001]) {
    for (const generator of generators) {
      let n = 4, g = generator.make(n), found = error(g, generator.distance);
      while (found > target) {
        g = generator.make(++n);
        found = error(g, generator.distance);
      }
      const mesh = buildMesh({ name: 'measured', ...g, wideIndices: true });
      const arrays = g.positions.byteLength + g.normals.byteLength + g.uvs.byteLength + g.indices.byteLength;
      const total = median(() => generator.make(n));
      const sampling = generator.field ? median(() => generator.field!(n)) : 0;
      console.log([shape, target, generator.name, n, found.toFixed(5), g.indices.length / 3, g.positions.length / 3, arrays,
        mesh.vertices.byteLength + mesh.indices.byteLength, total.toFixed(2), generator.field ? sampling.toFixed(2) : ''].join(' | '));
    }
  }
}
