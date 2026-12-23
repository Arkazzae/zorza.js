// The route-finding check: one character walks a prepared navigation mesh (two-routes.ts) through real colliders, with
// zorzajs/navigation. The page first runs the cases without drawing and checks them, then shows the walk; the boxes
// close the doors, which recomputes the route from where the character stands.

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { CharacterController, World, type Body } from '../../src/physics/index.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { createNavMesh, RouteFinder, RouteFollower, type Route } from '../../src/navigation/index.ts';
import { addRoomColliders, BLOCK, DOORS, GOAL, OUTER_WALLS, roomMesh, START, wallBody, type DoorName, type FloorRect } from './two-routes.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const DT = 1 / 60, SPEED = 3, BODY_Y = 0.81;
const NAMES: readonly DoorName[] = ['north', 'south'];

/** The world, the mesh, the finder and the walker; the page draws one and checks another. */
function walker(): {
  route: Route;
  character: CharacterController;
  follower: RouteFollower;
  setDoor(name: DoorName, closed: boolean): void;
  plan(): Route;
  step(): void;
} {
  const world = new World({ timestep: DT });
  addRoomColliders(world);
  const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh);
  const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [START[0], BODY_Y, START[2]] });
  const follower = new RouteFollower(character, finder, { speed: SPEED });
  const doors = new Map<DoorName, Body>();
  return {
    route: finder.route,
    character,
    follower,
    setDoor(name, closed) {
      mesh.setDoorClosed(name, closed);
      if (closed && !doors.has(name)) doors.set(name, wallBody(world, DOORS[name]));
      else if (!closed) { doors.get(name)?.remove(); doors.delete(name); }
    },
    plan() {
      return follower.goTo(GOAL);
    },
    step() {
      follower.step(DT);
      world.step(DT);
    },
  };
}

function checkRoutes(): void {
  const cases: [string, readonly DoorName[], 'found' | 'unreachable', number[]][] = [
    ['both doors open: the north route', [], 'found', [11, 3]],
    ['north closed: the south route', ['north'], 'found', [11, 3]],
    ['both closed: unreachable, the nearest point', ['north', 'south'], 'unreachable', [5.5, 1.6]],
  ];
  for (const [name, closed, status, end] of cases) {
    const w = walker();
    for (const door of closed) w.setDoor(door, true);
    const route = w.plan();
    let frames = 0, northmost = Infinity, southmost = -Infinity;
    while (!w.follower.done && frames < 600) {
      w.step();
      frames++;
      const { x, z } = w.character.position;
      if (x > 5 && x < 7) { northmost = Math.min(northmost, z); southmost = Math.max(southmost, z); }
    }
    const miss = Math.hypot(w.character.position.x - end[0], w.character.position.z - end[1]);
    const side = status === 'unreachable' || (closed.length === 0 ? southmost < 2 : northmost > 5);
    check(name, route.status === status && w.follower.done && miss < 0.03 && side, { status: route.status, frames, miss, length: route.length });
  }
  // The north door closes while the character is on the way to it: the follower takes the other route by itself.
  const w = walker();
  w.plan();
  let frames = 0, southmost = -Infinity;
  while (!w.follower.done && frames < 900) {
    if (frames === 30) w.setDoor('north', true);
    w.step();
    frames++;
    const { x, z } = w.character.position;
    if (x > 5 && x < 7) southmost = Math.max(southmost, z);
  }
  const miss = Math.hypot(w.character.position.x - GOAL[0], w.character.position.z - GOAL[2]);
  check('a door closed on the way: replanned through the south', w.follower.replans === 1 && !w.follower.stuck && miss < 0.03 && southmost > 5,
    { frames, miss, replans: w.follower.replans });
}

