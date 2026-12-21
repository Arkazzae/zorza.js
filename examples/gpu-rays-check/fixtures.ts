// Deterministic fixtures where the GPU must answer exactly as TypeScript does: every coordinate is representable in
// f32 and small enough that the intersection arithmetic on them is exact or far from every boundary.

import { buildBottomTree, TraceScene } from '../../src/gi/rays.ts';
import { MAX_DEPTH } from '../../src/gi/trace/layout.ts';
import { boxMesh, buildScene, MAX_FLOAT, place, quadMesh, random, setRay, type Description } from './scenes.ts';

export interface Fixture {
  readonly name: string;
  readonly scene: TraceScene;
  readonly rays: Float32Array;
  readonly any: boolean;
  /** Whether no ray may miss: a closed room, or a wall across every ray's path. */
  readonly sealed: boolean;
  /** Whether surfaces tie in f32 by construction, so that only hit, miss and distance can be compared. */
  readonly ties?: boolean;
}

/** One triangle with the rules of traverse.ts: inclusive edges, exclusive limits, a front face through the origin. */
function triangleRules(): Fixture[] {
  const scene = new TraceScene([buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2])], [0]);
  const cases = [
    [0, 0.5, 1, -0, 0, -1, 2, 0], [0, 0.5, 1, 0, 0, -1, 1, 0], [0, 0.5, 1, 0, 0, -1, 2, 1], [0.25, 0.25, 0, 0, 0, -1, 2, 0],
    [0.25, 0.25, 0, 0, 0, 1, 2, 0], [0.25, 0.25, 1, 0, 0, -1, 2, 0], [0.25, 0.25, -1, 0, 0, 1, 2, 0], [-1, 0.25, 0, 1, 0, 0, 5, 0],
    [0.5, 0.5, 1, 0, 0, -1, 2, 0], [1, 0, 1, 0, 0, -1, 2, 0], [0.25, 0.25, 1, 2 ** -100, -(2 ** -100), -1, 2, 0],
    [0.25, 0.25, 1, 0, 0, -2, MAX_FLOAT, 0],
  ];
  const rays = new Float32Array(cases.length * 8);
  cases.forEach((c, i) => setRay(rays, i, c.slice(0, 3), c[7], c.slice(3, 6), c[6]));
  return [false, true].map(any => ({ name: `triangle rules${any ? ', any hit' : ''}`, scene, rays, any, sealed: false }));
}

/** A floor, an occluder above it and a light above that: shadow rays from a grid of floor points. */
function shadows(): Fixture[] {
  const description: Description = {
    name: 'shadow', min: [-4, 0, -4], max: [4, 4, 4],
    meshes: [quadMesh([-4, 0, 4], [8, 0, 0], [0, 0, -8], 4), boxMesh([-1, 1, -1], [1, 1.25, 1], 2)],
    instances: [place(0, [0, 0, 0]), place(1, [0, 0, 0]), place(1, [2.5, 0.5, 1], [0, 0, 0, 1], [0.5, 1, 0.5])],
  };
  const scene = buildScene(description), side = 65, rays = new Float32Array(side * side * 8);
  const light = [0.5, 3, -0.25], minimum = 2 ** -20;
  for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) {
    const p = [-4 + i / 8, 0, -4 + j / 8];
    setRay(rays, j * side + i, p, minimum, light.map((v, k) => v - p[k]), 1);
  }
  return [true, false].map(any => ({ name: `shadow grid${any ? '' : ', closest'}`, scene, rays, any, sealed: false }));
}

/**
 * Rays that must not leak: from inside a closed room at every wall vertex, at points on the walls' edges and in
 * random directions, and across walls 10 µm and 1 mm thick.
 */
