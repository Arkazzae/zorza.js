// zorzajs/navigation. Expected routes in the room (examples/route-finding-check/two-routes.ts) are worked out by hand
// from its plan; other meshes are checked against the separate searches of meshes.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavMesh, RouteFinder, RouteFollower, type NavMeshData, type Route } from '../../src/navigation/index.ts';
import {
  addRoomColliders, BLOCK, DOORS, GOAL, OUTER_WALLS, roomMesh, START, wallBody, type DoorName, type FloorRect,
} from '../../examples/route-finding-check/two-routes.ts';
import { boxShape, CharacterController, World, type Body } from '../../src/physics/index.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { gridMesh, gridSearch, preparedGridMesh, random, visibilitySearch } from './meshes.ts';

const points = (r: Route): number[][] => Array.from({ length: r.count }, (_, i) => [r.waypoints[i * 3], r.waypoints[i * 3 + 2]]);
const near = (actual: number, expected: number, within = 1e-9): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
function same(actual: number[][], expected: number[][]): void {
  assert.equal(actual.length, expected.length, JSON.stringify(actual));
  actual.forEach((p, i) => { near(p[0], expected[i][0]); near(p[1], expected[i][1]); });
}
/** Metres along the two diagonals from the start and to the goal, around corners 1.4 m or 2.4 m off their line. */
const AROUND = (off: number): number => 2 * Math.sqrt(2.6 * 2.6 + off * off) + 4.8;

test('the shorter route is taken, turning at the two corners of the prepared block', () => {
  const route = new RouteFinder(createNavMesh(roomMesh())).find(START, GOAL);
  assert.equal(route.status, 'found');
  same(points(route), [[1, 3], [3.6, 1.6], [8.4, 1.6], [11, 3]]);
  near(route.length, AROUND(1.4));
  // West cell, north cells, the door's strip, north cells, east cell: the six portals in between, turns included.
  assert.equal(route.portalCount, 6);
});

test('closing a door takes the other route, closing both reports the nearest reachable point', () => {
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  mesh.setDoorClosed('north', true);
  let route = finder.find(START, GOAL);
  assert.equal(route.status, 'found');
  same(points(route), [[1, 3], [3.6, 5.4], [8.4, 5.4], [11, 3]]);
  near(route.length, AROUND(2.4));
  mesh.setDoorClosed('south', true);
  route = finder.find(START, GOAL);
  assert.equal(route.status, 'unreachable');
  // The north door's near side at the block's edge: 5.5 m west and 1.4 m north of the goal. The south one is 6.0 m.
  // That point is the door's corner, so the route ends 1 mm short of it, towards the middle of the cell west of the
  // door: 3.6 to 5.5 by 0.4 to 1.6.
  const away = Math.hypot(0.95, 0.6), end = [5.5 - 0.001 * 0.95 / away, 1.6 - 0.001 * 0.6 / away];
  same(points(route), [[1, 3], [3.6, 1.6], end]);
  near(route.goalMoved, Math.hypot(11 - end[0], 3 - end[1]));
  mesh.setDoorClosed('north', false);
  near(finder.find(START, GOAL).length, AROUND(1.4));
  assert.throws(() => mesh.setDoorClosed('gate', true), /no door "gate"/);
});

test('a start or goal off the mesh moves to the nearest point, ties to the lower polygon', () => {
  const finder = new RouteFinder(createNavMesh(roomMesh()));
  // The middle of the block is as far from the north edge of the hole as from the south one.
  let route = finder.find([6, 0, 3.5], GOAL);
  same([points(route)[0]], [[6, 1.6]]);
  near(route.startMoved, 1.9);
  near(route.goalMoved, 0);
  route = finder.find(START, [20, 0, 3]);
  same([points(route)[route.count - 1]], [[11.6, 3]]);
  near(route.goalMoved, 8.4);
  assert.equal(route.status, 'found');
  same(points(finder.find([1, 0, 3], [3, 0, 4])), [[1, 3], [3, 4]]);
});

