// The route-finding experiment (examples/route-finding-experiment). The room's expected corners and lengths are
// worked out by hand from its plan; the random meshes are checked against the plain solvers of route-finding-meshes.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavMesh, type NavMesh, type NavMeshData } from '../../examples/route-finding-experiment/nav-mesh.ts';
import { RouteFinder, type Route } from '../../examples/route-finding-experiment/route-finder.ts';
import { RouteFollower } from '../../examples/route-finding-experiment/follow.ts';
import {
  addRoomColliders, BLOCK, DOORS, GOAL, OUTER_WALLS, roomMesh, START, wallBody, type DoorName, type FloorRect,
} from '../../examples/route-finding-experiment/two-routes.ts';
import { CharacterController, World, type Body } from '../../src/physics/index.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { corridorShortest, dijkstraCost, gridMesh, random, sharedEdges } from './route-finding-meshes.ts';

const points = (r: Route): number[][] => Array.from({ length: r.count }, (_, i) => [r.waypoints[i * 3], r.waypoints[i * 3 + 2]]);
const corridor = (r: Route): number[] => Array.from(r.polygons.subarray(0, r.polygonCount));
const near = (actual: number, expected: number, within = 1e-9): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
/** The waypoints with those on a straight line between their neighbours left out. */
function corners(r: Route): number[][] {
  const all = points(r);
  return all.filter((p, i) => {
    if (i === 0 || i === all.length - 1) return true;
    const a = all[i - 1], b = all[i + 1];
    return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) > 1e-9;
  });
}
function same(actual: number[][], expected: number[][]): void {
  assert.equal(actual.length, expected.length, JSON.stringify(actual));
  actual.forEach((p, i) => { near(p[0], expected[i][0]); near(p[1], expected[i][1]); });
}

// The room's polygons, row by row from z = 0: 0–4 north of the block, 5 west of it, 6 east of it, 7–11 south of it.
const NORTH = [5, 0, 1, 2, 3, 4, 6], SOUTH = [5, 7, 8, 9, 10, 11, 6];

test('the shorter route is taken, with its corners 0.4 m from the block', () => {
  const route = new RouteFinder(createNavMesh(roomMesh()), { radius: 0.4 }).find(START, GOAL);
  assert.equal(route.status, 'found');
  assert.deepEqual(corridor(route), NORTH);
  same(corners(route), [[1, 3], [4, 1.6], [8, 1.6], [11, 3]]);
  near(route.length, 2 * Math.sqrt(3 * 3 + 1.4 * 1.4) + 4);
  // Over the portal midpoints: two diagonals of 1 × 1, two of 2 × 1, and 4 m straight.
  near(route.cost, 2 * Math.SQRT2 + 2 * Math.sqrt(5) + 4);
});

test('the funnel turns exactly at the block corners when the radius is 0', () => {
  const route = new RouteFinder(createNavMesh(roomMesh())).find(START, GOAL);
  same(corners(route), [[1, 3], [4, 2], [8, 2], [11, 3]]);
  near(route.length, 2 * Math.sqrt(10) + 4);
});

test('closing a door takes the other route, closing both reports the nearest reachable point', () => {
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh, { radius: 0.4 });
  mesh.setDoorClosed('north', true);
  let route = finder.find(START, GOAL);
  assert.equal(route.status, 'found');
  assert.deepEqual(corridor(route), SOUTH);
  same(corners(route), [[1, 3], [4, 5.4], [8, 5.4], [11, 3]]);
  near(route.length, 2 * Math.sqrt(3 * 3 + 2.4 * 2.4) + 4);
  mesh.setDoorClosed('south', true);
  route = finder.find(START, GOAL);
  assert.equal(route.status, 'unreachable');
  // The north door's near side, 0.4 m off the block: 5.5 m west and 1.4 m north of the goal. The south one is 6.0 m.
  same(corners(route), [[1, 3], [4, 1.6], [5.5, 1.6]]);
  near(route.goalMoved, Math.sqrt(5.5 * 5.5 + 1.4 * 1.4));
  mesh.setDoorClosed('north', false);
  assert.deepEqual(corridor(finder.find(START, GOAL)), NORTH);
});

