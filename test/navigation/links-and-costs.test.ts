// One-way links and area costs. Expected values on the small floors are worked out by hand; seeded meshes are checked
// against the plain Dijkstra search of meshes.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavMesh, RouteFinder, RouteFollower, type NavLinkData, type NavMeshData, type Route } from '../../src/navigation/index.ts';
import { boxShape, CharacterController, World } from '../../src/physics/index.ts';
import { gridMesh, random, weightedSearch } from './meshes.ts';

const points = (r: Route): number[][] => Array.from({ length: r.count }, (_, i) => [r.waypoints[i * 3], r.waypoints[i * 3 + 2]]);
const linksOf = (r: Route): number[] => Array.from(r.links.subarray(0, r.count));
const near = (actual: number, expected: number, within = 1e-9): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
function same(actual: number[][], expected: number[][]): void {
  assert.equal(actual.length, expected.length, JSON.stringify(actual));
  actual.forEach((p, i) => { near(p[0], expected[i][0]); near(p[1], expected[i][1]); });
}

/** A floor of w × h cells of 1 m, without the cells `gone` names, with the area `area` gives each. */
function floor(w: number, h: number, gone: (i: number, j: number) => boolean, area: (i: number, j: number) => number = () => 0): NavMeshData {
  const vertices: number[] = [], polygons: number[][] = [], areas: number[] = [];
  for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) vertices.push(i, 0, j);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (gone(i, j)) continue;
      const a = j * (w + 1) + i;
      polygons.push([a, a + 1, a + w + 2, a + w + 1]);
      areas.push(area(i, j));
    }
  }
  return { vertices, polygons, areas };
}

/** Two floors 2 m wide with a gap between them, x 0…4 and 6…10. */
const gap = (links: NavLinkData[], doors?: NavMeshData['doors']): NavMeshData => ({ ...floor(10, 2, (i) => i === 4 || i === 5), links, doors });
const across: NavLinkData = { from: [3.5, 0, 1], to: [6.5, 0, 1], kind: 'jump', cost: 4 };

test('a link joins two floors one way, and the route names it at the waypoint it starts from', () => {
  const finder = new RouteFinder(createNavMesh(gap([across])));
  const route = finder.find([1, 0, 1], [9, 0, 1]);
  assert.equal(route.status, 'found');
  same(points(route), [[1, 1], [3.5, 1], [6.5, 1], [9, 1]]);
  assert.deepEqual(linksOf(route), [-1, 0, -1, -1]);
  near(route.cost, 2.5 + 4 + 2.5);
  near(route.length, 8);
  const back = finder.find([9, 0, 1], [1, 0, 1]);
  assert.equal(back.status, 'unreachable');
  same(points(back), [[9, 1], [6, 1]]);
  assert.deepEqual(linksOf(back), [-1, -1]);
});

test('a link whose start or end is where the walker or the goal stands is still named', () => {
  const finder = new RouteFinder(createNavMesh(gap([across])));
  const from = finder.find([3.5, 0, 1], [9, 0, 1]);
  same(points(from), [[3.5, 1], [6.5, 1], [9, 1]]);
  assert.deepEqual(linksOf(from), [0, -1, -1]);
  const to = finder.find([1, 0, 1], [6.5, 0, 1]);
  same(points(to), [[1, 1], [3.5, 1], [6.5, 1]]);
  assert.deepEqual(linksOf(to), [-1, 0, -1]);
});

test('a ladder straight up to a floor over the start, and a jump after it, are followed in order', () => {
  // A floor of 4 × 2 m, the same 3 m over it, and another beside the upper one.
  const quad = (x0: number, x1: number, y: number): number[] => [x0, y, 0, x1, y, 0, x1, y, 2, x0, y, 2];
  const data: NavMeshData = {
    vertices: [...quad(0, 4, 0), ...quad(0, 4, 3), ...quad(6, 8, 3)], polygons: [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]],
    links: [{ from: [3, 0, 1], to: [3, 3, 1], kind: 'ladder' }, { from: [4, 3, 1], to: [6, 3, 1], kind: 'jump' }],
  };
  const route = new RouteFinder(createNavMesh(data)).find([1, 0, 1], [7, 3, 1]);
  assert.equal(route.status, 'found');
  assert.deepEqual(linksOf(route), [-1, 0, -1, 1, -1, -1]);
  assert.deepEqual(Array.from({ length: route.count }, (_, i) => route.waypoints[i * 3 + 1]), [0, 0, 3, 3, 3, 3]);
  same(points(route), [[1, 1], [3, 1], [3, 1], [4, 1], [6, 1], [7, 1]]);
  near(route.cost, 2 + 3 + 1 + 2 + 1);
});

