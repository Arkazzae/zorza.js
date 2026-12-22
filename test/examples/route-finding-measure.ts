// Query time, memory and correctness of the route finder on random grid meshes of about 100, 1,000 and 10,000
// polygons: node test/examples/route-finding-measure.ts. Prints one JSON line per mesh.
import { createNavMesh, type NavMeshData } from '../../examples/route-finding-experiment/nav-mesh.ts';
import { RouteFinder, type Route } from '../../examples/route-finding-experiment/route-finder.ts';
import { corridorShortest, dijkstraCost, gridMesh, gridShortest, preparedGridMesh, random, sharedEdges } from './route-finding-meshes.ts';

const HOLES = 0.2, RADIUS = 0.3;

/** The smallest distance on the floor between the route and the mesh's wall edges, by sampling every 1 cm. */
function clearance(data: NavMeshData, walls: readonly number[][], route: Route): number {
  const v = data.vertices, w = route.waypoints;
  let least = Infinity;
  for (let i = 1; i < route.count; i++) {
    const ax = w[i * 3 - 3], az = w[i * 3 - 1], bx = w[i * 3], bz = w[i * 3 + 2];
    const steps = Math.ceil(Math.hypot(bx - ax, bz - az) / 0.01);
    for (const [a, b] of walls) {
      const cx = v[a * 3], cz = v[a * 3 + 2], ex = v[b * 3] - cx, ez = v[b * 3 + 2] - cz;
      // A wall further from the segment's middle than half its length and a metre cannot be the closest that matters.
      if (Math.hypot(cx + ex / 2 - (ax + bx) / 2, cz + ez / 2 - (az + bz) / 2) > Math.hypot(bx - ax, bz - az) / 2 + 2) continue;
      for (let s = 0; s <= steps; s++) {
        const x = ax + (bx - ax) * s / Math.max(1, steps), z = az + (bz - az) * s / Math.max(1, steps);
        const t = Math.max(0, Math.min(1, ((x - cx) * ex + (z - cz) * ez) / (ex * ex + ez * ez)));
        least = Math.min(least, Math.hypot(x - cx - ex * t, z - cz - ez * t));
      }
    }
  }
  return least;
}

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const round = (v: number, d = 3): number => Number(v.toFixed(d));