test('an agent too wide for the north passage takes the south one', () => {
  const mesh = createNavMesh(roomMesh());
  assert.deepEqual(corridor(new RouteFinder(mesh, { radius: 0.99 }).find(START, GOAL)), NORTH);
  assert.deepEqual(corridor(new RouteFinder(mesh, { radius: 1.2 }).find(START, GOAL)), SOUTH);
  assert.equal(new RouteFinder(mesh, { radius: 1.6 }).find(START, GOAL).status, 'unreachable');
});

test('a start or goal off the mesh moves to the nearest point, ties to the lower polygon', () => {
  const finder = new RouteFinder(createNavMesh(roomMesh()), { radius: 0.4 });
  // The middle of the block is as far from the north edge as from the south one.
  let route = finder.find([6, 0, 3.5], GOAL);
  same([points(route)[0]], [[6, 1.6]]);
  near(route.startMoved, 1.9);
  near(route.goalMoved, 0);
  route = finder.find(START, [20, 0, 3]);
  same([points(route)[route.count - 1]], [[11.6, 3]]);
  near(route.goalMoved, 8.4);
  assert.equal(route.status, 'found');
  // Start and goal in one polygon: the straight line, and a goal inside a wall's margin moves out of it.
  route = finder.find([1, 0, 3], [3.9, 0, 4]);
  same(points(route), [[1, 3], [3.6, 4]]);
  near(route.goalMoved, 0.3);
});

test('two equal routes resolve the same way every time', () => {
  const data = roomMesh(), vertices = Array.from(data.vertices);
  // South edge of the room from z = 8 to 7: both passages are 2 m wide and mirror images about z = 3.5.
  for (let i = 2; i < vertices.length; i += 3) if (vertices[i] === 8) vertices[i] = 7;
  const mesh = createNavMesh({ ...data, vertices }), finder = new RouteFinder(mesh, { radius: 0.4 });
  const first = finder.find([1, 0, 3.5], [11, 0, 3.5]);
  assert.deepEqual(corridor(first), NORTH);
  const cost = first.cost, waypoints = points(first);
  finder.find(GOAL, START);
  assert.deepEqual(points(finder.find([1, 0, 3.5], [11, 0, 3.5])), waypoints);
  assert.deepEqual(points(new RouteFinder(mesh, { radius: 0.4 }).find([1, 0, 3.5], [11, 0, 3.5])), waypoints);
  mesh.setDoorClosed('north', true);
  near(finder.find([1, 0, 3.5], [11, 0, 3.5]).cost, cost);
});

test('either winding and a sloped floor give the same route, with the floor\'s heights', () => {
  const data = roomMesh(), vertices = Array.from(data.vertices);
  for (let i = 0; i < vertices.length; i += 3) vertices[i + 1] = vertices[i] * 0.25;
  const reversed = Array.from(data.polygons, (p) => Array.from(p).reverse());
  const route = new RouteFinder(createNavMesh({ ...data, vertices, polygons: reversed }), { radius: 0.4 }).find([1, 0.25, 3], [11, 2.75, 3]);
  same(corners(route), [[1, 3], [4, 1.6], [8, 1.6], [11, 3]]);
  near(route.startMoved, 0);
  near(route.waypoints[3 * route.count - 2], 2.75);
  for (let i = 0; i < route.count; i++) near(route.waypoints[i * 3 + 1], route.waypoints[i * 3] * 0.25);
});

