// Deterministic scenes for the tracing core's brute-force tests and benchmarks. Each is a list of meshes and a list
// of instances; positions are f32 so the source geometry and the records agree vertex for vertex.

export interface FixtureMesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
}

export interface FixtureInstance {
  readonly mesh: number;
  readonly position: readonly [number, number, number];
  /** Quaternion [x, y, z, w]. */
  readonly rotation: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
}

export interface Fixture {
  readonly name: string;
  readonly meshes: readonly FixtureMesh[];
  readonly instances: readonly FixtureInstance[];
  /** World box that random ray origins are drawn from. */
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/** A small seeded generator (mulberry32), so every run draws the same rays. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Builder {
  readonly positions: number[] = [];
  readonly indices: number[] = [];
  vertex(x: number, y: number, z: number): number {
    this.positions.push(x, y, z);
    return this.positions.length / 3 - 1;
  }
  triangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }
  /** A grid of n × n cells on the quad corner + s·u + t·v, wound so that u × v is the front normal. */
  quad(corner: readonly number[], u: readonly number[], v: readonly number[], n: number): void {
    const first = this.positions.length / 3;
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      this.vertex(corner[0] + u[0] * i / n + v[0] * j / n, corner[1] + u[1] * i / n + v[1] * j / n, corner[2] + u[2] * i / n + v[2] * j / n);
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = first + j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      this.triangle(a, b, d);
      this.triangle(a, d, c);
    }
  }
  /** An axis-aligned box, outward faces, each face an n × n grid. */
  box(lo: readonly number[], hi: readonly number[], n: number, inward = false): void {
    for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
      const u = [0, 0, 0], v = [0, 0, 0], corner = [lo[0], lo[1], lo[2]];
      const a = (axis + 1) % 3, b = (axis + 2) % 3;
      u[a] = hi[a] - lo[a]; v[b] = hi[b] - lo[b];
      corner[axis] = side ? hi[axis] : lo[axis];
      // u × v points along +axis: keep it on the high side for an outward box.
      if ((side === 1) !== inward) this.quad(corner, u, v, n);
      else this.quad(corner, v, u, n);
    }
  }
  finish(): FixtureMesh {
    return { positions: Float32Array.from(this.positions), indices: Uint32Array.from(this.indices) };
  }
}

const IDENTITY: FixtureInstance['rotation'] = [0, 0, 0, 1];
const ONE: FixtureInstance['scale'] = [1, 1, 1];

function place(mesh: number, position: FixtureInstance['position'], rotation = IDENTITY, scale = ONE): FixtureInstance {
  return { mesh, position, rotation, scale };
}

/** A closed room: an inward shell of 4 × 4 grids per wall and three solid boxes inside, one of them touching the floor. */
export function closedRoom(): Fixture {
  const shell = new Builder();
  shell.box([-4, 0, -3], [4, 3, 3], 4, true);
  const crate = new Builder();
  crate.box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 2);
  const pillar = new Builder();
  pillar.box([-0.2, 0, -0.2], [0.2, 3, 0.2], 3);
  return {
    name: 'closed room',
    meshes: [shell.finish(), crate.finish(), pillar.finish()],
    instances: [place(0, [0, 0, 0]), place(1, [-1.5, 0.5, 0.75]), place(1, [2, 1.25, -1]), place(2, [0.5, 0, 1.5])],
    min: [-4, 0, -3], max: [4, 3, 3],
  };
}

/** Thin walls: slabs 1 mm and 10 µm thick, and a zero-thickness pair of opposite faces on one plane. */
export function thinWalls(): Fixture {
  const slab = new Builder();
  slab.box([-1, -1, -0.0005], [1, 1, 0.0005], 2);
  const film = new Builder();
  film.box([-1, -1, -0.000005], [1, 1, 0.000005], 1);
  const pair = new Builder();
  pair.quad([-1, -1, 0], [2, 0, 0], [0, 2, 0], 2);
  pair.quad([1, -1, 0], [-2, 0, 0], [0, 2, 0], 2);
  return {
    name: 'thin walls',
    meshes: [slab.finish(), film.finish(), pair.finish()],
    instances: [place(0, [0, 0, -1]), place(1, [0, 0, 0]), place(2, [0, 0, 1]), place(0, [0, 0, 1.001])],
    min: [-1.5, -1.5, -2], max: [1.5, 1.5, 2],
  };
}