test('a moved point keeps the radius from the walls of every polygon, not only its own', () => {
  const RADIUS = 0.3, side = 9, { blocked } = gridMesh(side, side, 0.2, 5);
  const finder = new RouteFinder(createNavMesh(preparedGridMesh(side, side, blocked, RADIUS)));
  /** Distance to the nearest missing cell or the outside. */
  const clearance = (x: number, z: number): number => {
    let least = Math.min(x, z, side - x, side - z);
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) if (blocked[j * side + i]) least = Math.min(least, Math.hypot(Math.max(i - x, 0, x - i - 1), Math.max(j - z, 0, z - j - 1)));
    }
    return least;
  };
  const next = random(3);
  let moved = 0;
  for (let q = 0; q < 400; q++) {
    const route = finder.find([next() * side, 0, next() * side], [next() * side, 0, next() * side]);
    if (route.startMoved > 0) moved++;
    for (let i = 0; i < route.count; i++) assert.ok(clearance(route.waypoints[i * 3], route.waypoints[i * 3 + 2]) >= RADIUS - 1e-9);
  }
  assert.ok(moved > 50, `${moved} starts moved`);
});

test('two equal routes resolve the same way every time', () => {
  const data = roomMesh(), vertices = Array.from(data.vertices);
  // South edge of the mesh from z = 7.6 to 6.6: both passages are 1.2 m wide and mirror images about z = 3.5.
  for (let i = 2; i < vertices.length; i += 3) if (vertices[i] === 7.6) vertices[i] = 6.6;
  const mesh = createNavMesh({ ...data, vertices }), finder = new RouteFinder(mesh);
  const waypoints = points(finder.find([1, 0, 3.5], [11, 0, 3.5]));
  same(waypoints, [[1, 3.5], [3.6, 1.6], [8.4, 1.6], [11, 3.5]]);
  finder.find(GOAL, START);
  assert.deepEqual(points(finder.find([1, 0, 3.5], [11, 0, 3.5])), waypoints);
  assert.deepEqual(points(new RouteFinder(mesh).find([1, 0, 3.5], [11, 0, 3.5])), waypoints);
});

test('either winding and a sloped floor give the same route, with the floor\'s heights', () => {
  const data = roomMesh(), vertices = Array.from(data.vertices);
  for (let i = 0; i < vertices.length; i += 3) vertices[i + 1] = vertices[i] * 0.25;
  const reversed = Array.from(data.polygons, (p) => Array.from(p).reverse());
  const route = new RouteFinder(createNavMesh({ ...data, vertices, polygons: reversed })).find([1, 0.25, 3], [11, 2.75, 3]);
  same(points(route), [[1, 3], [3.6, 1.6], [8.4, 1.6], [11, 3]]);
  near(route.startMoved, 0);
  for (let i = 0; i < route.count; i++) near(route.waypoints[i * 3 + 1], route.waypoints[i * 3] * 0.25);
});

/**
 * A lower floor (0 … 8 × 0 … 4) and, right over it, a deck 3 m up. Between them: a ramp on from the lower floor's east
 * end to a landing 1.5 m up, a second ramp back west beside the first, and the deck's other half.
 */
function twoFloors(): NavMeshData {
  const vertices = [
    0, 0, 0, 8, 0, 0, 8, 0, 4, 0, 0, 4, // 0–3: lower floor
    12, 1.5, 0, 12, 1.5, 4, // 4, 5: top of the first ramp
    14, 1.5, 0, 14, 1.5, 4, 14, 1.5, 8, 12, 1.5, 8, // 6–9: landing
    8, 3, 4, 8, 3, 8, // 10, 11: top of the second ramp
    0, 3, 4, 0, 3, 8, 0, 3, 0, 8, 3, 0, // 12–15: deck
  ];
  const polygons = [[0, 1, 2, 3], [1, 4, 5, 2], [4, 6, 7, 5], [5, 7, 8, 9], [10, 5, 9, 11], [12, 10, 11, 13], [14, 15, 10, 12]];
  return { vertices, polygons };
}