test('A* finds what Dijkstra finds, and the funnel the shortest path of its corridor', () => {
  let compared = 0, unreachable = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const triangles = seed % 2 === 0, radius = seed % 3 === 0 ? 0.2 : 0;
    const { data } = gridMesh(9, 9, triangles ? 0.2 : 0.25, seed, { triangles, jitter: triangles ? 0.5 : 0 });
    const mesh = createNavMesh(data), finder = new RouteFinder(mesh, { radius }), portals = sharedEdges(data);
    assert.equal(mesh.portalCount, portals.length);
    const wall = new Set<number>();
    const shared = new Set(portals.map((e) => `${Math.min(e.a, e.b)},${Math.max(e.a, e.b)}`));
    for (const poly of data.polygons as number[][]) {
      poly.forEach((a, i) => {
        const b = poly[(i + 1) % poly.length];
        if (!shared.has(`${Math.min(a, b)},${Math.max(a, b)}`)) { wall.add(a); wall.add(b); }
      });
    }
    const v = data.vertices;
    /** The portal as the radius leaves it, or null when the agent does not fit. */
    const gate = (a: number, b: number): number[] | null => {
      const dx = v[b * 3] - v[a * 3], dz = v[b * 3 + 2] - v[a * 3 + 2], length = Math.hypot(dx, dz);
      const ia = wall.has(a) ? radius : 0, ib = wall.has(b) ? radius : 0;
      if (length < ia + ib) return null;
      return [v[a * 3] + dx * ia / length, v[a * 3 + 2] + dz * ia / length, v[b * 3] - dx * ib / length, v[b * 3 + 2] - dz * ib / length];
    };
    const open = portals.filter((e) => gate(e.a, e.b) !== null);
    const next = random(seed * 7919);
    for (let q = 0; q < 12; q++) {
      const centre = (p: number): number[] => {
        const poly = data.polygons[p] as number[];
        return [0, 1, 2].map((k) => poly.reduce((sum, i) => sum + v[i * 3 + k], 0) / poly.length);
      };
      const from = Math.floor(next() * data.polygons.length), to = Math.floor(next() * data.polygons.length);
      const start = centre(from), goal = centre(to);
      const route = finder.find(start, goal);
      // A centre nearer than the radius to a wall moves; the reference starts from where the finder did.
      if (route.startMoved > 1e-9 || route.goalMoved > 1e-9 && route.status === 'found') continue;
      const expected = dijkstraCost(data, open, start, from, goal, to);
      if (expected === Infinity) { assert.equal(route.status, 'unreachable', `seed ${seed} query ${q}`); unreachable++; continue; }
      assert.equal(route.status, 'found', `seed ${seed} query ${q}`);
      near(route.cost, expected, 1e-6);
      const list = corridor(route);
      assert.equal(list[0], from);
      assert.equal(list[list.length - 1], to);
      const gates = list.slice(1).map((p, i) => {
        const e = open.find((o) => (o.p === p && o.q === list[i]) || (o.q === p && o.p === list[i]))!;
        return gate(e.a, e.b)!;
      });
      near(route.length, corridorShortest(start, goal, gates), 1e-6);
      compared++;
    }
  }
  assert.ok(compared > 250 && unreachable > 20, `${compared} compared, ${unreachable} unreachable`);
});

test('bad mesh data and bad queries are refused by name', () => {
  const quad = { vertices: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], polygons: [[0, 1, 2, 3]] };
  const bad = (data: NavMeshData, message: RegExp): void => { assert.throws(() => createNavMesh(data), message); };
  bad({ vertices: [0, 0, 0, 1], polygons: [[0, 1, 2]] }, /x, y, z/);
  bad({ ...quad, vertices: [0, 0, 0, 1, Number.NaN, 0, 1, 0, 1, 0, 0, 1] }, /vertices\[4\]/);
  bad({ ...quad, polygons: [] }, /no polygons/);
  bad({ ...quad, polygons: [[0, 1]] }, /polygon 0 needs/);
  bad({ ...quad, polygons: [[0, 1, 4]] }, /names vertex 4/);
  bad({ ...quad, polygons: [[0, 1, 2, 1]] }, /twice/);
  bad({ ...quad, polygons: [[0, 2, 1, 3]] }, /not convex/);
  bad({ vertices: [0, 0, 0, 2, 0, 0, 1, 0, 0.5, 1, 0, 2], polygons: [[0, 1, 2, 3]] }, /not convex/);
  bad({ vertices: [0, 0, 0, 1, 0, 0, 2, 0, 0], polygons: [[0, 1, 2]] }, /not convex/);
  // A five-pointed star turns one way at every corner and goes round twice.
  const star: number[] = [];
  for (let i = 0; i < 5; i++) star.push(Math.cos(i * 4 * Math.PI / 5), 0, Math.sin(i * 4 * Math.PI / 5));
  bad({ vertices: star, polygons: [[0, 1, 2, 3, 4]] }, /not convex/);
  bad({ vertices: quad.vertices, polygons: [[0, 1, 2], [0, 1, 3]] }, /same side/);
  bad({ vertices: [...quad.vertices, 0.5, 0, -1, 0.5, 0, -2], polygons: [[0, 1, 2], [1, 0, 4], [0, 1, 5]] }, /edge 1-0|edge 0-1/);
  bad({ ...quad, doors: { gate: [[0, 1]] } }, /door "gate" edge 0/);
  const mesh: NavMesh = createNavMesh(quad);
  assert.throws(() => mesh.setDoorClosed('gate', true), /no door "gate"/);
  assert.throws(() => new RouteFinder(mesh, { radius: -1 }), /radius/);
  assert.throws(() => new RouteFinder(mesh).find([0, 0, Number.NaN], [1, 0, 1]), /finite/);
});

