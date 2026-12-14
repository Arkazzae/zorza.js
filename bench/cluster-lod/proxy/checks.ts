// Checks of a proxy against its source mesh, shared by test/cluster-lod/proxy-cut.test.ts and the measurement run.
// Both meshes are plain positions and indices; edges are compared over welded positions, since the DAG appends new
// vertices for every simplification and keeps the source's split seam vertices.
import { boundingSphere, nearestPoint, oneSided, prepareSurface, type SurfaceMesh } from '../quality/measure.ts';

type Point = [number, number, number];

/** Directed edge uses over welded positions: `balance` counts a→b as +1 and b→a as −1, `uses` counts both. */
function edges(mesh: SurfaceMesh) {
  const id = new Map<string, number>(), at: Point[] = [], p = mesh.positions;
  const weld = (v: number) => {
    const key = `${p[3 * v]},${p[3 * v + 1]},${p[3 * v + 2]}`;
    let w = id.get(key);
    if (w === undefined) { id.set(key, w = id.size); at.push([p[3 * v], p[3 * v + 1], p[3 * v + 2]]); }
    return w;
  };
  const balance = new Map<string, number>(), uses = new Map<string, number>(), ix = mesh.indices;
  for (let t = 0; t < ix.length; t += 3) {
    const w = [weld(ix[t]), weld(ix[t + 1]), weld(ix[t + 2])];
    for (let k = 0; k < 3; k++) {
      const a = w[k], b = w[(k + 1) % 3], key = a < b ? `${a}:${b}` : `${b}:${a}`;
      balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1));
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  return { at, balance, uses };
}

export interface Topology {
  /** Euler characteristic over welded positions. */
  readonly euler: number;
  /** Closed loops of edges used once. */
  readonly loops: number;
  /** Edges used more than twice, or twice in one direction, and border vertices that join other than two border edges. */
  readonly problems: readonly string[];
  /** The edges used once, as segments. */
  readonly border: readonly [Point, Point][];
}

export function topology(mesh: SurfaceMesh): Topology {
  const { at, balance, uses } = edges(mesh), problems: string[] = [], next = new Map<number, number[]>(), vertices = new Set<number>();
  const border: [Point, Point][] = [];
  for (const [key, n] of uses) {
    const [a, b] = key.split(':').map(Number);
    vertices.add(a).add(b);
    if (n === 2 && balance.get(key) !== 0) problems.push(`edge ${key} is used twice in one direction`);
    if (n > 2) problems.push(`edge ${key} is used ${n} times`);
    if (n !== 1) continue;
    border.push([at[a], at[b]]);
    for (const [from, to] of [[a, b], [b, a]]) {
      let list = next.get(from);
      if (!list) next.set(from, list = []);
      list.push(to);
    }
  }
  let loops = 0;
  const seen = new Set<number>();
  for (const [v, list] of next) if (list.length !== 2) problems.push(`border vertex ${v} joins ${list.length} border edges`);
  if (problems.length === 0) {
    for (const start of next.keys()) {
      if (seen.has(start)) continue;
      loops++;
      for (let v = start, from = -1; !seen.has(v);) {
        seen.add(v);
        const [a, b] = next.get(v)!, to = a !== from && !seen.has(a) ? a : b;
        from = v;
        v = to;
      }
    }
  }
  return { euler: vertices.size - uses.size + mesh.indices.length / 3, loops, problems, border };
}

/** The largest distance from an end of a segment of `from` to the nearest point of the segments of `to`. */
function borderGap(from: readonly [Point, Point][], to: readonly [Point, Point][]): number {
  let worst = 0;
  for (const segment of from) for (const p of segment) {
    let best = Infinity;
    for (const [a, b] of to) {
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], qx = p[0] - a[0], qy = p[1] - a[1], qz = p[2] - a[2];
      const length = dx * dx + dy * dy + dz * dz, s = length > 0 ? Math.min(1, Math.max(0, (qx * dx + qy * dy + qz * dz) / length)) : 0;
      best = Math.min(best, Math.hypot(qx - s * dx, qy - s * dy, qz - s * dz));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

/**
 * Why the proxy is not watertight where the source is, or nothing. Every edge must be used once or twice in opposite
 * directions, and the Euler characteristic and the number of border loops must be the source's: a crack between two
 * clusters adds a border loop or lowers the characteristic. Border vertices slide along an open border, so the border
 * is compared by distance instead of by edges: both ways within `error`.
 */
export function watertightProblems(source: SurfaceMesh, proxy: SurfaceMesh, error: number): string[] {
  const a = topology(source), b = topology(proxy), problems = [...b.problems];
  if (a.problems.length > 0) problems.push(`the source itself: ${a.problems[0]}`);
  if (b.euler !== a.euler) problems.push(`Euler characteristic ${b.euler}, source ${a.euler}`);
  if (b.loops !== a.loops) problems.push(`${b.loops} border loops, source ${a.loops}`);
  if (problems.length === 0 && a.border.length > 0) {
    const gap = Math.max(borderGap(a.border, b.border), borderGap(b.border, a.border));
    if (gap > error) problems.push(`border ${gap} from the source's, above the error ${error}`);
  }
  return problems;
}

export interface Distances {
  /** Largest distance from a proxy vertex to the source surface, and from a source vertex to the proxy. */
  readonly proxyVertices: number;
  readonly sourceVertices: number;
  /** quality/measure.ts's one-sided maxima over area samples and vertices, proxy to source and source to proxy. */
  readonly proxyToSource: number;
  readonly sourceToProxy: number;
  readonly spacing: number;
}

/** Exact vertex distances both ways, and the sampled two-sided measure at `spacingFraction` of the source radius. */
export function distances(source: SurfaceMesh, proxy: SurfaceMesh, spacingFraction = 1 / 128): Distances {
  const { radius } = boundingSphere(source.positions, source.indices), spacing = radius * spacingFraction;
  const a = prepareSurface(source, spacing), b = prepareSurface(proxy, spacing);
  const vertexMax = (mesh: SurfaceMesh, to: ReturnType<typeof prepareSurface>) => {
    const used = new Uint8Array(mesh.positions.length / 3);
    for (let i = 0; i < mesh.indices.length; i++) used[mesh.indices[i]] = 1;
    let worst = 0;
    for (let v = 0; v < used.length; v++) {
      if (used[v]) worst = Math.max(worst, nearestPoint(to, [mesh.positions[3 * v], mesh.positions[3 * v + 1], mesh.positions[3 * v + 2]]).distance);
    }
    return worst;
  };
  return {
    proxyVertices: vertexMax(proxy, a), sourceVertices: vertexMax(source, b),
    proxyToSource: oneSided(b, a).max, sourceToProxy: oneSided(a, b).max, spacing,
  };
}
