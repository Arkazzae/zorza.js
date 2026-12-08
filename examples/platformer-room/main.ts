// The platformer room on a GPU (room.ts holds the game; README.md the minimal imports and frame order). The page
// replays the reference walk at a fixed 1/60 s, yielding between frames so the streamed rooms load, and checks what
// the game's Node test checks, on this backend: the hero through the doorway and aside behind the wall, the crate's
// fall onto the floor, the camera's line of sight clear of every wall each frame with the arm pulled in, the second
// room streamed in, nothing compiled inside a frame and no GPU error. ?backend=webgl2 runs it on WebGL 2; ?play=1
// skips the checks and lets the keys (W A S D) drive the hero. A failed check sets __zorza.error.
//   node tools/build.ts && node tools/shot.ts --page examples/platformer-room/index.html --frames 3 [--url-params backend=webgl2]

import { createEngine } from '../../src/index.ts';
import { createInput } from '../../src/input/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { baseContent, createRoom, CRATE_AT, DOOR_HALF, DROP_Z, scriptedWalk, START, wallBetween, WALL_T, WALL_Z } from './room.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const PLAY = params.get('play') === '1';
const FPS = 60, SECONDS = 7;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / FPS, onError: (m) => { harness.error ??= m; } });
  const scene = await engine.createScene(baseContent(), { editable: true });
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
  for (let f = 0; f < SECONDS * FPS; f++) {
    engine.frame(scene, camera, (f * 1000) / FPS, room.update);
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
  check('the crate falls once the hero passes, and rests on the floor', dropAt > 0 && Math.abs(crate[1] - 0.3) < 0.02 && crate[1] < CRATE_AT[1], { dropFrame: dropAt, y: crate[1] });
  const blocked = hero.findIndex((h, f) => wallBetween(eye[f], h) !== null);
  check('the camera sees the hero past every wall, each frame', blocked < 0, { frame: blocked });
  const shortest = Math.min(...arm);
  check('the camera pulled in where the wall stood behind the hero', shortest < room.fullArm - 0.5, { shortest, full: room.fullArm });
  check('the second room streamed in as the hero neared it', drawn[0][1] < 0 && drawn.at(-1)![0] === 0 && drawn.at(-1)![1] === 0, { start: drawn[0].join(','), end: drawn.at(-1)!.join(',') });
  check('nothing compiled inside a frame', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
  // The last frame drew something (both rooms lit, not a cleared canvas).
  engine.frame(scene, camera, (SECONDS * FPS * 1000) / FPS, room.update);
  const px = readCanvas(canvas);
  let lit = 0;
  for (let k = 0; k < px.length; k += 4) if (px[k] + px[k + 1] + px[k + 2] > 60) lit++;
  check('the frame shows the room', lit > (canvas.width * canvas.height) / 4, { litPixels: lit });
  harness.stats.backend = engine.backend;
  finishChecks();
  // The runner counts frames after ready: keep drawing the last one.
  const tick = (): void => { harness.frame++; engine.frame(scene, camera, performance.now()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
