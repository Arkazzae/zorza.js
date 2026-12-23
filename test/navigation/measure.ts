// Route length against the separate searches, query time and memory of zorzajs/navigation on random grid meshes of
// about 100, 1,000 and 10,000 polygons: node test/navigation/measure.ts. Prints one JSON line per mesh.
import { createNavMesh, RouteFinder } from '../../src/navigation/index.ts';
import { gridMesh, gridSearch, random } from './meshes.ts';

const HOLES = 0.2;
const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const times = (list: number[]): object => {
  list.sort((a, b) => a - b);
  const round = (v: number): number => Number(v.toFixed(3));
  return list.length ? { n: list.length, p50: round(percentile(list, 0.5)), p95: round(percentile(list, 0.95)), max: round(list[list.length - 1]) } : { n: 0 };
};

for (const triangles of [false, true]) {
  for (const target of [100, 1000, 10000]) {
    const side = Math.round(Math.sqrt(target / ((1 - HOLES) * (triangles ? 2 : 1))));
    const { data, blocked } = gridMesh(side, side, HOLES, 7, { triangles });
    let t = performance.now();
    const mesh = createNavMesh(data), finder = new RouteFinder(mesh);
    const loadMs = performance.now() - t;
    const next = random(99);
    const point = (): number[] => {
      for (;;) {
        const x = next() * side, z = next() * side;
        if (blocked[Math.floor(z) * side + Math.floor(x)] === 0) return [x, 0, z];
      }
    };
    const pairs = Array.from({ length: 600 }, () => [point(), point()]);
    // Short routes: a goal within 4 m of the start.
    const short = Array.from({ length: 600 }, () => {
      const a = point();
      for (;;) {
        const x = a[0] + (next() - 0.5) * 8, z = a[2] + (next() - 0.5) * 8;
        if (x > 0 && z > 0 && x < side && z < side && blocked[Math.floor(z) * side + Math.floor(x)] === 0) return [a, [x, 0, z]];
      }
    });
    const run = (list: number[][][]): { found: number[]; cut: number[]; searched: number } => {
      for (const [a, b] of list) finder.find(a, b);
      const found: number[] = [], cut: number[] = [];
      let searched = 0;
      for (const [a, b] of list) {
        t = performance.now();
        const route = finder.find(a, b);
        (route.status === 'found' ? found : cut).push(performance.now() - t);
        searched += route.searched;
      }
      return { found, cut, searched: Math.round(searched / list.length) };
    };
    const all = run(pairs), near = run(short);
    let worst = 0, checked = 0;
    if (target < 10000) {
      const shortest = gridSearch(side, side, blocked);
      for (const [a, b] of pairs) {
        const route = finder.find(a, b);
        if (route.status !== 'found') continue;
        worst = Math.max(worst, route.length / shortest(a, b));
        checked++;
      }
    }
    console.log(JSON.stringify({
      shape: triangles ? 'triangles' : 'quads', polygons: mesh.polygonCount, portals: mesh.portalCount, loadMs: Number(loadMs.toFixed(1)),
      meshBytes: mesh.bytes, finderBytes: finder.bytes, foundMs: times(all.found), unreachableMs: times(all.cut), meanSearched: all.searched,
      shortMs: times(near.found), shortMeanSearched: near.searched, overShortest: checked ? { queries: checked, max: worst } : null,
    }));
  }
}
