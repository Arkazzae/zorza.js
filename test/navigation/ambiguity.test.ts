// Points that floor on both sides of a closed door shares, or that rounding puts beside a shared edge: a character must
// not be sent through the door from there, nor be told that open floor is cut off. Expected lengths and reachability
// come from the separate visibility search of meshes.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavMesh, RouteFinder, RouteFollower, type NavMeshData, type Route } from '../../src/navigation/index.ts';
import type { NavMeshArrays } from '../../src/navigation/nav-mesh.ts';
import { addRoomColliders, DOORS, GOAL, roomMesh, START, wallBody } from '../../examples/route-finding-check/two-routes.ts';
import { boxShape, CharacterController, World } from '../../src/physics/index.ts';
import { gridMesh, random, visibilitySearch } from './meshes.ts';

const end = (r: Route): number[] => [r.waypoints[r.count * 3 - 3], r.waypoints[r.count * 3 - 2], r.waypoints[r.count * 3 - 1]];
const apart = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[2] - b[2]);
const near = (actual: number, expected: number, within = 1e-6): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);

/** Every third shared edge of a mesh. */
function someEdges(data: NavMeshData): number[][] {
  const seen = new Set<string>(), shared: number[][] = [];
  for (const poly of data.polygons as number[][]) {
    poly.forEach((a, i) => {
      const b = poly[(i + 1) % poly.length], key = a < b ? `${a},${b}` : `${b},${a}`;
      if (seen.has(key)) shared.push([a, b]); else seen.add(key);
    });
  }
  return shared.filter((_, i) => i % 3 === 0);
}

/** Each portal shares a polygon with the one before: the list is a chain in the order it is walked. */
function chained(finder: RouteFinder, route: Route): boolean {
  const mesh = finder.mesh as NavMeshArrays, sides: number[][] = [];
  for (let c = 0; c < mesh.vertex.length; c++) if (mesh.portal[c] >= 0) (sides[mesh.portal[c]] ??= []).push(mesh.polygon[c]);
  for (let i = 1; i < route.portalCount; i++) if (!sides[route.portals[i - 1]].some((p) => sides[route.portals[i]].includes(p))) return false;
  return true;
}

test('a query from the end of an unreachable route stays on its side of the door, in either polygon order', () => {
  let queries = 0, cut = 0;
  for (let seed = 1; seed <= 16; seed++) {
    const triangles = seed % 2 === 0;
    const { data, blocked } = gridMesh(5, 5, 0.15, seed, { triangles, jitter: triangles ? 0.6 : 0.35 });
    const gate = someEdges(data), ref = visibilitySearch(data, gate);
    for (const polygons of [data.polygons, Array.from(data.polygons).reverse()]) {
      const mesh = createNavMesh({ ...data, polygons, doors: { gate } }), finder = new RouteFinder(mesh);
      mesh.setDoorClosed('gate', true);
      const next = random(seed * 31);
      // Some goals are vertices, which closed doors and walls run through. A start is never one: the reference takes a
      // point to be on every polygon it touches.
      const point = (vertex = false): number[] => {
        for (;;) {
          if (vertex && next() < 0.2) { const v = Math.floor(next() * 36) * 3; return [data.vertices[v], 0, data.vertices[v + 2]]; }
          const x = 0.4 + next() * 4.2, z = 0.4 + next() * 4.2;
          if (blocked[Math.floor(z) * 5 + Math.floor(x)] === 0) return [x, 0, z];
        }
      };
      for (let q = 0; q < 20; q++) {
        const a = point(), b = point(true), route = finder.find(a, b);
        if (route.startMoved > 0 || (route.status === 'found' && route.goalMoved > 0.002)) continue;
        const found = route.status === 'found', to = end(route), where = `seed ${seed} query ${q}`;
        queries++;
        assert.equal(found, ref(a, b) !== Infinity, where);
        near(route.length, ref(a, to));
        assert.ok(chained(finder, route), where);
        if (found) { assert.ok(apart(to, b) <= 0.0011, where); continue; }
        cut++;
        // Asked again from where it ends: the goal is still cut off, the way back is still there.
        const again = finder.find(to, b);
        assert.equal(again.status, 'unreachable', where);
        assert.ok(apart(end(again), to) <= 0.003, `${where}: moved ${apart(end(again), to)}`);
        const back = finder.find(to, a);
        assert.equal(back.status, 'found', where);
        near(back.length, ref(to, a));
      }
    }
  }
  assert.ok(queries > 300 && cut > 80, `${queries} queries, ${cut} cut off`);
});

test('a single door edge is not crossed by asking again from the route\'s end', () => {
  const vertices = [0, 0, 0, 4, 0, 0, 8, 0, 0, 8, 0, 4, 4, 0, 4, 0, 0, 4];
  const west = [0, 1, 4, 5], east = [1, 2, 3, 4];
  for (const polygons of [[west, east], [east, west]]) {
    const mesh = createNavMesh({ vertices, polygons, doors: { d: [[1, 4]] } }), finder = new RouteFinder(mesh);
    mesh.setDoorClosed('d', true);
    const to = end(finder.find([1, 0, 2], [7, 0, 2]));
    near(to[0], 3.999);
    for (let i = 0; i < 2; i++) assert.equal(finder.find(to, [7, 0, 2]).status, 'unreachable');
    // A goal on the door's line is reached from the side the start is on.
    for (const [start, x] of [[[1, 0, 2], 3.999], [[7, 0, 2], 4.001]] as const) {
      const route = finder.find(start, [4, 0, 2]);
      assert.equal(route.status, 'found');
      near(end(route)[0], x);
      near(route.goalMoved, 0.001);
    }
  }
});

