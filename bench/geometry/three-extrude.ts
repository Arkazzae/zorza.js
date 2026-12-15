// Run with `node bench/geometry/three-extrude.ts` after fetching benchmark vendors.
import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cubicBezierCurve, extrude, path, shape, type ExtrudeOptions, type Geometry } from '../../src/asset/geometry.ts';
import { area, bounds, volume } from './solid-checks.ts';
import { loadThree } from './three-primitives.ts';

const outline = [[0, 0], [5, 0], [5, 4], [3, 5], [0, 4]] as const;
const hole = [[1, 1], [1, 3], [3, 3], [3, 1]] as const;
const curve = [[0, 0, 0], [0, 0, 2], [1, 0, 4], [2, 0, 6]] as const;

export async function extrusionCases() {
  const three = await loadThree();
  if (three === null) return null;
  const makeRing = () => {
    const drawn = shape(outline);
    drawn.holes.push(path(hole));
    return drawn;
  };
  const makeThreeRing = () => {
    const drawn = new three.Shape(outline.map(([x, y]) => new three.Vector2(x, y)));
    drawn.holes.push(new three.Path(hole.map(([x, y]) => new three.Vector2(x, y))));
    return drawn;
  };
  const drawn = makeRing(), reference = makeThreeRing();
  const drawnPath = cubicBezierCurve(...curve);
  const referencePath = new three.CubicBezierCurve3(...curve.map(p => new three.Vector3(...p)));
  const options: [string, ExtrudeOptions, unknown?][] = [
    ['straight with a hole', { depth: 2, steps: 3, bevelEnabled: false }],
    ['bevel with a hole', { depth: 2, steps: 3, bevelEnabled: true, bevelSize: 0.12, bevelThickness: 0.2, bevelSegments: 3 }],
    ['swept profile with a hole', { steps: 24, extrudePath: drawnPath, bevelEnabled: false }, referencePath],
  ];
  return options.map(([name, config, extrudePath]) => ({
    name,
    zorza: () => extrude(drawn, config),
    three: () => new three.ExtrudeGeometry(reference, { ...config, extrudePath }),
  }));
}

interface ReferenceGeometry {
  readonly groups: Geometry['groups'];
  getAttribute(name: string): { array: Float32Array };
}

export function compareExtrusions(g: Geometry, reference: ReferenceGeometry) {
  const positions = reference.getAttribute('position').array;
  const { groups } = reference;
  const threeVertices = positions.length / 3;
  const indices = Uint32Array.from({ length: threeVertices }, (_, i) => i);
  const mesh = { positions, indices, groups, normals: new Float32Array(0), uvs: new Float32Array(0) };
  assert.deepEqual(g.groups.map(({ count, materialIndex }) => [count, materialIndex]), groups.map(({ count, materialIndex }) => [count, materialIndex]));
  const a = bounds(g), b = bounds(mesh);
  const maxBoundError = Math.max(...a.min.map((x, i) => Math.abs(x - b.min[i])), ...a.max.map((x, i) => Math.abs(x - b.max[i])));
  const areaError = Math.abs(area(g) - area(mesh));
  const volumeError = Math.abs(volume(g) - volume(mesh));
  assert.ok(maxBoundError < 1e-4, `bounds differ by ${maxBoundError}`);
  assert.ok(areaError < 1e-3, `area differs by ${areaError}`);
  assert.ok(volumeError < 1e-3, `volume differs by ${volumeError}`);
  return { triangles: indices.length / 3, zorzaVertices: g.positions.length / 3, threeVertices, maxBoundError, areaError, volumeError };
}

const median = (a: number[]): number => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
function time(build: () => unknown): number {
  const start = performance.now();
  for (let i = 0; i < 50; i++) build();
  return (performance.now() - start) / 50;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cases = await extrusionCases();
  assert.ok(cases, 'Fetch the pinned benchmark vendors with sh bench/fetch-vendors.sh');
  for (const c of cases) {
    const values = compareExtrusions(c.zorza(), c.three());
    time(c.zorza); time(c.three);
    const zorza: number[] = [], three: number[] = [];
    for (let round = 0; round < 9; round++) {
      if (round % 2 === 0) { zorza.push(time(c.zorza)); three.push(time(c.three)); }
      else { three.push(time(c.three)); zorza.push(time(c.zorza)); }
    }
    console.log(JSON.stringify({ case: c.name, ...values, zorzaMs: median(zorza), threeMs: median(three), load: loadavg()[0] }));
  }
}
