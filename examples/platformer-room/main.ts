// The platformer room on a GPU (room.ts holds the game; README.md the minimal imports and frame order). The page
// replays the reference walk at a fixed 1/60 s, yielding between frames so the streamed rooms load, and checks what
// the game's Node test checks, on this backend: the hero through the doorway and aside behind the wall, the crate's
// fall onto the floor, the camera's line of sight clear of every wall each frame with the arm pulled in, the second
// room streamed in, nothing compiled inside a frame and no GPU error. ?backend=webgl2 runs it on WebGL 2; ?play=1
// skips the checks and lets the keys (W A S D) drive the hero; ?final=top shows the overhead camera after the checks.
// A failed check sets __zorza.error.
//   node tools/build.ts && node bench/gen/platformer-door.ts dist/examples/platformer-room && node tools/shot.ts --page examples/platformer-room/index.html --frames 3 [--url-params backend=webgl2]

import { createEngine, lookAt, type Camera } from '../../src/index.ts';
import { createInput } from '../../src/input/index.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { loadModelAnimations, nodeJoint } from '../../src/anim/index.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import {
  ASIDE_AT, baseContent, createRoom, DOOR_H, DOOR_HALF, DOOR_OPEN, DROP_Z, HERO_R, HERO_TOP, hingePose, MARK, MATERIAL_CLOTH, OPEN_Z, PLATFORM_TOP, resetRoom,
  SCENE_OPTIONS, scriptedWalk, START, wallBetween, WALK_SECONDS, WALL_T, WALL_Z,
} from './room.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const PLAY = params.get('play') === '1';
const FPS = 60, FRAMES = Math.round(WALK_SECONDS * FPS);