/** A closed bumpy torus of rings × segments quads: 32,768 triangles by default; 256 × 512 is the producer's bound. */
export function torusProxy(rings = 128, segments = 128): Fixture {
  const torus = new Builder();
  for (let j = 0; j < rings; j++) for (let i = 0; i < segments; i++) {
    const a = (i / segments) * 2 * Math.PI, b = (j / rings) * 2 * Math.PI;
    const r = 0.45 + 0.04 * Math.sin(5 * a) * Math.cos(3 * b);
    const x = (1 + r * Math.cos(a)) * Math.cos(b), y = r * Math.sin(a), z = (1 + r * Math.cos(a)) * Math.sin(b);
    torus.vertex(x, y, z);
  }
  for (let j = 0; j < rings; j++) for (let i = 0; i < segments; i++) {
    const a = j * segments + i, b = j * segments + (i + 1) % segments;
    const c = ((j + 1) % rings) * segments + i, d = ((j + 1) % rings) * segments + (i + 1) % segments;
    torus.triangle(a, c, d);
    torus.triangle(a, d, b);
  }
  return { name: 'torus proxy', meshes: [torus.finish()], instances: [place(0, [0, 0, 0])], min: [-1.6, -0.6, -1.6], max: [1.6, 0.6, 1.6] };
}

/** Degenerate triangles (a repeated vertex, collinear vertices) among slivers down to 1e-6 wide, and a dense fan. */
export function slivers(): Fixture {
  const mesh = new Builder(), next = random(7);
  for (let k = 0; k < 200; k++) {
    const x = next() * 2 - 1, y = next() * 2 - 1, z = next() * 2 - 1;
    const width = 10 ** -(1 + Math.floor(next() * 6));
    const a = mesh.vertex(x, y, z), b = mesh.vertex(x + 0.8, y + 0.1, z - 0.2), c = mesh.vertex(x + 0.4, y + 0.05 + width, z - 0.1);
    mesh.triangle(a, b, c);
    if (k % 10 === 0) mesh.triangle(a, a, b);
    if (k % 10 === 5) {
      const d = mesh.vertex(x + 1.6, y + 0.2, z - 0.4);
      mesh.triangle(a, b, d);
    }
  }
  const hub = mesh.vertex(0, 0, 0);
  for (let k = 0; k < 64; k++) {
    const p = mesh.vertex(Math.cos(k / 64 * 2 * Math.PI), 0.3, Math.sin(k / 64 * 2 * Math.PI));
    const q = mesh.vertex(Math.cos((k + 1) / 64 * 2 * Math.PI), 0.3, Math.sin((k + 1) / 64 * 2 * Math.PI));
    mesh.triangle(hub, p, q);
  }
  return { name: 'slivers', meshes: [mesh.finish()], instances: [place(0, [0, 0, 0])], min: [-1.5, -1.5, -1.5], max: [2, 1.5, 1.5] };
}

/** Instances under rotation and non-uniform scale, one of them mirrored, around a floor. */
export function scaledInstances(): Fixture {
  const crate = new Builder();
  crate.box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 3);
  const floor = new Builder();
  floor.quad([-3, 0, 3], [6, 0, 0], [0, 0, -6], 6);
  const s = Math.SQRT1_2;
  return {
    name: 'scaled instances',
    meshes: [crate.finish(), floor.finish()],
    instances: [
      place(1, [0, 0, 0]),
      place(0, [-1.5, 0.6, 0], [0, 0.38268343236, 0, 0.92387953251], [2, 0.5, 1]),
      place(0, [1.2, 1, 1], [0.2, 0.3, 0.1, 0.9], [0.3, 1.7, 0.6]),
      place(0, [0.5, 0.8, -1.4], [s, 0, 0, s], [1, 1, -1.5]),
      place(0, [-0.4, 2.1, 1.2], IDENTITY, [4, 0.05, 0.4]),
    ],
    min: [-3, -0.5, -3], max: [3, 3, 3],
  };
}
