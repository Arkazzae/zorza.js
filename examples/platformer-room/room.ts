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
  buildMesh, createBodyBindings, createFollowCamera, createSceneStreamTarget, createWorldStreamer, distancePolicy, nodeWorldPose, resetFollowCamera,
  updateFollowCamera, type BodyBindings, type Camera, type FollowCamera, type HookDesc, type MeshDesc, type MaterialDesc, type Scene,
  type SceneContent, type SceneOptions, type StaticInstanceDesc, type StreamLevelContent, type TextureDesc, type WorldStreamer,
} from '../../src/index.ts';
import type { PackContent } from '../../src/asset/pack-reader.ts';
import { createAnimWorld, type AnimInstance, type AnimWorld, type Skeleton } from '../../src/anim/index.ts';
import { quat } from '../../src/core/index.ts';
import { boxShape, cameraObstruction, CharacterController, World } from '../../src/physics/index.ts';
import { InputScript, Key, type Input } from '../../src/input/index.ts';
import { box, createModel, extrude, plane } from '../../src/asset/geometry.ts';

/** A room's extent along z: room r spans z from −ROOM·r to −ROOM·(r + 1); x from −HALF to HALF. */
export const ROOM = 12, HALF = 5;
/** The wall between room 0 and room 1 (z = −ROOM), its thickness, height, and the doorway's half width and height. */
export const WALL_Z = -ROOM, WALL_T = 0.4, WALL_H = 4, DOOR_HALF = 0.6, DOOR_H = 2.4;
/** The hero's capsule: radius and half the height of its straight part (CharacterOptions). */
export const HERO_R = 0.3, HERO_HALF = 0.5;
/** The hero's top above its capsule centre (its box is the capsule's height). */
export const HERO_TOP = HERO_R + HERO_HALF;
/** Where the hero starts (capsule centre), where the crate hangs, and the z past which the hero lets it fall. */
export const START: readonly [number, number, number] = [0, HERO_R + HERO_HALF + 0.02, -3];
export const CRATE_AT: readonly [number, number, number] = [1.6, 3.2, -9];
export const DROP_Z = -6;
/**
 * The platform the crate lands on: a 2 × 2 m slab 0.3 m thick extruded from a square outline with a square cutout,
 * its corner at PLATFORM_AT (x to x + 2, z to z − 2). Its texture is editable: the crate paints a landing mark on it.
 */
export const PLATFORM_AT: readonly [number, number, number] = [0.5, 0, -7.9];
export const PLATFORM_SIZE = 2, PLATFORM_TOP = 0.3, PLATFORM_TEXELS = 64;
/** The cutout, in the outline's 0–1 units (x, and y running toward −z). */
export const CUTOUT: readonly (readonly [number, number])[] = [[0.08, 0.08], [0.3, 0.08], [0.3, 0.3], [0.08, 0.3]];
/** The landing mark's side in texels: a dark ring around the crate, wider than the crate (radius 0.47–0.59 m). */
export const MARK = 40;
/** The cloth: a curtain on the wall beside the doorway, facing room 0, its top row held, the rest swaying. */
export const CLOTH_AT: readonly [number, number, number] = [-2.6, 2.0, WALL_Z + WALL_T / 2 + 0.06];
export const CLOTH_W = 1.6, CLOTH_H = 2.4;
/**
 * The cloth's vertex hook: each vertex moves along its normal by a sine of time and its column, scaled by its bend
 * weight (a vertex attribute: 0 on the held top row, 1 at the hem) and the material's `k`.
 */