test('a start a rounding error short of a shared edge sees past it', () => {
  const finder = new RouteFinder(createNavMesh(gridMesh(8, 8, 0, 1).data));
  for (const short of [4e-16, 1e-12, 1e-11, 1e-10, 1e-8, 1e-6]) {
    for (const [start, goal] of [[[3 - short, 0, 2.5], [6.5, 0, 2.5]], [[2.5, 0, 3 - short], [2.5, 0, 6.5]], [[3 - short, 0, 3 - short], [6.5, 0, 5]]]) {
      const route = finder.find(start, goal);
      assert.equal(route.status, 'found', `${short} from ${start}`);
      near(route.length, apart(start, goal));
    }
  }
});

test('a point beside a closed door\'s corner does not see through the door', () => {
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  mesh.setDoorClosed('north', true);
  // (6.5, 1.6) is the door's corner; a hair east of it and above, the way to the west cell goes round by the south.
  for (const off of [2e-8, 1e-7, 5e-7]) {
    const route = finder.find([6.5 + off, 0, 1.6 - off], START);
    assert.equal(route.status, 'found');
    assert.ok(route.length > 10, `${off}: ${route.length}`);
  }
});

test('a character walking random legs over open floor arrives on every one', () => {
  const dt = 1 / 60, world = new World({ timestep: dt });
  world.createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [4, -0.5, 4] });
  const finder = new RouteFinder(createNavMesh(gridMesh(8, 8, 0, 1).data));
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [4, 0.81, 4] });
  const follower = new RouteFollower(character, finder, { speed: 6 });
  const next = random(11);
  for (let leg = 0; leg < 300; leg++) {
    const goal = [1 + Math.floor(next() * 7), 0, 1 + Math.floor(next() * 7) + (next() < 0.5 ? 0.5 : 0)];
    assert.equal(follower.goTo(goal).status, 'found', `leg ${leg} from ${character.position.x}, ${character.position.z}`);
    for (let frame = 0; frame < 300 && !follower.done; frame++) { follower.step(dt); world.step(dt); }
    assert.ok(apart(goal, [character.position.x, 0, character.position.z]) <= 0.03, `leg ${leg}`);
  }
});

/** The room with a follower that has walked from `from` to `to` with every door open. */
function walked(from: readonly number[], to: readonly number[]) {
  const dt = 1 / 60, world = new World({ timestep: dt });
  addRoomColliders(world);
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [from[0], 0.81, from[2]] });
  // 3.3 m/s: the last stride to (6.5, 1.6) from the east is short enough to land on it exactly.
  const follower = new RouteFollower(character, finder, { speed: 3.3 });
  const walk = (): void => {
    for (let frame = 0; frame < 900 && !follower.done && !follower.stuck; frame++) { follower.step(dt); world.step(dt); }
  };
  follower.goTo(to);
  walk();
  assert.ok(follower.done);
  return { dt, world, mesh, finder, character, follower, walk };
}

test('a character standing on a door\'s corner when it closes is taken to be on the side it came from', () => {
  // (6.5, 1.6) belongs to the door's strip and to the floor east of it, and the strip is listed first.
  const { mesh, follower, character, walk } = walked(GOAL, [6.5, 0, 1.6]);
  near(character.position.x, 6.5, 1e-9);
  mesh.setDoorClosed('north', true);
  assert.equal(follower.goTo(GOAL).status, 'found');
  walk();
  near(character.position.x, GOAL[0], 0.03);
});

test('a character that walked up to closed doors asks again and leaves when one opens', () => {
  const { world, mesh, follower, character, walk } = walked(GOAL, GOAL);
  mesh.setDoorClosed('north', true);
  mesh.setDoorClosed('south', true);
  wallBody(world, DOORS.north);
  const south = wallBody(world, DOORS.south);
  for (let i = 0; i < 4; i++) {
    follower.goTo(START);
    walk();
    assert.ok(!follower.stuck);
    near(character.position.x, 6.5, 0.03);
  }
  mesh.setDoorClosed('south', false);
  south.remove();
  assert.equal(follower.goTo(START).status, 'found');
  walk();
  near(character.position.x, START[0], 0.03);
});

test('a follower that has arrived does not walk back when a door behind it closes', () => {
  const { dt, mesh, follower, character } = walked(START, GOAL);
  mesh.setDoorClosed('north', true);
  follower.step(dt);
  assert.ok(follower.done);
  assert.equal(follower.replans, 0);
  near(character.position.x, GOAL[0], 0.03);
});