test('a search can price a kind of link or refuse it, and the walkers then differ', () => {
  // A floor with a wall from the top down to z = 3, and a ladder through the wall.
  const data: NavMeshData = { ...floor(5, 4, (i, j) => i === 2 && j < 3), links: [{ from: [1.5, 0, 0.5], to: [3.5, 0, 0.5], kind: 'ladder', cost: 3 }] };
  const finder = new RouteFinder(createNavMesh(data));
  const climbs = finder.find([0.5, 0, 0.5], [4.5, 0, 0.5]);
  assert.deepEqual(linksOf(climbs), [-1, 0, -1, -1]);
  near(climbs.cost, 5);
  const round = 2 * Math.hypot(1.5, 2.5) + 1;
  for (const ladder of [Infinity, 2]) {
    const walks = finder.find([0.5, 0, 0.5], [4.5, 0, 0.5], { links: new Map([['ladder', ladder]]) });
    assert.equal(walks.status, 'found');
    near(walks.cost, Math.min(round, 2 + 3 * ladder));
  }
  same(points(finder.find([0.5, 0, 0.5], [4.5, 0, 0.5], { links: new Map([['ladder', Infinity]]) })), [[0.5, 0.5], [2, 3], [3, 3], [4.5, 0.5]]);
});

test('closed doors and refused links decide what can be reached', () => {
  const mesh = createNavMesh(gap([across], { exit: [[7, 18], [18, 29]] }));
  const finder = new RouteFinder(mesh);
  mesh.setDoorClosed('exit', true);
  const shut = finder.find([1, 0, 1], [9, 0, 1]);
  assert.equal(shut.status, 'unreachable');
  near(shut.waypoints[shut.count * 3 - 3], 6.999, 2e-3);
  assert.deepEqual(linksOf(shut).filter((l) => l >= 0), [0]);
  mesh.setDoorClosed('exit', false);
  assert.equal(finder.find([1, 0, 1], [9, 0, 1]).status, 'found');
  const no = finder.find([1, 0, 1], [9, 0, 1], { links: new Map([['jump', Infinity]]) });
  assert.equal(no.status, 'unreachable');
  same(points(no), [[1, 1], [4, 1]]);
});

test('a costly floor is walked round, or through when going round costs more', () => {
  // 6 × 5 cells with area 1 in the middle column but for its last cell.
  const data: NavMeshData = { ...floor(5, 5, () => false, (i, j) => (i === 2 && j < 4 ? 1 : 0)), borderSpacing: 0.25 };
  const finder = new RouteFinder(createNavMesh(data));
  const start = [0.5, 0, 0.5], goal = [4.5, 0, 0.5];
  const straight = finder.find(start, goal);
  same(points(straight), [[0.5, 0.5], [4.5, 0.5]]);
  near(straight.cost, 4);
  near(finder.find(start, goal, { areas: [1, 2] }).cost, 5);
  const wary = finder.find(start, goal, { areas: [1, 50] });
  // Down to the row of cheap floor at the corners of the costly column.
  same(points(wary), [[0.5, 0.5], [2, 4], [3, 4], [4.5, 0.5]]);
  near(wary.cost, 2 * Math.hypot(1.5, 3.5) + 1);
  near(finder.find(start, goal).cost, 4);
});

test('a route may turn into a cheap area along its edge, not only at its corners', () => {
  // A road of 1 m along the bottom of a floor whose other cells cost 3. One long cell each, so only border points help.
  const data: NavMeshData = {
    vertices: [0, 0, 0, 20, 0, 0, 20, 0, 4, 0, 0, 4, 20, 0, 5, 0, 0, 5], polygons: [[0, 1, 2, 3], [3, 2, 4, 5]], areas: [1, 0],
  };
  const costs = { areas: [1, 3] };
  const at = (borderSpacing: number): number => new RouteFinder(createNavMesh({ ...data, borderSpacing })).find([1, 0, 3], [19, 0, 3], costs).cost;
  // Snell's law: the path meets the road with sin θ = 1/3, 1 m below the start: across in tan θ each end.
  const tan = 1 / Math.sqrt(8), exact = 2 * 3 * Math.hypot(1, tan) + 18 - 2 * tan;
  assert.ok(at(100) > exact + 3, `${at(100)}`);
  assert.ok(at(1) >= exact - 1e-9 && at(1) < exact + 0.4, `${at(1)} ${exact}`);
  assert.ok(at(0.1) >= exact - 1e-9 && at(0.1) < exact + 0.01, `${at(0.1)} ${exact}`);
});