export const CLOTH_HOOK: HookDesc = {
  name: 'cloth', maxDisplacement: 0.25, castShadows: true, params: { k: 'f32' }, attributes: { bend: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { let s = sin(v.time * 2.0 + v.uv.x * 6.0) * v.attributes.bend * v.params.k; return VertexHookOut(v.position + v.normal * s, v.normal, v.tangent); }',
};
/** The scene's options: editable (the rooms stream in as edits, the mark is a texture write), with the cloth's hook. */
export const SCENE_OPTIONS: SceneOptions = { editable: true, hooks: [CLOTH_HOOK] };
/** Material indices in the base content. */
export const MATERIAL_CLOTH = 2, MATERIAL_PLATFORM = 3;
/** The door's leaf: its thickness (m), how far it opens (rad, into the second room), and the z past which the hero opens it. */
export const LEAF_T = 0.08, DOOR_OPEN = 1.5, OPEN_Z = -7.5;
/** How near the camera a room's region streams in (m; it stays until 1.25 × this). */
export const ROOM_RANGE = 9;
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

/** The cloth's mesh: a plane of 8 × 12 quads facing +z, with its bend weights (0 at the top row, 1 at the hem). */
export function clothMesh(): MeshDesc {
  const baked = createModel().add(plane(CLOTH_W, CLOTH_H, 8, 12), { material: MATERIAL_CLOTH }).toMeshInput('cloth');
  const bend = new Float32Array(baked.positions.length / 3);
  for (let i = 0; i < bend.length; i++) bend[i] = Math.min(1, Math.max(0, (CLOTH_H / 2 - baked.positions[i * 3 + 1]) / CLOTH_H));
  return buildMesh({ ...baked, attributes: [{ name: 'bend', size: 1, values: bend }] });
}

/** The platform's mesh: the outline with its cutout extruded 0.15, laid flat (−90° about x) and scaled to 2 m. */
export function platformMesh(): MeshDesc {
  const slab = extrude([[0, 0], [1, 0], [1, 1], [0, 1]], { holes: [CUTOUT], depth: PLATFORM_TOP / PLATFORM_SIZE });
  return createModel().add(slab, { material: MATERIAL_PLATFORM, rotation: [-Math.PI / 2, 0, 0], scale: PLATFORM_SIZE }).build('platform');
}

/** The platform's texture: a light tiled pattern, editable, so the mark is written to it. */
function platformTexture(): TextureDesc {
  const n = PLATFORM_TEXELS, data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const v = ((x >> 3) + (y >> 3)) % 2 === 0 ? 210 : 185;
    data.set([v, v - 6, v - 16, 255], (y * n + x) * 4);
  }
  return { name: 'platform', usage: 'baseColor', image: { width: n, height: n, data }, editable: true } as TextureDesc;
}

/**
 * What the scene holds from the start: the hero and the crate (spawned), the cloth and the platform (statics), and,
 * given the door's pack content (bench/gen/platformer-door.ts), the door's mesh and material after them: its mesh is
 * skinned (the pack made its hinge a joint), so it is spawned with the door's AnimInstance, never placed as a static.
 */
export function baseContent(door?: PackContent): SceneContent {
  const materials: MaterialDesc[] = [
    { name: 'hero', baseColorFactor: [0.2, 0.45, 0.85, 1], roughnessFactor: 0.5 },
    { name: 'crate', baseColorFactor: [0.75, 0.5, 0.25, 1], roughnessFactor: 0.7 },
    { name: 'cloth', baseColorFactor: [0.72, 0.16, 0.2, 1], roughnessFactor: 0.85, doubleSided: true, hook: 'cloth', hookParams: { k: 0.15 } },
    { name: 'platform', baseColorTexture: 0, roughnessFactor: 0.8 },
  ];
  const hero = createModel().add(box(2 * HERO_R, 2 * (HERO_R + HERO_HALF), 2 * HERO_R), { material: 0 }).build('hero');
  // The door's content after the room's: its materials take no texture, so only its meshes' materials move.
  const doorMeshes = (door?.meshes ?? []).map((m) => ({ ...m, submeshes: m.submeshes.map((sm) => ({ ...sm, material: sm.material + materials.length })) }));
  materials.push(...(door?.materials ?? []));
  return {
    textures: [platformTexture()],
    materials, meshes: [hero, box3(0.6, 0.6, 0.6, 'crate', 1), clothMesh(), platformMesh(), ...doorMeshes],
    statics: [{ mesh: 2, position: [...CLOTH_AT] }, { mesh: 3, position: [...PLATFORM_AT] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 0.96, 0.9], intensity: 3, castShadows: true }],
  };
}