test('floors over one another are told apart by height, and the ramps join them', () => {
  const finder = new RouteFinder(createNavMesh(twoFloors()));
  let route = finder.find([2, 0, 2], [6, 0, 2]);
  same(points(route), [[2, 2], [6, 2]]);
  route = finder.find([2, 3, 2], [6, 3, 2]);
  same(points(route), [[2, 2], [6, 2]]);
  near(route.waypoints[1], 3);
  // Straight up is a walk round: out to the ramps, over the landing and back.
  route = finder.find([2, 0, 2], [2, 3, 2]);
  assert.equal(route.status, 'found');
  near(route.startMoved, 0);
  near(route.goalMoved, 0);
  const at = points(route);
  assert.ok(at.some(([x]) => x >= 12), JSON.stringify(at));
  // A turn at the foot of the second ramp, (12, 4), and at the deck's inner corner, (8, 4): over XZ.
  let flat = 0;
  for (let i = 1; i < at.length; i++) flat += Math.hypot(at[i][0] - at[i - 1][0], at[i][1] - at[i - 1][1]);
  near(flat, Math.hypot(10, 2) + Math.hypot(4, 0) + Math.hypot(6, 2));
  // A point of the route between the floors has the ramp's height.
  for (let i = 0; i < route.count; i++) {
    const x = route.waypoints[i * 3], y = route.waypoints[i * 3 + 1];
    if (x > 8 && x < 12) near(y, route.waypoints[i * 3 + 2] < 4 ? (x - 8) * 0.375 : 3 - (x - 8) * 0.375);
  }
  // The first waypoint between is where the floor starts to rise, on a straight leg; the other two are turns.
  assert.equal(route.count, 5);
  near(route.waypoints[3], 8);
  near(route.waypoints[5], 3.2);
});

test('the routes are the shortest over the mesh on the four measured meshes', () => {
  for (const [side, triangles] of [[11, false], [36, false], [8, true], [25, true]] as const) {
    const { data, blocked } = gridMesh(side, side, 0.2, 7, { triangles });
    const finder = new RouteFinder(createNavMesh(data)), shortest = gridSearch(side, side, blocked);
    const next = random(99);
    const point = (): number[] => {
      for (;;) {
        const x = next() * side, z = next() * side;
        if (blocked[Math.floor(z) * side + Math.floor(x)] === 0) return [x, 0, z];
      }
    };
    let found = 0;
    for (let q = 0; q < 600; q++) {
      const a = point(), b = point(), route = finder.find(a, b), expected = shortest(a, b);
      assert.equal(route.status === 'found', expected !== Infinity, `side ${side} query ${q}`);
      if (route.status !== 'found') continue;
      near(route.length / expected, 1, 1e-6);
      found++;
    }
    assert.ok(found > 500, `${found} found`);
  }
});

test('on jittered meshes with closed doors the routes are the shortest too', () => {
  let compared = 0, unreachable = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const triangles = seed % 2 === 0;
    const { data, blocked } = gridMesh(8, 8, triangles ? 0.15 : 0.2, seed, { triangles, jitter: triangles ? 0.6 : 0.35 });
    // Every seventh shared edge is a door.
    const uses = new Map<string, number[]>(), shared: number[][] = [];
    for (const poly of data.polygons as number[][]) {
      poly.forEach((a, i) => {
        const b = poly[(i + 1) % poly.length], key = a < b ? `${a},${b}` : `${b},${a}`;
        if (uses.has(key)) shared.push([a, b]); else uses.set(key, [a, b]);
      });
    }
    const gate = shared.filter((_, i) => i % 7 === 0);
    const mesh = createNavMesh({ ...data, doors: { gate } }), finder = new RouteFinder(mesh);
    const open = visibilitySearch(data), shut = visibilitySearch(data, gate);
    const next = random(seed * 31);
    for (let q = 0; q < 30; q++) {
      mesh.setDoorClosed('gate', q % 2 === 1);
      const point = (): number[] => {
        for (;;) {
          const x = 0.4 + next() * 7.2, z = 0.4 + next() * 7.2;
          if (blocked[Math.floor(z) * 8 + Math.floor(x)] === 0) return [x, 0, z];
        }
      };
      const a = point(), b = point(), route = finder.find(a, b);
      // With jitter a point of a present cell can be just off the mesh; the reference takes points on it.
      if (route.startMoved > 0 || (route.status === 'found' && route.goalMoved > 0)) continue;
      const expected = (q % 2 === 1 ? shut : open)(a, b);
      assert.equal(route.status === 'found', expected !== Infinity, `seed ${seed} query ${q}`);
      if (expected === Infinity) { unreachable++; continue; }
      near(route.length, expected, 1e-6);
      compared++;
    }
  }
  assert.ok(compared > 700 && unreachable > 50, `${compared} compared, ${unreachable} unreachable`);
});