test('on seeded meshes with areas, links and closed edges the cost is that of a plain Dijkstra search', () => {
  let linked = 0, cut = 0, weighed = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const next = random(seed * 977);
    const { data } = gridMesh(5, 4, 0.2, seed, seed % 2 ? {} : { triangles: true, jitter: 0.3 });
    const polygons = data.polygons as number[][];
    if (polygons.length < 3) continue;
    const areas = polygons.map(() => Math.floor(next() * 3));
    const inside = (): number[] => {
      const poly = polygons[Math.floor(next() * polygons.length)], w = poly.map(() => 0.1 + next()), sum = w.reduce((a, b) => a + b);
      return [0, 1, 2].map((k) => poly.reduce((a, v, i) => a + data.vertices[v * 3 + k] * w[i] / sum, 0));
    };
    const links = Array.from({ length: 3 }, (_, i) => {
      const from = inside(), to = inside();
      return { from, to, kind: i ? 'jump' : 'drop', cost: Math.hypot(to[0] - from[0], to[2] - from[2]) * (1 + next() * 0.3) };
    });
    // A shared edge as a door, closed in every third mesh.
    const uses = new Map<string, number[]>();
    for (const poly of polygons) poly.forEach((a, i) => {
      const b = poly[(i + 1) % poly.length], key = `${Math.min(a, b)},${Math.max(a, b)}`;
      uses.set(key, [...uses.get(key) ?? [], a, b]);
    });
    const shared = [...uses.values()].filter((e) => e.length === 4).map((e) => [e[0], e[1]]);
    const door = seed % 3 === 0 ? shared.slice(0, 3) : [];
    const spacing = seed % 4 === 0 ? 0.4 : 10;
    const weights = [1, 1 + next() * 2, 1 + next() * 8], jump = 1 + next();
    const mesh = createNavMesh({ ...data, areas, links, borderSpacing: spacing, doors: door.length ? { door } : {} });
    if (door.length) mesh.setDoorClosed('door', true);
    const finder = new RouteFinder(mesh);
    const reference = weightedSearch({ ...data, areas }, {
      weights, spacing, closed: door, links: links.map((l) => ({ ...l, cost: l.kind === 'jump' ? l.cost * jump : l.cost })),
    });
    for (let q = 0; q < 12; q++) {
      const start = inside(), goal = inside(), expected = reference.search(start, goal);
      const route = finder.find(start, goal, { areas: weights, links: new Map([['jump', jump]]) });
      const where = `seed ${seed} query ${q}: ${JSON.stringify([start, goal, points(route), linksOf(route)])}`;
      if (expected === Infinity) { assert.equal(route.status, 'unreachable', where); cut++; continue; }
      assert.equal(route.status, 'found', where);
      assert.ok(Math.abs(route.cost - expected) <= 1e-6 * (1 + expected), `${where}: cost ${route.cost}, not ${expected}`);
      // The waypoints and links given cost what the search says.
      let walked = 0;
      for (let i = 0; i + 1 < route.count; i++) {
        const link = route.links[i];
        const a = route.waypoints.subarray(i * 3, i * 3 + 3), b = route.waypoints.subarray(i * 3 + 3, i * 3 + 6);
        walked += link < 0 ? reference.segment(a, b) : mesh.links[link].cost * (mesh.links[link].kind === 'jump' ? jump : 1);
        if (link >= 0) linked++;
      }
      assert.ok(Math.abs(walked - expected) <= 1e-5 * (1 + expected), `${where}: the route costs ${walked}, not ${expected}`);
      if (route.cost > route.length + 0.1) weighed++;
    }
  }
  assert.ok(linked > 20 && cut > 10 && weighed > 100, `${linked} links, ${cut} cut off, ${weighed} weighed`);
});

test('without costs a mesh with areas gives the routes of one without', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const next = random(seed), { data } = gridMesh(8, 8, 0.2, seed, { triangles: seed % 2 === 0 });
    const areas = (data.polygons as number[][]).map(() => Math.floor(next() * 4));
    const plain = new RouteFinder(createNavMesh(data)), mixed = new RouteFinder(createNavMesh({ ...data, areas }));
    for (let q = 0; q < 20; q++) {
      const start = [next() * 8, 0, next() * 8], goal = [next() * 8, 0, next() * 8];
      const a = plain.find(start, goal), b = mixed.find(start, goal);
      assert.equal(b.status, a.status);
      assert.deepEqual(points(b), points(a));
      assert.equal(b.cost, a.cost);
      const c = mixed.find(start, goal, { areas: [1, 1, 1, 1] });
      assert.deepEqual(points(c), points(a));
    }
  }
});

