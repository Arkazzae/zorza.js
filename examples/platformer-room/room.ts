// The platformer room's game (plan-0.6.0.md, end-to-end examples), written against the public package only: the
// "." entry (src/index.ts), "./physics", "./input" and "./geometry", imported here by their source paths as the other
// examples import them. Nothing in this file reaches into src/ past an entry; test/examples/platformer-room.test.ts
// checks the import specifiers.
//
// Two rooms along −z joined by a narrow doorway in the wall between them. The hero is a CharacterController: the
// keys set its walk, gravity is integrated here, and `move` runs before the world steps. A crate, bound to its
// instance with createBodyBindings, hangs without gravity until the hero passes DROP_Z, then falls. The follow camera trails the hero and
// cameraObstruction pulls it in front of the wall it would otherwise sit behind. Each room's art streams in as a
// region of an editable scene (createWorldStreamer, createSceneStreamTarget); the colliders are the game's own and
// stay put, so a replay meets the same physics whatever the streamer has loaded.
//
// Frame order (one engine.frame): input.beginFrame → the hero's move → world.step → bindings.sync → the hero's
// instance from its controller → updateFollowCamera → streamer.update. The engine draws after the update returns.

import {
  createBodyBindings, createFollowCamera, createSceneStreamTarget, createWorldStreamer, distancePolicy, resetFollowCamera,
  updateFollowCamera, type BodyBindings, type Camera, type FollowCamera, type MeshDesc, type MaterialDesc, type Scene, type SceneContent,
  type StaticInstanceDesc, type StreamLevelContent, type WorldStreamer,
} from '../../src/index.ts';
import { boxShape, cameraObstruction, CharacterController, World } from '../../src/physics/index.ts';
import { InputScript, Key, type Input } from '../../src/input/index.ts';
import { box, createModel } from '../../src/asset/geometry.ts';

/** A room's extent along z: room r spans z from −ROOM·r to −ROOM·(r + 1); x from −HALF to HALF. */
export const ROOM = 12, HALF = 5;
/** The wall between room 0 and room 1 (z = −ROOM), its thickness, height, and the doorway's half width and height. */
export const WALL_Z = -ROOM, WALL_T = 0.4, WALL_H = 4, DOOR_HALF = 0.6, DOOR_H = 2.4;
/** The hero's capsule: radius and half the height of its straight part (CharacterOptions). */
export const HERO_R = 0.3, HERO_HALF = 0.5;
/** Where the hero starts (capsule centre), where the crate hangs, and the z past which the hero lets it fall. */
export const START: readonly [number, number, number] = [0, HERO_R + HERO_HALF + 0.02, -3];
export const CRATE_AT: readonly [number, number, number] = [1.6, 3.2, -9];
export const DROP_Z = -6;
/** Walk speed (m/s), gravity (m/s²). */
const SPEED = 3.2, GRAVITY = 9.81;
/** The follow camera: behind and above the hero, its arm pulled in front of walls. */
const ANCHOR: [number, number, number] = [0, 0.6, 0], OFFSET: [number, number, number] = [0, 1.6, 4.5];

const box3 = (w: number, h: number, d: number, name: string, material: number): MeshDesc =>
  createModel().add(box(w, h, d), { material }).build(name);

/** The solids of the two rooms as boxes: [width, height, depth, x, y, z] (centres). Shared by physics and art. */
export function roomSolids(): readonly (readonly [number, number, number, number, number, number])[] {
  const sideW = HALF - DOOR_HALF;
  return [
    // Floors.
    [2 * HALF, 0.4, ROOM, 0, -0.2, -ROOM / 2], [2 * HALF, 0.4, ROOM, 0, -0.2, -1.5 * ROOM],
    // Outer walls of both rooms, left and right, and the far wall of room 1.
    [0.4, WALL_H, 2 * ROOM, -HALF - 0.2, WALL_H / 2, -ROOM], [0.4, WALL_H, 2 * ROOM, HALF + 0.2, WALL_H / 2, -ROOM],
    [2 * HALF, WALL_H, 0.4, 0, WALL_H / 2, -2 * ROOM - 0.2],
    // The wall between the rooms: left and right of the doorway, and the lintel over it.
    [sideW, WALL_H, WALL_T, -DOOR_HALF - sideW / 2, WALL_H / 2, WALL_Z], [sideW, WALL_H, WALL_T, DOOR_HALF + sideW / 2, WALL_H / 2, WALL_Z],
    [2 * DOOR_HALF, WALL_H - DOOR_H, WALL_T, 0, (WALL_H + DOOR_H) / 2, WALL_Z],
  ];
}