test('a short route costs the same on a mesh a hundred times larger', () => {
  const cost = (side: number): number => {
    const route = new RouteFinder(createNavMesh(gridMesh(side, side, 0, 1).data)).find([2.5, 0, 2.5], [6.5, 0, 4.5]);
    assert.equal(route.status, 'found');
    return route.searched;
  };
  assert.equal(cost(100), cost(10));
  // Behind a wall: the search turns corners and must not read the far side of an open floor.
  const walled = (side: number): number => {
    const { data } = gridMesh(side, side, 0, 1);
    const polygons = (data.polygons as number[][]).filter((_, p) => !(p % side === 5 && Math.floor(p / side) >= 1 && Math.floor(p / side) <= 6));
    const route = new RouteFinder(createNavMesh({ ...data, polygons })).find([3.5, 0, 4.5], [7.5, 0, 4.5]);
    assert.ok(route.status === 'found' && route.count > 2);
    return route.searched;
  };
  assert.ok(walled(100) <= walled(20) * 1.5, `${walled(100)} against ${walled(20)}`);
});

test('bad mesh data and bad queries are refused by name', () => {
  const quad = { vertices: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], polygons: [[0, 1, 2, 3]] };
  const bad = (data: NavMeshData, message: RegExp): void => { assert.throws(() => createNavMesh(data), message); };
  bad({ vertices: [0, 0, 0, 1], polygons: [[0, 1, 2]] }, /x, y, z/);
  bad({ vertices: { length: 3e9 }, polygons: [[0, 1, 2]] }, /x, y, z/);
  bad({ ...quad, vertices: [0, 0, 0, 1, Number.NaN, 0, 1, 0, 1, 0, 0, 1] }, /vertices\[4\]/);
  bad({ ...quad, vertices: [0, 0, 0, 1e300, 0, 0, 1, 0, 1, 0, 0, 1] }, /vertices\[3\]/);
  bad({ ...quad, polygons: [] }, /no polygons/);
  bad({ ...quad, polygons: { length: 3e9 } }, /no polygons, or more/);
  bad({ ...quad, polygons: [[0, 1]] }, /polygon 0 needs/);
  bad({ ...quad, polygons: [{ length: 3e9 }] }, /polygon 0 needs/);
  bad({ ...quad, polygons: [[0, 1, 4]] }, /names vertex 4/);
  bad({ ...quad, polygons: [[0, 1, 2, 1]] }, /twice/);
  bad({ ...quad, polygons: [[0, 2, 1, 3]] }, /polygon 0 is not convex/);
  bad({ vertices: [0, 0, 0, 2, 0, 0, 1, 0, 0.5, 1, 0, 2], polygons: [[0, 1, 2, 3]] }, /not convex/);
  bad({ vertices: [0, 0, 0, 1, 0, 0, 2, 0, 0], polygons: [[0, 1, 2]] }, /not convex/);
  // A five-pointed star turns one way at every corner and goes round twice.
  const star: number[] = [];
  for (let i = 0; i < 5; i++) star.push(Math.cos(i * 4 * Math.PI / 5), 0, Math.sin(i * 4 * Math.PI / 5));
  bad({ vertices: star, polygons: [[0, 1, 2, 3, 4]] }, /not convex/);
  bad({ vertices: quad.vertices, polygons: [[0, 1, 2], [0, 1, 3]] }, /same side/);
  bad({ vertices: [...quad.vertices, 0.5, 0, -1, 0.5, 0, -2], polygons: [[0, 1, 2], [1, 0, 4], [0, 1, 5]] }, /edge 1-0|edge 0-1/);
  bad({ ...quad, doors: { gate: [[0, 1]] } }, /door "gate" edge 0/);
  bad({ ...quad, doors: { gate: [] } }, /door "gate" has no edges/);
  const finder = new RouteFinder(createNavMesh(quad));
  assert.throws(() => finder.find([0, 0, Number.NaN], [1, 0, 1]), /three numbers/);
  assert.throws(() => finder.find([0, 0, 0], [1e300, 0, 1]), /three numbers/);
  assert.throws(() => new RouteFinder({} as never), /createNavMesh/);
});