async function main(): Promise<void> {
  checkRoutes();
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas, { backend, fixedDt: DT, onError: fail });
  harness.stats = { backend: engine.backend, checksDone: false };

  const rects: readonly (readonly [FloorRect, number, number])[] = [
    ...OUTER_WALLS.map((r) => [r, 0.6, 1] as const), [BLOCK, 0.8, 1], [DOORS.north, 0.7, 2], [DOORS.south, 0.7, 2],
  ];
  const slab = (name: string, width: number, height: number, depth: number, material: number): ReturnType<typeof buildMesh> => {
    const g = box(width, height, depth);
    return buildMesh({ name, positions: g.positions, normals: g.normals, indices: g.indices, material });
  };
  const meshes = [
    slab('floor', 12, 0.1, 8, 0),
    ...rects.map(([r, height, material], i) => slab(`box ${i}`, r.x1 - r.x0, height, r.z1 - r.z0, material)),
    slab('walker', 0.6, 1.6, 0.6, 3), slab('dot', 0.18, 0.05, 0.18, 4),
  ];
  const fixed = OUTER_WALLS.length + 1;
  const walkerMesh = meshes.length - 2, dotMesh = meshes.length - 1;
  const scene = await engine.createScene({
    meshes,
    materials: [
      { name: 'floor', color: [0.22, 0.24, 0.27], roughness: 0.9 }, { name: 'wall', color: [0.5, 0.52, 0.55], roughness: 0.8 },
      { name: 'door', color: [0.8, 0.25, 0.15], roughness: 0.6 }, { name: 'walker', color: [0.2, 0.55, 0.9], roughness: 0.5 },
      { name: 'dot', color: [0, 0, 0], emissive: [1, 0.75, 0.2] },
    ],
    statics: [
      { mesh: 0, position: [6, -0.05, 4] },
      ...rects.slice(0, fixed).map(([r, height], i) => ({ mesh: i + 1, position: [(r.x0 + r.x1) / 2, height / 2, (r.z0 + r.z1) / 2] })),
    ],
    lights: [{ kind: 'directional', direction: [-0.3, -1, -0.5], color: [1, 0.97, 0.92], intensity: 3 }],
  } as unknown as SceneContent);
  const camera = engine.createCamera({ projection: 'orthographic', height: 9.6, near: 0.1, far: 60 });
  lookAt(camera, 6, 18, 10, 6, 0, 4);

  const w = walker();
  const npc = scene.add(walkerMesh);
  const doorShapes = new Map(NAMES.map((name, i) => [name, scene.add(fixed + 1 + i)]));
  const dots = Array.from({ length: 160 }, () => scene.add(dotMesh));
  const status = document.getElementById('status')!;
  const checkbox = (name: DoorName): HTMLInputElement => document.getElementById(name) as HTMLInputElement;

  /** Dots every 0.3 m along the route; the rest wait under the floor. */
  const showRoute = (route: Route): void => {
    let used = 0;
    const p = route.waypoints;
    for (let i = 1; i < route.count; i++) {
      const dx = p[i * 3] - p[i * 3 - 3], dz = p[i * 3 + 2] - p[i * 3 - 1], n = Math.ceil(Math.hypot(dx, dz) / 0.3);
      for (let s = 1; s <= n && used < dots.length; s++) dots[used++].position.set(p[i * 3 - 3] + dx * s / n, 0.04, p[i * 3 - 1] + dz * s / n);
    }
    for (let i = used; i < dots.length; i++) dots[i].position.set(0, -100, 0);
    status.textContent = route.status === 'found'
      ? `route of ${route.length.toFixed(2)} m` : `goal unreachable, walking to the nearest point (${route.goalMoved.toFixed(2)} m short)`;
  };
  const doors = (): void => {
    for (const name of NAMES) {
      const closed = checkbox(name).checked, r = DOORS[name];
      w.setDoor(name, closed);
      doorShapes.get(name)!.position.set((r.x0 + r.x1) / 2, closed ? 0.35 : -100, (r.z0 + r.z1) / 2);
    }
    showRoute(w.plan());
  };
  const restart = (): void => {
    w.character.position.set(START[0], BODY_Y, START[2]);
    showRoute(w.plan());
  };
  for (const name of NAMES) checkbox(name).addEventListener('change', doors);
  document.getElementById('again')!.addEventListener('click', restart);
  doors();

  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  new ResizeObserver(resize).observe(canvas);
  resize();
  let rest = 0;
  const update = (): void => {
    w.step();
    const { x, y, z } = w.character.position;
    npc.position.set(x, y, z);
    // After a pause at the end the walk starts over, so the page keeps showing it.
    if (w.follower.done && ++rest > 90) { rest = 0; restart(); }
  };
  engine.frame(scene, camera, 0, update);
  finishChecks();
  const tick = (now: number): void => {
    engine.frame(scene, camera, now, update);
    harness.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