/** Which room a solid's art streams with (by its z). */
const roomOf = (z: number): number => (z > WALL_Z + WALL_T ? 0 : 1);

/** The meshes the scene holds from the start: the hero and the crate, spawned (never merged, so never refused). */
export function baseContent(): SceneContent {
  const materials: MaterialDesc[] = [
    { name: 'hero', baseColorFactor: [0.2, 0.45, 0.85, 1], roughnessFactor: 0.5 },
    { name: 'crate', baseColorFactor: [0.75, 0.5, 0.25, 1], roughnessFactor: 0.7 },
  ];
  const hero = createModel().add(box(2 * HERO_R, 2 * (HERO_R + HERO_HALF), 2 * HERO_R), { material: 0 }).build('hero');
  return {
    materials, meshes: [hero, box3(0.6, 0.6, 0.6, 'crate', 1)], statics: [],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 0.96, 0.9], intensity: 3, castShadows: true }],
  };
}

/** Room `r`'s art as a streamed level: its floor, walls and ledge (one mesh each, placed as statics). */
export function roomLevel(r: number): StreamLevelContent {
  const materials: MaterialDesc[] = [
    { name: `floor.${r}`, baseColorFactor: r === 0 ? [0.55, 0.55, 0.5, 1] : [0.45, 0.5, 0.58, 1], roughnessFactor: 0.9 },
    { name: `wall.${r}`, baseColorFactor: [0.8, 0.78, 0.72, 1], roughnessFactor: 0.8 },
  ];
  const meshes: MeshDesc[] = [], statics: StaticInstanceDesc[] = [];
  for (const [w, h, d, x, y, z] of roomSolids()) {
    if (roomOf(z) !== r || (z === WALL_Z && r !== 0)) continue;
    meshes.push(box3(w, h, d, `solid.${r}.${meshes.length}`, h < 0.5 ? 0 : 1));
    statics.push({ mesh: meshes.length - 1, position: [x, y, z] });
  }
  return { textures: [], materials, meshes, statics };
}

/** The game's state: world, hero, crate, camera rig and streamer, and what the checks read. */
export interface Room {
  readonly world: World;
  readonly hero: CharacterController;
  readonly heroInstance: number;
  readonly crateBody: number;
  readonly crateInstance: number;
  readonly bindings: BodyBindings;
  readonly rig: FollowCamera;
  readonly streamer: WorldStreamer;
  /** The camera's arm this frame (anchor to camera), and the length it would have without walls. */
  arm: number;
  readonly fullArm: number;
  /** The hero's vertical speed, and whether the crate has been let fall. */
  vy: number;
  dropped: boolean;
  /** The update to pass to engine.frame / engine.start. */
  readonly update: (dt: number) => void;
}