test('many polygons over one another load quickly', () => {
  // 20,000 separate triangles with the same large box: a grid fine enough to hold them all would be enormous.
  const vertices: number[] = [], polygons: number[][] = [];
  for (let i = 0; i < 20000; i++) {
    vertices.push(0, i, 0, 1000, i, 0, 0, i, 1000);
    polygons.push([i * 3, i * 3 + 1, i * 3 + 2]);
  }
  const started = performance.now();
  const finder = new RouteFinder(createNavMesh({ vertices, polygons }));
  assert.ok(performance.now() - started < 3000);
  near(finder.find([1, 700, 1], [5, 700, 5]).length, Math.sqrt(32));
});

/** Distance on the floor from a point to a rectangle. */
const clearOf = (x: number, z: number, r: FloorRect): number => Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.z0 - z, 0, z - r.z1));

test('a character controller walks the routes through the room\'s colliders, past neither door nor wall', () => {
  const RADIUS = 0.3, dt = 1 / 60;
  const world = new World({ timestep: dt });
  addRoomColliders(world);
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  const shut = new Map<DoorName, Body>();
  const close = (name: DoorName): void => { mesh.setDoorClosed(name, true); shut.set(name, wallBody(world, DOORS[name])); };
  /** Walks from the start and returns the track, checking the clearance after every step. */
  const walk = (during: (step: number, follower: RouteFollower) => void = () => {}): { follower: RouteFollower; track: number[][] } => {
    const character = new CharacterController(world, { radius: RADIUS, halfHeight: 0.5, position: [START[0], 0.81, START[2]] });
    const follower = new RouteFollower(character, finder, { speed: 3 }), track: number[][] = [];
    follower.goTo(GOAL);
    for (let step = 0; !follower.done; step++) {
      assert.ok(step < 900, `still walking at ${JSON.stringify(track[track.length - 1])}`);
      during(step, follower);
      follower.step(dt);
      world.step(dt);
      const { x, y, z } = character.position;
      track.push([x, z]);
      for (const wall of [...OUTER_WALLS, BLOCK, ...Array.from(shut.keys(), (name) => DOORS[name])]) {
        assert.ok(clearOf(x, z, wall) >= RADIUS - 1e-3, `inside a wall at ${x}, ${z}`);
      }
      near(y, 0.81, 0.02);
      assert.ok(!follower.stuck);
    }
    character.body.remove();
    return { follower, track };
  };
  const arrives = (track: number[][], x: number, z: number): void => {
    const [ax, az] = track[track.length - 1];
    assert.ok(Math.hypot(ax - x, az - z) <= 0.03, `ended at ${ax}, ${az}, not ${x}, ${z}`);
  };
  let { track, follower } = walk();
  arrives(track, 11, 3);
  assert.ok(track.some(([x, z]) => x > 5 && x < 7 && z < 2));
  // 10.71 m at 3 m/s is 214 frames; a controller sliding along a wall would take longer.
  assert.ok(track.length >= 213 && track.length <= 225, `${track.length} frames`);
  assert.equal(follower.replans, 0);
  // The south door is not on the way: nothing is planned again. The north one is.
  ({ track, follower } = walk((step) => {
    if (step === 10) mesh.setDoorClosed('south', true);
    if (step === 20) mesh.setDoorClosed('south', false);
  }));
  assert.equal(follower.replans, 0);
  ({ track, follower } = walk((step) => { if (step === 30) close('north'); }));
  assert.equal(follower.replans, 1);
  arrives(track, 11, 3);
  assert.ok(track.some(([x, z]) => x > 5 && x < 7 && z > 5));
  ({ track } = walk());
  arrives(track, 11, 3);
  assert.ok(track.every(([x, z]) => x < 5 || x > 7 || z > 5));
  close('south');
  ({ track, follower } = walk());
  assert.equal(follower.reachable, false);
  arrives(track, 5.5, 1.6);
});