test('a refused goal or speed leaves the follower as it was', () => {
  const { dt, mesh, follower, character, walk } = walked(START, START);
  follower.goTo(GOAL);
  assert.throws(() => follower.goTo([Number.NaN, 0, 0]), /goal must be three numbers/);
  assert.throws(() => follower.goTo([0, 0]), /goal must be three numbers/);
  for (const speed of [Number.NaN, 0, -1, Infinity]) assert.throws(() => { follower.speed = speed; }, /speed must be positive/);
  assert.equal(follower.speed, 3.3);
  mesh.setDoorClosed('north', true);
  follower.step(dt);
  assert.equal(follower.replans, 1);
  walk();
  near(character.position.x, GOAL[0], 0.03);
});

test('the portals of a route are listed in the order it crosses them, whichever way it turns', () => {
  // An L of two arms and the corner between: portal 0 is between the first two polygons, 1 between the last two.
  const corridor = createNavMesh({
    vertices: [0, 0, 0, 8, 0, 0, 8, 0, 2, 0, 0, 2, 10, 0, 0, 10, 0, 8, 8, 0, 8], polygons: [[0, 1, 2, 3], [1, 4, 2], [2, 4, 5, 6]],
  });
  const finder = new RouteFinder(corridor), order = (r: Route): number[] => Array.from(r.portals.slice(0, r.portalCount));
  assert.deepEqual(order(finder.find([1, 0, 1.9], [8.1, 0, 7])), [0, 1]);
  assert.deepEqual(order(finder.find([8.1, 0, 7], [1, 0, 1.9])), [1, 0]);
  for (const triangles of [false, true]) {
    const { data, blocked } = gridMesh(11, 11, 0.2, 7, { triangles, jitter: triangles ? 0.3 : 0 });
    const many = new RouteFinder(createNavMesh(data)), next = random(4);
    const point = (): number[] => {
      for (;;) {
        const x = next() * 11, z = next() * 11;
        if (blocked[Math.floor(z) * 11 + Math.floor(x)] === 0) return [x, 0, z];
      }
    };
    for (let q = 0; q < 200; q++) assert.ok(chained(many, many.find(point(), point())), `query ${q}`);
  }
});

test('coordinates rounded to six decimals load, and the routes stay the shortest', () => {
  const six = (v: number): number => Math.round(v * 1e6) / 1e6;
  const next = random(3);
  for (let i = 0; i < 300; i++) {
    const x = next() * 10, z = next() * 10, t = next(), bz = z + next();
    createNavMesh({
      vertices: [x, 0, z, x + 5 * t, 0, z + (bz - z) * t, x + 5, 0, bz, x + 5, 0, bz + 4, x, 0, z + 4].map(six),
      polygons: [[0, 1, 2, 3, 4]],
    });
  }
  // A vertex 0.1 mm inside a side is a real notch.
  assert.throws(() => createNavMesh({ vertices: [0, 0, 0, 1, 0, 1e-4, 2, 0, 0, 2, 0, 2, 0, 0, 2], polygons: [[0, 1, 2, 3, 4]] }), /not convex/);
  let compared = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { data, blocked } = gridMesh(5, 5, 0.2, seed, { triangles: seed % 2 === 0, jitter: 0.35 });
    // A vertex part way along every edge: the floor is the same, the polygons are no longer exactly convex.
    const vertices = Array.from(data.vertices), middles = new Map<string, number>(), at = random(seed * 13);
    const polygons = (data.polygons as number[][]).map((poly) => poly.flatMap((a, i) => {
      const b = poly[(i + 1) % poly.length], lo = Math.min(a, b), hi = Math.max(a, b), key = `${lo},${hi}`;
      if (!middles.has(key)) {
        const t = 0.05 + at() * 0.9;
        middles.set(key, vertices.length / 3);
        for (let k = 0; k < 3; k++) vertices.push(vertices[lo * 3 + k] + (vertices[hi * 3 + k] - vertices[lo * 3 + k]) * t);
      }
      return [a, middles.get(key)!];
    }));
    const finder = new RouteFinder(createNavMesh({ vertices: vertices.map(six), polygons })), ref = visibilitySearch(data);
    const point = (): number[] => {
      for (;;) {
        const x = at() * 5, z = at() * 5;
        if (blocked[Math.floor(z) * 5 + Math.floor(x)] === 0) return [x, 0, z];
      }
    };
    for (let q = 0; q < 25; q++) {
      const a = point(), b = point(), route = finder.find(a, b);
      if (route.startMoved > 0 || route.goalMoved > 0) continue;
      const expected = ref(a, b);
      assert.equal(route.status === 'found', expected !== Infinity, `seed ${seed} query ${q}`);
      if (expected === Infinity) continue;
      near(route.length, expected, 1e-4);
      compared++;
    }
  }
  assert.ok(compared > 150, `${compared} compared`);
});

test('an edge in two doors is refused with both names', () => {
  const data = roomMesh(), edge = (data.doors!.north as number[][])[0];
  assert.throws(() => createNavMesh({ ...data, doors: { a: [edge], b: [edge] } }), /doors "a" and "b" both name the edge/);
  createNavMesh({ ...data, doors: { a: [edge, [edge[1], edge[0]]] } });
});