/** Distance on the floor from a point to a rectangle. */
const clearOf = (x: number, z: number, r: FloorRect): number => Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.z0 - z, 0, z - r.z1));

test('a character controller walks the routes through the room\'s colliders, past neither door nor wall', () => {
  const RADIUS = 0.3, dt = 1 / 60;
  const world = new World({ timestep: dt });
  addRoomColliders(world);
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh, { radius: 0.4 });
  const shut = new Map<DoorName, Body>();
  const close = (name: DoorName): void => { mesh.setDoorClosed(name, true); shut.set(name, wallBody(world, DOORS[name])); };
  /** Walks from the start and returns the track, checking the clearance after every step. */
  const walk = (): { route: Route; track: number[][] } => {
    const character = new CharacterController(world, { radius: RADIUS, halfHeight: 0.5, position: [START[0], 0.81, START[2]] });
    const route = finder.find(START, GOAL), follower = new RouteFollower(character, 3), track: number[][] = [];
    follower.follow(route);
    for (let step = 0; !follower.done; step++) {
      assert.ok(step < 600, `still walking at ${JSON.stringify(track[track.length - 1])}`);
      follower.step(dt);
      world.step(dt);
      const { x, y, z } = character.position;
      track.push([x, z]);
      for (const wall of [...OUTER_WALLS, BLOCK, ...Array.from(shut.keys(), (name) => DOORS[name])]) {
        assert.ok(clearOf(x, z, wall) >= RADIUS - 1e-3, `inside a wall at ${x}, ${z}`);
      }
      near(y, 0.81, 0.02);
    }
    character.body.remove();
    return { route, track };
  };
  const arrives = (track: number[][], x: number, z: number): void => {
    const [ax, az] = track[track.length - 1];
    assert.ok(Math.hypot(ax - x, az - z) <= 0.03, `ended at ${ax}, ${az}, not ${x}, ${z}`);
  };
  let { route, track } = walk();
  arrives(track, 11, 3);
  assert.ok(track.some(([x, z]) => x > 5 && x < 7 && z < 2));
  // 10.62 m at 3 m/s is 213 frames; a controller sliding along a wall would take longer.
  assert.ok(track.length >= 212 && track.length <= 225, `${track.length} frames`);
  close('north');
  ({ route, track } = walk());
  arrives(track, 11, 3);
  assert.ok(track.some(([x, z]) => x > 5 && x < 7 && z > 5));
  assert.ok(track.every(([x, z]) => x < 5 || x > 7 || z > 5));
  close('south');
  ({ route, track } = walk());
  assert.equal(route.status, 'unreachable');
  arrives(track, 5.5, 1.6);
});

test('repeated queries allocate nothing after the first', async () => {
  const outputs = await checkAllocationProbe(new URL('./route-finding-alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"name":"route queries","sampledBytes":0,/);
});