for (const triangles of [false, true]) {
  for (const target of [100, 1000, 10000]) {
    const side = Math.round(Math.sqrt(target / ((1 - HOLES) * (triangles ? 2 : 1))));
    const { data, blocked } = gridMesh(side, side, HOLES, 7, { triangles });
    let t = performance.now();
    const mesh = createNavMesh(data), finder = new RouteFinder(mesh), wide = new RouteFinder(mesh, { radius: RADIUS });
    const loadMs = performance.now() - t;
    const next = random(99);
    const point = (): number[] => {
      for (;;) {
        const x = next() * side, z = next() * side;
        if (blocked[Math.floor(z) * side + Math.floor(x)] === 0) return [x, 0, z];
      }
    };
    const pairs = Array.from({ length: 600 }, () => [point(), point()]);
    for (const [a, b] of pairs) finder.find(a, b);
    const found: number[] = [], cut: number[] = [];
    let expanded = 0, corners = 0;
    for (const [a, b] of pairs) {
      t = performance.now();
      const route = finder.find(a, b);
      const ms = performance.now() - t;
      (route.status === 'found' ? found : cut).push(ms);
      if (route.status === 'found') { expanded += route.expanded; corners += route.count; }
    }
    found.sort((a, b) => a - b); cut.sort((a, b) => a - b);

    // Correctness against plain Dijkstra over the same graph.
    const portals = sharedEdges(data), checks = target < 1000 ? 300 : target < 10000 ? 100 : 6;
    let agree = 0, worst = 0, taut = 0, tautChecked = 0;
    for (let q = 0; q < checks; q++) {
      const [a, b] = pairs[q], route = finder.find(a, b);
      const from = route.polygons[0];
      // The goal's polygon is the last of the corridor when it is reached; an unreachable one is found from the data.
      const to = route.status === 'found' ? route.polygons[route.polygonCount - 1] : finder.find(b, b).polygons[0];
      const expected = dijkstraCost(data, portals, a, from, b, to);
      const again = finder.find(a, b);
      if (expected === Infinity ? again.status === 'unreachable' : again.status === 'found' && Math.abs(again.cost - expected) < 1e-6) agree++;
      if (again.status === 'found') {
        const list = Array.from(again.polygons.subarray(0, again.polygonCount)), v = data.vertices;
        const gates = list.slice(1).map((p, i) => {
          const e = portals.find((o) => (o.p === p && o.q === list[i]) || (o.q === p && o.p === list[i]))!;
          return [v[e.a * 3], v[e.a * 3 + 2], v[e.b * 3], v[e.b * 3 + 2]];
        });
        tautChecked++;
        if (Math.abs(again.length - corridorShortest(a, b, gates)) < 1e-6) taut++;
      }
      worst = Math.max(worst, Math.abs(again.status === 'found' ? again.cost - expected : 0));
    }

    // How far from the shortest path over the whole mesh.
    const ratios: number[] = [];
    if (target < 10000) {
      for (let q = 0; q < (target < 1000 ? 300 : 60); q++) {
        const [a, b] = pairs[q], route = finder.find(a, b);
        if (route.status === 'found') ratios.push(route.length / gridShortest(side, side, blocked, a, b));
      }
      ratios.sort((a, b) => a - b);
    }

    // Clearance from walls, between cell centres (0.5 m from every side): the radius option on this mesh, and no
    // radius on a mesh prepared for it.
    const prepared = preparedGridMesh(side, side, blocked, RADIUS);
    const centre = (p: number[]): number[] => [Math.floor(p[0]) + 0.5, 0, Math.floor(p[2]) + 0.5];
    const measureClearance = (on: NavMeshData, finder: RouteFinder): { routes: number; under: number; least: number; polygons: number } => {
      const shared = new Set(sharedEdges(on).map((e) => `${Math.min(e.a, e.b)},${Math.max(e.a, e.b)}`));
      const walls: number[][] = [];
      for (const poly of on.polygons as number[][]) {
        poly.forEach((a, i) => { const b = poly[(i + 1) % poly.length]; if (!shared.has(`${Math.min(a, b)},${Math.max(a, b)}`)) walls.push([a, b]); });
      }
      let routes = 0, under = 0, least = Infinity;
      for (let q = 0; q < (target < 10000 ? 200 : 40); q++) {
        const route = finder.find(centre(pairs[q][0]), centre(pairs[q][1]));
        if (route.status !== 'found') continue;
        const nearest = clearance(on, walls, route);
        routes++;
        if (nearest < (on === data ? RADIUS : 0) - 0.005) under++;
        // On the prepared mesh the walls stand RADIUS inside the true ones.
        least = Math.min(least, nearest + (on === data ? 0 : RADIUS));
      }
      return { routes, under, least: round(least), polygons: on.polygons.length };
    };
    const inset = measureClearance(data, wide);
    const eroded = triangles ? null : measureClearance(prepared, new RouteFinder(createNavMesh(prepared)));

    console.log(JSON.stringify({
      shape: triangles ? 'triangles' : 'quads', polygons: mesh.polygonCount, portals: mesh.portalCount, loadMs: round(loadMs, 1),
      meshBytes: mesh.bytes, finderBytes: finder.bytes,
      found: found.length, foundMs: { p50: round(percentile(found, 0.5)), p95: round(percentile(found, 0.95)), max: round(found[found.length - 1]) },
      unreachable: cut.length, unreachableMs: cut.length ? { p50: round(percentile(cut, 0.5)), max: round(cut[cut.length - 1]) } : null,
      meanExpanded: Math.round(expanded / found.length), meanWaypoints: round(corners / found.length, 1),
      dijkstra: `${agree}/${checks}`, worstCostDifference: worst, funnel: `${taut}/${tautChecked}`,
      overShortest: ratios.length ? { queries: ratios.length, median: round(percentile(ratios, 0.5)), p95: round(percentile(ratios, 0.95)), max: round(ratios[ratios.length - 1]), min: round(ratios[0], 6) } : null,
      clearance: { radius: RADIUS, inset, prepared: eroded },
    }));
  }
}