function leaks(): Fixture[] {
  const room = buildScene({
    name: 'closed room', min: [-4, 0, -4], max: [4, 4, 4],
    meshes: [boxMesh([-4, 0, -4], [4, 4, 4], 8, true)], instances: [place(0, [0, 0, 0])],
  });
  const origins = [[0, 2, 0], [0.5, 1.25, -0.75], [-3.5, 0.5, 3.5]];
  const targets: number[][] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
    for (let i = 0; i <= 32; i++) for (let j = 0; j <= 32; j++) {
      const p = [0, 0, 0], a = (axis + 1) % 3, b = (axis + 2) % 3;
      const lo = [-4, 0, -4];
      p[axis] = side ? lo[axis] + (axis === 1 ? 4 : 8) : lo[axis];
      p[a] = lo[a] + i / 32 * (a === 1 ? 4 : 8);
      p[b] = lo[b] + j / 32 * (b === 1 ? 4 : 8);
      targets.push(p);
    }
  }
  const next = random(9), extra = 20_000;
  const rays = new Float32Array((targets.length * origins.length + extra) * 8);
  let n = 0;
  for (const o of origins) for (const p of targets) setRay(rays, n++, o, 0, p.map((v, k) => v - o[k]), MAX_FLOAT);
  for (let i = 0; i < extra; i++) {
    const z = next() * 2 - 1, phi = next() * 2 * Math.PI, r = Math.sqrt(1 - z * z);
    setRay(rays, n++, origins[i % 3], 0, [r * Math.cos(phi), r * Math.sin(phi), z], MAX_FLOAT);
  }
  const film = buildScene({
    name: 'thin walls', min: [-1, -1, -1], max: [1, 1, 1],
    meshes: [boxMesh([-1, -1, -0.000005], [1, 1, 0.000005], 4), boxMesh([-1, -1, -0.0005], [1, 1, 0.0005], 4)],
    instances: [place(0, [0, 0, 0]), place(1, [3, 0, 0])],
  });
  const across = new Float32Array(20_000 * 8);
  for (let i = 0; i < 20_000; i++) {
    const thick = i % 2, x = thick * 3;
    const p = [x + next() * 1.9 - 0.95, next() * 1.9 - 0.95, 0], o = [x + next() * 0.5 - 0.25, next() * 0.5 - 0.25, i % 4 < 2 ? 0.75 : -0.75];
    setRay(across, i, o, 0, p.map((v, k) => (v - o[k]) * 1.5), 1);
  }
  return [
    { name: 'closed room', scene: room, rays, any: false, sealed: true },
    { name: 'closed room, any hit', scene: room, rays, any: true, sealed: true },
    { name: 'thin walls', scene: film, rays: across, any: false, sealed: true },
    { name: 'thin walls, any hit', scene: film, rays: across, any: true, sealed: true },
  ];
}

/**
 * The deepest trees the builder makes at both levels, after test/gi/trace-traverse.test.ts: 300 walls each 1.2 times
 * farther and larger than the last, in 300 instances squashed into slabs and placed the same way. The walls are
 * scaled by 2^-40 and the slabs less thin than in that test, so that every product of the triangle test stays inside
 * f32's range. The smallest walls of a slab lie closer together than f32 resolves, so closest hits tie there.
 */
function deep(): Fixture[] {
  const count = 300, unit = 2 ** -40, length = 1.2 ** (count - 1) * unit, positions: number[] = [], indices: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = 1.2 ** i * unit;
    positions.push(x, -x, -x, x, x, -x, x, 0, x);
    indices.push(i * 3, i * 3 + 1, i * 3 + 2);
  }
  const scene = new TraceScene([buildBottomTree(positions, indices)], new Array<number>(count).fill(0));
  for (let i = 0; i < count; i++) {
    const x = 1.2 ** i;
    scene.setTransform(i, [x, 0, 0], [0, 0, 0, 1], [1e-13 * x, x / length, x / length]);
  }
  scene.commit();
  if (scene.topDepth !== MAX_DEPTH) throw new Error(`the deep fixture's top tree is ${scene.topDepth} deep`);
  const next = random(5), rays = new Float32Array(1000 * 8);
  for (let n = 0; n < 1000; n++) {
    const height = 1.2 ** (-200 * next()), turn = next() * 2 * Math.PI, tilt = n % 3 === 0 ? 1e-12 * (next() - 0.5) : 0;
    const maximum = n % 4 === 3 ? Math.min(MAX_FLOAT, 1.2 ** (next() * 250)) : MAX_FLOAT;
    setRay(rays, n, [0, height * Math.cos(turn), height * Math.sin(turn)], 0, [1, tilt, -tilt], maximum);
  }
  return [false, true].map(any => ({ name: `deepest trees${any ? ', any hit' : ''}`, scene, rays, any, sealed: false, ties: !any }));
}

export function fixtures(): Fixture[] {
  return [...triangleRules(), ...shadows(), ...leaks(), ...deep()];
}