/** The platform's colliders: four boxes around the cutout, [w, h, d, cx, cy, cz]. */
export function platformSolids(): readonly (readonly [number, number, number, number, number, number])[] {
  const [px, , pz] = PLATFORM_AT, S = PLATFORM_SIZE, h = PLATFORM_TOP, y = h / 2;
  const [x0, z0] = CUTOUT[0], [x1, z1] = CUTOUT[2];
  return [
    [x0 * S, h, S, px + (x0 * S) / 2, y, pz - S / 2],
    [(1 - x1) * S, h, S, px + ((1 + x1) * S) / 2, y, pz - S / 2],
    [(x1 - x0) * S, h, z0 * S, px + ((x0 + x1) * S) / 2, y, pz - (z0 * S) / 2],
    [(x1 - x0) * S, h, (1 - z1) * S, px + ((x0 + x1) * S) / 2, y, pz - ((1 + z1) * S) / 2],
  ];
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
  /** The landing mark once painted: its texel corner, the bytes its write sent, and whether it published. */
  mark: { readonly x: number; readonly y: number; bytes: number; published: boolean } | null;
  /** The world as built, before its first step (World.snapshot): resetRoom restores it, so a replay meets the same physics. */
  readonly start: Uint8Array;
  /**
   * The door, when the scene holds its pack: its leaf's body on a hinge joint to the world (a motor opens it once the
   * hero passes OPEN_Z), its instance, and its AnimInstance, whose hinge joint (the pack's selected node) takes the
   * joint's angle after every step. `opening` once the motor runs.
   */
  readonly door: { readonly body: number; readonly joint: number; readonly instance: number; readonly anim: AnimInstance; readonly hinge: number; opening: boolean } | null;
  /** The update to pass to engine.frame / engine.start. */
  readonly update: (dt: number) => void;
}

