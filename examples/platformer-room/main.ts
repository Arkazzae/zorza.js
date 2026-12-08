// The platformer room on a GPU (room.ts holds the game; README.md the minimal imports and frame order). The page
// replays the reference walk at a fixed 1/60 s, yielding between frames so the streamed rooms load, and checks what
// the game's Node test checks, on this backend: the hero through the doorway and aside behind the wall, the crate's
// fall onto the floor, the camera's line of sight clear of every wall each frame with the arm pulled in, the second
// room streamed in, nothing compiled inside a frame and no GPU error. ?backend=webgl2 runs it on WebGL 2; ?play=1
// skips the checks and lets the keys (W A S D) drive the hero; ?final=top shows the overhead camera after the checks.
// A failed check sets __zorza.error.
//   node tools/build.ts && node tools/shot.ts --page examples/platformer-room/index.html --frames 3 [--url-params backend=webgl2]

import { createEngine, lookAt } from '../../src/index.ts';
import { createInput } from '../../src/input/index.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import {
  baseContent, createRoom, CRATE_AT, DOOR_HALF, DROP_Z, MARK, MATERIAL_CLOTH, PLATFORM_TOP, SCENE_OPTIONS, scriptedWalk, START, wallBetween, WALL_T, WALL_Z,
} from './room.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const PLAY = params.get('play') === '1';
const FPS = 60, SECONDS = 7;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / FPS, onError: (m) => { harness.error ??= m; } });
  const scene = await engine.createScene(baseContent(), SCENE_OPTIONS);
  const camera = engine.createCamera();
  const input = createInput({ element: canvas });
  const room = createRoom(scene, camera, input, () => canvas.height);
  if (PLAY) {
    harness.ready = true;
    engine.start(scene, camera, room.update);
    return;
  }
  input.replay(scriptedWalk(SECONDS, FPS));
  const hero: number[][] = [], eye: number[][] = [], arm: number[] = [], drawn: number[][] = [];
  const crate = new Float64Array(7);
  // The cloth, while the hero stands still (the walk starts at 0.5 s): frames apart differ with its hook's k on and
  // are equal with k 0, so the hook, and only the hook, moves it.
  const swaying: Uint8ClampedArray[] = [], still: Uint8ClampedArray[] = [];
  for (let f = 0; f < SECONDS * FPS; f++) {
    if (f === 19) scene.setHookParam(MATERIAL_CLOTH, 'k', 0);
    if (f === 29) scene.setHookParam(MATERIAL_CLOTH, 'k', 0.15);
    engine.frame(scene, camera, (f * 1000) / FPS, room.update);
    if (f === 12 || f === 18) swaying.push(readCanvas(canvas));
    if (f === 22 || f === 28) still.push(readCanvas(canvas));
    hero.push([...room.hero.position]); eye.push([...camera.position]); arm.push(room.arm);
    drawn.push([room.streamer.drawn(0), room.streamer.drawn(1)]);
    harness.frame = f;
    await new Promise((r) => setTimeout(r, 0));
  }
  room.world.writePose(room.crateBody, crate);
  const last = hero.at(-1)!, through = hero.findIndex((h) => h[2] < WALL_Z - WALL_T);
  check('the hero walks through the doorway', through > 0 && Math.abs(hero[through][0]) < DOOR_HALF, { frame: through, x: through > 0 ? hero[through][0] : NaN });
  check('then aside, behind the wall, on the floor', last[2] < WALL_Z - WALL_T && last[0] > DOOR_HALF + 0.5 && Math.abs(last[1] - START[1]) < 0.05, { x: last[0], y: last[1], z: last[2] });
  const dropAt = hero.findIndex((h) => h[2] < DROP_Z);
  check('the crate falls once the hero passes, and rests on the platform', dropAt > 0 && Math.abs(crate[1] - (PLATFORM_TOP + 0.3)) < 0.02 && crate[1] < CRATE_AT[1], { dropFrame: dropAt, y: crate[1] });
  const sway = diffImages(swaying[0], swaying[1], canvas.width, 2), rest = diffImages(still[0], still[1], canvas.width, 0);
  check('the cloth sways by its vertex hook, and stands still with the hook\'s k at 0', sway.pixels > 200 && rest.pixels === 0, { swaying: sway.pixels, still: rest.pixels, at: rest.at });
  check('the landing mark was written to the platform and published', room.mark !== null && room.mark.published && room.mark.bytes === MARK * MARK * 4, { bytes: room.mark?.bytes ?? -1 });
  const blocked = hero.findIndex((h, f) => wallBetween(eye[f], h) !== null);
  check('the camera sees the hero past every wall, each frame', blocked < 0, { frame: blocked });
  const shortest = Math.min(...arm);
  check('the camera pulled in where the wall stood behind the hero', shortest < room.fullArm - 0.5, { shortest, full: room.fullArm });
  check('the second room streamed in as the hero neared it', drawn[0][1] < 0 && drawn.at(-1)![0] === 0 && drawn.at(-1)![1] === 0, { start: drawn[0].join(','), end: drawn.at(-1)!.join(',') });
  check('nothing compiled inside a frame', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
  // The mark from above: an orthographic camera over the crate; east of it, the ring is darker than the platform beyond.
  const top = engine.createCamera({ projection: 'orthographic', height: 3, near: 0.1, far: 20 });
  top.up.set([0, 0, -1]);
  lookAt(top, crate[0], 8, crate[2], crate[0], 0, crate[2]);
  engine.frame(scene, top, ((SECONDS * FPS + 1) * 1000) / FPS);
  const view = readCanvas(canvas);
  const luma = (x: number, z: number): number => {
    const m = top.viewProj, cx = m[0] * x + m[4] * PLATFORM_TOP + m[8] * z + m[12], cy = m[1] * x + m[5] * PLATFORM_TOP + m[9] * z + m[13], w = m[3] * x + m[7] * PLATFORM_TOP + m[11] * z + m[15];
    const px = Math.round((cx / w * 0.5 + 0.5) * canvas.width), py = Math.round((0.5 - cy / w * 0.5) * canvas.height), o = (py * canvas.width + px) * 4;
    return 0.2126 * view[o] + 0.7152 * view[o + 1] + 0.0722 * view[o + 2];
  };
  // East and south of the crate (the lit sides; its shadow falls north-west): the ring is centred on it, so a mark
  // written at the wrong texel row or column misses one of them.
  const east = luma(crate[0] + 0.53, crate[2]), eastPlain = luma(crate[0] + 0.8, crate[2]);
  const south = luma(crate[0], crate[2] + 0.53), southPlain = luma(crate[0], crate[2] + 0.8);
  check('the landing mark shows on the platform, centred on the crate', east < eastPlain - 60 && south < southPlain - 60, {
    east: Math.round(east), eastPlain: Math.round(eastPlain), south: Math.round(south), southPlain: Math.round(southPlain),
  });
  // The last frame drew something (both rooms lit, not a cleared canvas).
  engine.frame(scene, camera, (SECONDS * FPS * 1000) / FPS, room.update);
  const px = readCanvas(canvas);
  let lit = 0;
  for (let k = 0; k < px.length; k += 4) if (px[k] + px[k + 1] + px[k + 2] > 60) lit++;
  check('the frame shows the room', lit > (canvas.width * canvas.height) / 4, { litPixels: lit });
  harness.stats.backend = engine.backend;
  finishChecks();
  // The runner counts frames after ready: keep drawing the last one.
  // ?final=top keeps the overhead camera (the landing mark) instead.
  const shown = params.get('final') === 'top' ? top : camera;
  const tick = (): void => { harness.frame++; engine.frame(scene, shown, performance.now()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