test('a follower whose goal opens up plans again, and one that is blocked reports it', () => {
  const dt = 1 / 60, world = new World({ timestep: dt });
  addRoomColliders(world);
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  mesh.setDoorClosed('north', true);
  mesh.setDoorClosed('south', true);
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [1, 0.81, 3] });
  const follower = new RouteFollower(character, finder, { speed: 3, stuckAfter: 0.5 });
  follower.goTo(GOAL);
  assert.equal(follower.reachable, false);
  mesh.setDoorClosed('south', false);
  follower.step(dt);
  assert.equal(follower.reachable, true);
  assert.equal(follower.replans, 1);
  // A crate the mesh knows nothing of fills the south passage.
  const crate = wallBody(world, { x0: 4.5, x1: 5, z0: 5, z1: 8 });
  let frames = 0;
  for (; frames < 600 && !follower.stuck; frames++) { follower.step(dt); world.step(dt); }
  assert.ok(follower.stuck && !follower.done, `${frames} frames`);
  // Blocked from about frame 70; reported half a second later.
  assert.ok(frames > 90 && frames < 200, `${frames} frames`);
  crate.remove();
  for (frames = 0; frames < 600 && !follower.done; frames++) { follower.step(dt); world.step(dt); }
  assert.ok(follower.done && !follower.stuck);
  near(character.position.x, 11, 0.03);
  follower.goTo(START);
  follower.stop();
  assert.ok(follower.done);
  assert.throws(() => new RouteFollower(character, finder, { speed: 0 }), /speed/);
  assert.throws(() => new RouteFollower(character, finder, { speed: 1, stuckAfter: -1 }), /stuckAfter/);
});

test('a character walks from the lower floor up the ramps to the deck over it', () => {
  const dt = 1 / 60, world = new World({ timestep: dt });
  // Slabs under the mesh, 0.2 m thick; a ramp is a slab turned about z so that its top face joins the floors.
  const slab = (x0: number, y0: number, x1: number, y1: number, z0: number, z1: number): void => {
    const length = Math.hypot(x1 - x0, y1 - y0), angle = Math.atan2(y1 - y0, x1 - x0);
    world.createBody({
      type: 'static', shape: boxShape(length, 0.2, z1 - z0), quaternion: [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)],
      position: [(x0 + x1) / 2 + 0.1 * Math.sin(angle), (y0 + y1) / 2 - 0.1 * Math.cos(angle), (z0 + z1) / 2],
    });
  };
  slab(-1, 0, 8, 0, -1, 4);
  slab(8, 0, 12, 1.5, -1, 4);
  slab(12, 1.5, 15, 1.5, -1, 9);
  slab(8, 3, 12, 1.5, 4, 9);
  slab(-1, 3, 8, 3, -1, 9);
  const finder = new RouteFinder(createNavMesh(twoFloors()));
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [2, 0.81, 2] });
  const follower = new RouteFollower(character, finder, { speed: 3 });
  follower.goTo([2, 3, 2]);
  for (let frames = 0; frames < 1200 && !follower.done; frames++) { follower.step(dt); world.step(dt); }
  assert.ok(follower.done && !follower.stuck);
  near(character.position.x, 2, 0.05);
  near(character.position.z, 2, 0.05);
  near(character.position.y, 3.81, 0.05);
});

test('repeated queries allocate nothing after the first', async () => {
  const outputs = await checkAllocationProbe(new URL('./alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"name":"route queries","sampledBytes":0,/);
});

test('a goal a rounding error off a grid line keeps its place, by a finder new or used before', () => {
  const { data } = gridMesh(11, 11, 0.15, 7, { triangles: false }), mesh = createNavMesh(data);
  const a = [3.999999999, 0, 7.000000001], b = [4.0000000000001, 0, 1.3629963782150298];
  const used = new RouteFinder(mesh);
  used.find([9.5, 0, 9.5], [0.5, 0, 10.5]);
  for (const finder of [new RouteFinder(mesh), used]) {
    const route = finder.find(a, b), end = route.count * 3 - 3;
    assert.ok(Math.hypot(route.waypoints[end] - b[0], route.waypoints[end + 2] - b[2]) < 0.002, `ends at ${Array.from(route.waypoints.slice(end, end + 3))}`);
    assert.ok(route.goalMoved < 0.002);
  }
});