/** Builds the game on an editable scene and its camera; `input` drives the hero (live or replaying). */
export function createRoom(
  scene: Scene, camera: Camera, input: Input, outputHeight: () => number, door?: { readonly skeleton: Skeleton; readonly hinge: number },
): Room {
  const world = new World();
  for (const [w, h, d, x, y, z] of [...roomSolids(), ...platformSolids()]) world.createBody({ type: 'static', shape: boxShape(w, h, d), position: [x, y, z] });
  const hero = new CharacterController(world, { radius: HERO_R, halfHeight: HERO_HALF, position: START });
  const heroInstance = scene.spawn('hero', { position: START });
  const crateBody = world.createBody({ shape: boxShape(0.6, 0.6, 0.6), position: CRATE_AT, allowSleep: false });
  world.setGravityScale(crateBody, 0);
  const crateInstance = scene.spawn('crate', { position: CRATE_AT });
  const bindings = createBodyBindings();
  bindings.bind(crateInstance, crateBody);
  // The door: a leaf on a hinge at the doorway's left jamb. It collides with nothing (mask 0): the hinge, its limits and
  // its motor give the angle the leaf's node is posed by. Held shut (motor speed 0) until the hero passes OPEN_Z.
  let doorState: Room['door'] = null, anim: AnimWorld | null = null;
  if (door !== undefined) {
    const body = world.createBody({ shape: boxShape(2 * DOOR_HALF, DOOR_H, LEAF_T), position: [0, DOOR_H / 2, WALL_Z], allowSleep: false, mask: 0 });
    const joint = world.createJoint({
      type: 'hinge', bodyA: world.staticBody(), bodyB: body, anchor: [-DOOR_HALF, DOOR_H / 2, WALL_Z], axis: [0, 1, 0],
      lower: 0, upper: DOOR_OPEN, enableLimit: true, motorSpeed: 0, maxMotorForce: 500, enableMotor: true,
    });
    anim = createAnimWorld();
    const inst = anim.add(door.skeleton, { sink: scene });
    const instance = scene.spawn('door', { jointOffset: inst.jointOffset });
    doorState = { body, joint, instance, anim: inst, hinge: door.hinge, opening: false };
  }
  const rig = createFollowCamera({ anchor: ANCHOR, offset: OFFSET, margin: 0.2 });
  const obstruction = cameraObstruction(world, { radius: 0.2, filter: { excludeBody: hero.body } });
  const fullArm = Math.hypot(OFFSET[0], OFFSET[1], OFFSET[2]);
  // Each room is a region of its own, streamed in when the camera nears it (the streamer runs after the camera).
  const target = createSceneStreamTarget(scene);
  const streamer = createWorldStreamer<StreamLevelContent>({
    regions: [0, 1].map((r) => ({ name: `room.${r}`, min: [-HALF - 1, -1, -ROOM * (r + 1) - 1], max: [HALF + 1, WALL_H + 1, -ROOM * r + 1] })),
    policy: distancePolicy([ROOM_RANGE]),
    target,
    source: { load: async (region) => roomLevel(region), uploadBytes: (content) => target.uploadBytes(content) },
  });
  const pose = new Float64Array(7), crateVelocity = new Float64Array(3), cratePosition = new Float64Array(3);
  const room: Room = {
    world, hero, heroInstance, crateBody, crateInstance, bindings, rig, streamer, arm: fullArm, fullArm, vy: 0, dropped: false, mark: null,
    start: world.snapshot(), door: doorState,
    update(dt: number): void {
      input.beginFrame();
      const k = input.keyboard;
      const x = (k.held(Key.KeyD) ? 1 : 0) - (k.held(Key.KeyA) ? 1 : 0), z = (k.held(Key.KeyS) ? 1 : 0) - (k.held(Key.KeyW) ? 1 : 0);
      // Gravity is the caller's (CharacterController.move takes a displacement): kept at a small push while grounded.
      room.vy = hero.grounded ? -0.5 : room.vy - GRAVITY * dt;
      hero.move(SPEED * x * dt, room.vy * dt, SPEED * z * dt, dt);
      // The crate falls once the hero passes DROP_Z, and the door opens once it passes OPEN_Z (both read before the step,
      // so the same frame of a replay starts them).
      if (!room.dropped && hero.position[2] < DROP_Z) { world.setGravityScale(crateBody, 1); room.dropped = true; }
      const d = room.door;
      if (d !== null && !d.opening && hero.position[2] < OPEN_Z) { world.setJointMotor(d.joint, 2, 500); d.opening = true; }
      world.step(dt);
      bindings.sync(scene, world);
      // The leaf's node: its rest rotation turned about its own y by the hinge joint's angle, then the pose updated.
      if (d !== null && anim !== null) {
        const j = d.hinge * 4;
        quat.rotateY(d.anim.input.r.subarray(j, j + 4), door!.skeleton.restR.subarray(j, j + 4), world.getJointValue(d.joint));
        d.anim.dirty = true;
        anim.update(dt);
      }
      // Once the crate rests on the platform, a dark ring is written to the platform's texture under it.
      if (room.dropped && room.mark === null) {
        world.getLinearVelocity(crateBody, crateVelocity);
        world.getPosition(crateBody, cratePosition);
        if (Math.abs(crateVelocity[1]) < 0.01 && cratePosition[1] < PLATFORM_TOP + 0.31) room.mark = paintMark(scene, cratePosition);
      }
      // The hero's instance follows the controller's position (its body is kinematic and lags by up to a step).
      const p = hero.position;
      scene.setPosition(heroInstance, p[0], p[1], p[2]);
      pose[0] = p[0]; pose[1] = p[1] - (HERO_R + HERO_HALF); pose[2] = p[2]; pose[3] = 0; pose[4] = 0; pose[5] = 0; pose[6] = 1;
      updateFollowCamera(rig, camera, pose, dt, obstruction);
      room.arm = rig.distance;
      streamer.update(camera, outputHeight(), dt);
    },
  };
  return room;
}