test('the follower stops at a link, names it, and goes on when the game has played it', () => {
  const world = new World();
  for (const x of [2, 8]) world.createBody({ type: 'static', shape: boxShape(4, 1, 2), position: [x, -0.5, 1] });
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [1, 0.81, 1] });
  const finder = new RouteFinder(createNavMesh(gap([across])));
  const follower = new RouteFollower(character, finder, { speed: 2 });
  assert.equal(follower.goTo([9, 0, 1]).status, 'found');
  const step = (): void => { follower.step(1 / 60); world.step(1 / 60); };
  for (let i = 0; i < 600 && follower.link < 0; i++) step();
  assert.equal(follower.link, 0);
  near(character.position.x, 3.5, 0.03);
  const held = character.position.x;
  for (let i = 0; i < 60; i++) step();
  assert.equal(character.position.x, held, 'the character waits for the game');
  assert.equal(follower.done, false);
  character.position.x = 6.5;
  follower.finishLink();
  assert.equal(follower.link, -1);
  for (let i = 0; i < 600 && !follower.done; i++) step();
  assert.equal(follower.done, true);
  near(character.position.x, 9, 0.03);
  // Standing at a link's start when the route is taken.
  character.position.x = 3.5;
  follower.goTo([9, 0, 1]);
  step();
  assert.equal(follower.link, 0);
  follower.stop();
  assert.equal(follower.link, -1);
  const fresh = new RouteFollower(character, finder, { speed: 2 });
  fresh.goTo([9, 0, 1]);
  assert.equal(fresh.link, 0);
  fresh.finishLink();
  assert.equal(fresh.next, 1);
});

test('bad links, areas and costs are refused by name', () => {
  const bad = (change: Partial<NavMeshData>, message: RegExp): void => assert.throws(() => createNavMesh({ ...gap([]), ...change }), message);
  const link = (over: object): void => bad({ links: [across, { ...across, ...over }] }, /link 1/);
  link({ kind: '' });
  link({ cost: 2.9 });
  link({ cost: Infinity });
  link({ radius: 0 });
  link({ to: [5, 0, 1], radius: 0.5 });
  link({ from: [1, Number.NaN, 1] });
  bad({ areas: [0] }, /areas must name one area/);
  bad({ areas: new Array(16).fill(-1) }, /areas\[0\]/);
  bad({ borderSpacing: 0 }, /borderSpacing/);
  bad({ links: {} as unknown as NavLinkData[] }, /links must be a list/);
  const finder = new RouteFinder(createNavMesh(gap([across])));
  assert.throws(() => finder.find([1, 0, 1], [9, 0, 1], { areas: [1, 0.9] }), /area 1 must be 1 or more/);
  assert.throws(() => finder.find([1, 0, 1], [9, 0, 1], { areas: [Infinity] }), /area 0/);
  assert.throws(() => finder.find([1, 0, 1], [9, 0, 1], { links: new Map([['jump', 0.5]]) }), /"jump" links/);
  // A link end off the mesh within its radius is moved onto it.
  const moved = createNavMesh(gap([{ from: [4.4, 0.1, 1], to: [6.5, 0, 1], kind: 'jump' }]));
  assert.deepEqual(moved.links[0].from, [4, 0, 1]);
  near(moved.links[0].cost, 2.5);
});

test('a link that costs "only when nothing else" is not searched for bound by bound', () => {
  const w = 30, vertices: number[] = [], polygons: number[][] = [];
  for (let j = 0; j <= w; j++) for (let i = 0; i <= w; i++) vertices.push(i, 0, j);
  for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
    if (i === w >> 1 || (i % 4 === 2 && j % 4 === 2)) continue;
    const a = j * (w + 1) + i;
    polygons.push([a, a + 1, a + w + 2, a + w + 1]);
  }
  const m = w >> 1, mesh = createNavMesh({ vertices, polygons, links: [{ from: [m - 0.5, 0, 0.5], to: [m + 1.5, 0, 0.5], kind: 'teleport' }] });
  const route = new RouteFinder(mesh).find([0.5, 0, w - 0.5], [w - 0.5, 0, w - 0.5], { links: new Map([['teleport', 1e9]]) });
  assert.equal(route.status, 'found');
  assert.ok(route.searched < 100_000, `looked through ${route.searched} polygons`);
});

test('parts are reached over links listed against their way', () => {
  const vertices: number[] = [], polygons: number[][] = [], links: { from: number[]; to: number[]; kind: string }[] = [], n = 40;
  for (let i = 0; i < n; i++) {
    const v = vertices.length / 3;
    vertices.push(i * 4, 0, 0, i * 4 + 2, 0, 0, i * 4 + 2, 0, 2, i * 4, 0, 2);
    polygons.push([v, v + 1, v + 2, v + 3]);
    if (i > 0) links.unshift({ from: [i * 4 - 2, 0, 1], to: [i * 4, 0, 1], kind: 'jump' });
  }
  const finder = new RouteFinder(createNavMesh({ vertices, polygons, links }));
  for (let k = 0; k < 2; k++) assert.equal(finder.find([1, 0, 1], [(n - 1) * 4 + 1, 0, 1]).status, 'found');
  assert.equal(finder.find([(n - 1) * 4 + 1, 0, 1], [1, 0, 1]).status, 'unreachable');
});