/** Builds the game on an editable scene and its camera; `input` drives the hero (live or replaying). */
export function createRoom(scene: Scene, camera: Camera, input: Input, outputHeight: () => number): Room {
  const world = new World();
  for (const [w, h, d, x, y, z] of roomSolids()) world.createBody({ type: 'static', shape: boxShape(w, h, d), position: [x, y, z] });
  const hero = new CharacterController(world, { radius: HERO_R, halfHeight: HERO_HALF, position: START });
  const heroInstance = scene.spawn('hero', { position: START });
  const crateBody = world.createBody({ shape: boxShape(0.6, 0.6, 0.6), position: CRATE_AT, allowSleep: false });
  world.setGravityScale(crateBody, 0);
  const crateInstance = scene.spawn('crate', { position: CRATE_AT });
  const bindings = createBodyBindings();
  bindings.bind(crateInstance, crateBody);
  const rig = createFollowCamera({ anchor: ANCHOR, offset: OFFSET, margin: 0.2 });
  const obstruction = cameraObstruction(world, { radius: 0.2, filter: { excludeBody: hero.body } });
  const fullArm = Math.hypot(OFFSET[0], OFFSET[1], OFFSET[2]);
  // Each room is a region of its own, streamed in when the camera nears it (the streamer runs after the camera).
  const target = createSceneStreamTarget(scene);
  const streamer = createWorldStreamer<StreamLevelContent>({
    regions: [0, 1].map((r) => ({ name: `room.${r}`, min: [-HALF - 1, -1, -ROOM * (r + 1) - 1], max: [HALF + 1, WALL_H + 1, -ROOM * r + 1] })),
    policy: distancePolicy([14]),
    target,
    source: { load: async (region) => roomLevel(region), uploadBytes: (content) => target.uploadBytes(content) },
  });
  const pose = new Float64Array(7);
  let vy = 0;
  const room: Room = {
    world, hero, heroInstance, crateBody, crateInstance, bindings, rig, streamer, arm: fullArm, fullArm, vy, dropped: false,
    update(dt: number): void {
      input.beginFrame();
      const k = input.keyboard;
      const x = (k.held(Key.KeyD) ? 1 : 0) - (k.held(Key.KeyA) ? 1 : 0), z = (k.held(Key.KeyS) ? 1 : 0) - (k.held(Key.KeyW) ? 1 : 0);
      // Gravity is the caller's (CharacterController.move takes a displacement): kept at a small push while grounded.
      vy = hero.grounded ? -0.5 : vy - GRAVITY * dt;
      hero.move(SPEED * x * dt, vy * dt, SPEED * z * dt, dt);
      // The crate falls once the hero passes DROP_Z (read before the step, so the same frame of a replay drops it).
      if (!room.dropped && hero.position[2] < DROP_Z) { world.setGravityScale(crateBody, 1); room.dropped = true; }
      world.step(dt);
      bindings.sync(scene, world);
      // The hero's instance follows the controller's position (its body is kinematic and lags by up to a step).
      const p = hero.position;
      scene.setPosition(heroInstance, p[0], p[1], p[2]);
      pose[0] = p[0]; pose[1] = p[1] - (HERO_R + HERO_HALF); pose[2] = p[2]; pose[3] = 0; pose[4] = 0; pose[5] = 0; pose[6] = 1;
      updateFollowCamera(rig, camera, pose, dt, obstruction);
      room.arm = rig.distance;
      room.vy = vy;
      streamer.update(camera, outputHeight(), dt);
    },
  };
  return room;
}

/** Puts the hero back at the start and the crate on its ledge, and cuts the camera (a teleport). */
export function resetRoom(room: Room, scene: Scene): void {
  room.hero.setPosition(START[0], START[1], START[2]);
  room.world.setTransform(room.crateBody, CRATE_AT, [0, 0, 0, 1]);
  room.world.setLinearVelocity(room.crateBody, 0, 0, 0);
  room.world.setGravityScale(room.crateBody, 0);
  room.dropped = false;
  scene.setPosition(room.heroInstance, START[0], START[1], START[2]);
  resetFollowCamera(room.rig);
}

/** The reference walk's keys: [down at s, up at s, DOM code]. Forward through the doorway, then a step aside behind the wall. */
export const WALK: readonly (readonly [number, number, string])[] = [[0.5, 3.9, 'KeyW'], [3.9, 4.6, 'KeyD']];

/** The reference walk as a recording for Input.replay, `total` seconds at `fps`. */
export function scriptedWalk(total: number, fps: number): Uint8Array {
  const s = new InputScript();
  for (let f = 0; f <= Math.round(total * fps); f++) {
    s.frame((f * 1000) / fps);
    for (const [down, up, code] of WALK) {
      if (f === Math.round(down * fps)) s.keyDown(code);
      if (f === Math.round(up * fps)) s.keyUp(code);
    }
  }
  return s.finish();
}

/** Whether the segment a→b passes through the box [w, h, d, cx, cy, cz] (slab test). */
function segmentHitsBox(a: ArrayLike<number>, b: ArrayLike<number>, box: readonly number[]): boolean {
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    const lo = box[3 + k] - box[k] / 2, hi = box[3 + k] + box[k] / 2, d = b[k] - a[k];
    if (Math.abs(d) < 1e-12) { if (a[k] <= lo || a[k] >= hi) return false; continue; }
    let u = (lo - a[k]) / d, v = (hi - a[k]) / d;
    if (u > v) [u, v] = [v, u];
    t0 = Math.max(t0, u); t1 = Math.min(t1, v);
    if (t0 >= t1) return false;
  }
  return true;
}

/** The wall a camera at `eye` sees `at` through (its centre z), or null when no wall stands between: floors aside. */
export function wallBetween(eye: ArrayLike<number>, at: ArrayLike<number>): number | null {
  for (const b of roomSolids()) if (b[1] > 1 && segmentHitsBox(eye, at, b)) return b[5];
  return null;
}