/**
 * The texel of the platform's texture under world point (x, z). The extrusion's uv is the outline's 0–1 units, and the
 * model turns v as glTF does (rows top to bottom), so a texel row runs from the outline's far edge (y = 1) back.
 */
export function platformTexel(x: number, z: number): [number, number] {
  const u = (x - PLATFORM_AT[0]) / PLATFORM_SIZE, y = (PLATFORM_AT[2] - z) / PLATFORM_SIZE;
  return [Math.round(u * PLATFORM_TEXELS), Math.round((1 - y) * PLATFORM_TEXELS)];
}

/** Writes the landing mark (a dark ring MARK texels wide) to the platform's texture under `at`, as a scene edit. */
function paintMark(scene: Scene, at: ArrayLike<number>): NonNullable<Room['mark']> {
  const [cx, cy] = platformTexel(at[0], at[2]);
  const x = Math.max(0, Math.min(PLATFORM_TEXELS - MARK, cx - MARK / 2)), y = Math.max(0, Math.min(PLATFORM_TEXELS - MARK, cy - MARK / 2));
  const data = new Uint8Array(MARK * MARK * 4);
  for (let j = 0; j < MARK; j++) for (let i = 0; i < MARK; i++) {
    const r = Math.hypot(i + 0.5 - MARK / 2, j + 0.5 - MARK / 2), ring = r > MARK / 2 - 5 && r < MARK / 2 - 1;
    // Outside the ring the texture's own pattern stays (the rectangle is written whole: the pattern is drawn again).
    const v = ((((x + i) >> 3) + ((y + j) >> 3)) % 2 === 0 ? 210 : 185);
    data.set(ring ? [40, 34, 30, 255] : [v, v - 6, v - 16, 255], (j * MARK + i) * 4);
  }
  const mark = { x, y, bytes: 0, published: false };
  const edit = scene.edit();
  edit.writeTextureRegion(0, { x, y, width: MARK, height: MARK }, data);
  void edit.commit().then((report) => { mark.bytes = report.uploadBytes; mark.published = true; });
  return mark;
}

/** The door's hinge node as the scene draws it: px, py, pz, scale, qx, qy, qz, qw (nodeWorldPose), or null without a door. */
export function hingePose(room: Room, scene: Scene): Float64Array | null {
  const d = room.door, out = new Float64Array(8);
  return d !== null && nodeWorldPose(scene, d.instance, d.anim, d.hinge, out) ? out : null;
}

/**
 * Puts the room back as it was built, for a replay of the same input: the world from its snapshot, the hero's
 * controller and instance at the start, the crate hanging again, the camera cut. What a run streamed or painted stays.
 */
export function resetRoom(room: Room, scene: Scene): void {
  room.world.restore(room.start);
  room.hero.position.set(START);
  room.hero.velocity.fill(0);
  room.hero.grounded = false;
  room.hero.groundNormal.set([0, 1, 0]);
  room.vy = 0;
  room.dropped = false;
  if (room.door !== null) room.door.opening = false;
  room.arm = room.fullArm;
  scene.setPosition(room.heroInstance, START[0], START[1], START[2]);
  resetFollowCamera(room.rig);
}

/**
 * The reference walk's keys: [down at s, up at s, DOM code]. Forward through the doorway, a step aside behind the wall,
 * back in line with the doorway, and out of the second room to where the walk began, so its region is evicted.
 */
export const WALK: readonly (readonly [number, number, string])[] = [[0.5, 3.9, 'KeyW'], [3.9, 4.6, 'KeyD'], [4.9, 5.6, 'KeyA'], [5.8, 9.5, 'KeyS']];
/** When the hero stands aside behind the wall (s), and how long the walk runs with the return (s). */
export const ASIDE_AT = 4.75, WALK_SECONDS = 11;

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