/** RGBA at world point (x, y, z) seen by `camera` drawn into `rect` of an image `width` wide (top-left origin). */
function pixelAt(img: Uint8ClampedArray, width: number, camera: Camera, rect: { x: number; y: number; width: number; height: number }, x: number, y: number, z: number): number[] {
  const m = camera.viewProj, cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const px = Math.round(rect.x + (cx / w * 0.5 + 0.5) * rect.width), py = Math.round(rect.y + (0.5 - cy / w * 0.5) * rect.height), o = (py * width + px) * 4;
  return [img[o], img[o + 1], img[o + 2]];
}
const luma = (c: number[]): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / FPS, onError: (m) => { harness.error ??= m; } });
  // The door's pack (bench/gen/platformer-door.ts): its content goes into the scene, its skeleton and selected hinge to the game.
  const pack = await openPack(new Uint8Array(await (await fetch(new URL('./door.bin', import.meta.url))).arrayBuffer()));
  const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
  const scene = await engine.createScene(baseContent(await pack.content()), SCENE_OPTIONS);
  const camera = engine.createCamera();
  const input = createInput({ element: canvas });
  const room = createRoom(scene, camera, input, () => canvas.height, { skeleton, hinge: nodeJoint(nodes, 'DoorHinge') });
  if (PLAY) {
    harness.ready = true;
    engine.start(scene, camera, room.update);
    return;
  }
  const recording = scriptedWalk(WALK_SECONDS, FPS);
  const sceneBytes = (): number => engine.stats.textureBytes + engine.stats.bufferBytes;
  let clock = 0;

  // ---- Pass 1: the walk there and back, one camera.
  input.replay(recording);
  const hero: number[][] = [], crates: number[][] = [], eye: number[][] = [], arm: number[] = [], drawn: number[][] = [], door: number[] = [], hinge: number[][] = [];
  const crate = new Float64Array(7);
  // The cloth, while the hero stands still (the walk starts at 0.5 s): frames apart differ with its hook's k on and
  // are equal with k 0, so the hook, and only the hook, moves it.
  const swaying: Uint8ClampedArray[] = [], still: Uint8ClampedArray[] = [];
  for (let f = 0; f < FRAMES; f++) {
    if (f === 19) scene.setHookParam(MATERIAL_CLOTH, 'k', 0);
    if (f === 29) scene.setHookParam(MATERIAL_CLOTH, 'k', 0.15);
    engine.frame(scene, camera, (clock++ * 1000) / FPS, room.update);
    if (f === 12 || f === 18) swaying.push(readCanvas(canvas));
    if (f === 22 || f === 28) still.push(readCanvas(canvas));
    room.world.writePose(room.crateBody, crate);
    hero.push([...room.hero.position]); crates.push([...crate]); eye.push([...camera.position]); arm.push(room.arm);
    drawn.push([room.streamer.drawn(0), room.streamer.drawn(1)]);
    door.push(room.world.getJointValue(room.door!.joint)); hinge.push([...hingePose(room, scene)!]);
    harness.frame = f;
    await new Promise((r) => setTimeout(r, 0));
  }
  const evicted = sceneBytes();
  const aside = Math.round(ASIDE_AT * FPS), at = hero[aside], last = hero.at(-1)!, rest = crates.at(-1)!;
  const through = hero.findIndex((h) => h[2] < WALL_Z - WALL_T);
  check('the hero walks through the doorway', through > 0 && Math.abs(hero[through][0]) < DOOR_HALF, { frame: through, x: through > 0 ? hero[through][0] : NaN });
  check('then aside, behind the wall, on the floor', at[2] < WALL_Z - WALL_T && at[0] > DOOR_HALF + 0.5 && Math.abs(at[1] - START[1]) < 0.05, { x: at[0], y: at[1], z: at[2] });
  const dropAt = hero.findIndex((h) => h[2] < DROP_Z);
  check('the crate falls once the hero passes, and rests on the platform', dropAt > 0 && Math.abs(rest[1] - (PLATFORM_TOP + 0.3)) < 0.02, { dropFrame: dropAt, y: rest[1] });
  const sway = diffImages(swaying[0], swaying[1], canvas.width, 2), calm = diffImages(still[0], still[1], canvas.width, 0);
  check('the cloth sways by its vertex hook, and stands still with the hook\'s k at 0', sway.pixels > 200 && calm.pixels === 0, { swaying: sway.pixels, still: calm.pixels, at: calm.at });
  check('the landing mark was written to the platform and published', room.mark !== null && room.mark.published && room.mark.bytes === MARK * MARK * 4, { bytes: room.mark?.bytes ?? -1 });
  const blocked = hero.findIndex((h, f) => wallBetween(eye[f], h) !== null);
  check('the camera sees the hero past every wall, each frame', blocked < 0, { frame: blocked });
  const shortest = Math.min(...arm);
  check('the camera pulled in where the wall stood behind the hero', shortest < room.fullArm - 0.5, { shortest, full: room.fullArm });
  // The door at its retained hinge: shut until the hero passed OPEN_Z, open before it reached the wall, its hinge node
  // (the pack's selected node, posed from the joint's angle) at the jamb and turned about y by that angle.
  const opensAt = hero.findIndex((h) => h[2] < OPEN_Z), reach = hero.findIndex((h) => h[2] < WALL_Z + WALL_T / 2 + HERO_R);
  const turned = [opensAt - 1, reach, FRAMES - 1].every((f) => {
    const p = hinge[f], a = door[f], dot = Math.abs(Math.sin(a / 2) * p[5] + Math.cos(a / 2) * p[7]);
    return Math.hypot(p[0] + DOOR_HALF, p[1], p[2] - WALL_Z) < 1e-4 && dot > 1 - 1e-6;
  });
  check('the door opens at its retained hinge before the hero reaches it', Math.abs(door[opensAt - 1]) < 1e-3 && door[reach] > DOOR_OPEN - 0.05 && turned,
    { shut: door[opensAt - 1], atWall: door[reach], hingePosed: turned });
  check('the far room streams in as the hero nears it and out once the walk took the camera away',
    drawn[0][1] < 0 && drawn[aside][0] === 0 && drawn[aside][1] === 0 && last[2] > WALL_Z + 6 && drawn.at(-1)![0] === 0 && drawn.at(-1)![1] < 0,
    { start: drawn[0].join(','), aside: drawn[aside].join(','), end: drawn.at(-1)!.join(','), z: last[2] });

  // The mark and the crate's shadow from above: an orthographic camera over the crate.
  const top = engine.createCamera({ projection: 'orthographic', height: 3, near: 0.1, far: 20 });
  top.up.set([0, 0, -1]);
  lookAt(top, rest[0], 8, rest[2], rest[0], 0, rest[2]);
  engine.frame(scene, top, (clock++ * 1000) / FPS);
  const view = readCanvas(canvas), whole = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  const on = (dx: number, dz: number): number => luma(pixelAt(view, canvas.width, top, whole, rest[0] + dx, PLATFORM_TOP, rest[2] + dz));
  // East and south of the crate (the lit sides): the ring is centred on it, so a mark at the wrong row or column misses one.
  check('the landing mark shows on the platform, centred on the crate', on(0.53, 0) < on(0.8, 0) - 60 && on(0, 0.53) < on(0, 0.8) - 60, {
    east: Math.round(on(0.53, 0)), eastPlain: Math.round(on(0.8, 0)), south: Math.round(on(0, 0.53)), southPlain: Math.round(on(0, 0.8)),
  });
  // The light comes from +x, +z above: inside the ring, west of the crate lies in its shadow, east of it in light.
  check('the crate casts its shadow on the platform', on(-0.42, -0.1) < 0.7 * on(0.42, 0.1), { shadow: Math.round(on(-0.42, -0.1)), lit: Math.round(on(0.42, 0.1)) });

  // ---- Pass 2: the room put back and the recorded input replayed, with two cameras sharing the canvas: the follow
  // camera on the left, an overhead map that tracks the hero on the right.
  resetRoom(room, scene);
  input.replay(recording);
  const map = engine.createCamera({ projection: 'orthographic', height: 8, near: 0.1, far: 30 });
  map.up.set([0, 0, -1]);
  const half = canvas.width / 2;
  const views = await engine.prepareViews(scene, [
    { camera, rect: { x: 0, y: 0, width: half, height: canvas.height } },
    { camera: map, rect: { x: half, y: 0, width: half, height: canvas.height } },
  ]);
  const update = (dt: number): void => {
    room.update(dt);
    const p = room.hero.position;
    lookAt(map, p[0], 12, p[2], p[0], 0, p[2]);
  };
  let differs = -1, heroInMap = 0, leafInMap = 0;
  for (let f = 0; f < FRAMES; f++) {
    engine.frameViews(scene, views, (clock++ * 1000) / FPS, update);
    room.world.writePose(room.crateBody, crate);
    const h = room.hero.position;
    if (differs < 0 && (h[0] !== hero[f][0] || h[1] !== hero[f][1] || h[2] !== hero[f][2] || crate[1] !== crates[f][1] || camera.position[2] !== eye[f][2]
      || room.world.getJointValue(room.door!.joint) !== door[f])) differs = f;
    if (f === reach) {
      // The open leaf from above: its top edge half way along, in the map's half, the door's brown.
      const a = door[f], img = readCanvas(canvas);
      const c = pixelAt(img, canvas.width, map, views.rects[1], -DOOR_HALF + Math.cos(a) * DOOR_HALF, DOOR_H, WALL_Z - Math.sin(a) * DOOR_HALF);
      leafInMap = c[0] - c[2];
    }
    if (f === aside) {
      // The hero, seen from straight above in the map's half: its blue top at the centre of that half.
      const img = readCanvas(canvas), c = pixelAt(img, canvas.width, map, views.rects[1], h[0], h[1] + HERO_TOP, h[2]);
      heroInMap = c[2] - Math.max(c[0], c[1]);
    }
    harness.frame = FRAMES + f;
    await new Promise((r) => setTimeout(r, 0));
  }
  check('the replay gives the same poses frame for frame: hero, crate and camera', differs < 0, { firstDifference: differs });
  check('two cameras share the canvas: both views drew every frame, the map shows the hero and the open door', views.framesSince(0) === FRAMES && views.framesSince(1) === FRAMES && heroInMap > 40 && leafInMap > 40,
    { follow: views.framesSince(0), map: views.framesSince(1), heroBlue: heroInMap, leafBrown: leafInMap });
  // The views' own targets released, the scene holds after the second eviction what it held after the first.
  const viewTargets = sceneBytes();
  views.release();
  check('after the second eviction the scene holds the bytes it held after the first', sceneBytes() === evicted, { first: evicted, second: sceneBytes(), withViews: viewTargets });
  check('nothing compiled inside a frame', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  finishChecks();
  // The runner counts frames after ready: keep drawing (?final=top: the overhead camera over the mark instead).
  const shown = params.get('final') === 'top' ? top : camera;
  const tick = (): void => { harness.frame++; engine.frame(scene, shown, performance.now()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
