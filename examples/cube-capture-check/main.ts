// createCubeCapture (zorzajs/capture) on a GPU, read back. A mirror sphere in a room of six colours, seen by orthographic cameras:
// the screen points whose reflection runs along an axis must show that wall. Every colour is 0 or 1 per channel.
// node tools/build.ts && node tools/gpu-pass.ts --only cube-capture-check
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createCubeCapture } from '../../src/render/cube-capture.ts';
import { sphere } from '../../src/asset/primitives.ts';
import { check, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const SIZE = 200, HEIGHT = 2.4, ROOM = 4;
type Vec = readonly [number, number, number];
/** +X red, −X cyan, +Y green, −Y magenta, +Z blue, −Z yellow. */
const WALLS: readonly Vec[] = [[1, 0, 0], [0, 1, 1], [0, 1, 0], [1, 0, 1], [0, 0, 1], [1, 1, 0]];
const AXES: readonly Vec[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
/** The mirror and the matte sphere draw with bit 1, which the capture leaves out; the rest with bit 0. */
const ROOM_BIT = 1, BALL_BIT = 2;

/** A square of half size `half` at `centre`, facing the middle of the room. */
function square(name: string, axis: number, centre: Vec, half: number, material: number) {
  const n = AXES[axis], u: Vec = axis < 2 ? [0, 0, 1] : [1, 0, 0], v: Vec = axis === 2 || axis === 3 ? [0, 0, 1] : [0, 1, 0];
  const corner = (a: number, b: number): number[] => [0, 1, 2].map((i) => centre[i] + half * (a * u[i] + b * v[i]));
  const positions = [...corner(-1, -1), ...corner(1, -1), ...corner(1, 1), ...corner(-1, 1)];
  // Wound to face the middle, against the wall's outward direction.
  const facing = (u[1] * v[2] - u[2] * v[1]) * n[0] + (u[2] * v[0] - u[0] * v[2]) * n[1] + (u[0] * v[1] - u[1] * v[0]) * n[2];
  return buildMesh({ name, positions, indices: facing < 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2], material });
}

// Three white marks off their wall's centre: a face mirrored or turned in the capture would put them elsewhere.
const MARKS: readonly { axis: number; at: Vec }[] = [{ axis: 0, at: [3.99, 0, 1.6] }, { axis: 2, at: [1.6, 3.99, 0] }, { axis: 4, at: [1.6, 0, 3.99] }];

function room(): SceneContent {
  const walls = AXES.map((n, i) => square(`wall${i}`, i, [n[0] * ROOM, n[1] * ROOM, n[2] * ROOM], ROOM, i));
  const marks = MARKS.map((m, i) => square(`mark${i}`, m.axis, m.at, 0.6, 6));
  const ball = buildMesh({ name: 'mirror', ...sphere(1, 96, 64), material: 7 });
  const matte = buildMesh({ name: 'matte', ...sphere(1, 48, 32), material: 8 });
  return {
    meshes: [...walls, ...marks, ball, matte, square('blocker', 0, [2.5, 0, 0], 1, 9)],
    materials: [
      ...WALLS.map((color, i) => ({ name: `wall${i}`, unlit: true, color: [...color] as [number, number, number] })),
      { name: 'mark', unlit: true, color: [1, 1, 1] },
      // Double sided, so that a capture that did not leave it out would see its inside.
      { name: 'mirror', color: [1, 1, 1], metallic: 1, roughness: 0, doubleSided: true },
      { name: 'matte', color: [1, 1, 1], metallic: 0, roughness: 1 },
      { name: 'blocker', unlit: true, color: [1, 1, 1], doubleSided: true },
    ],
    statics: [
      ...Array.from({ length: walls.length + marks.length }, (_, mesh) => ({ mesh, visibility: ROOM_BIT })),
      { mesh: walls.length + marks.length, visibility: BALL_BIT },
      { mesh: walls.length + marks.length + 1, position: [20, 0, 0], visibility: BALL_BIT },
    ],
  };
}

const canvas = document.createElement('canvas');
const at = (p: Uint8ClampedArray, x: number, y: number): number[] => [...p.subarray((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 3)];
/** Which wall a colour is, or 'white', or the bytes. */
const names = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'];
function wall(c: number[]): string {
  const bits = c.map((v) => v > 180 ? 1 : v < 80 ? 0 : -1);
  if (bits.every((b) => b === 1)) return 'white';
  const i = WALLS.findIndex((w) => w.every((v, k) => v === bits[k]));
  return i < 0 ? c.join() : names[i];
}
/** The screen pixel of an orthographic camera looking along −Z where the unit mirror reflects towards `to`. */
function seenAt(to: Vec): [number, number] {
  const l = Math.hypot(...to), n = [to[0] / l, to[1] / l, to[2] / l + 1];
  const k = Math.hypot(n[0], n[1], n[2]), scale = SIZE / HEIGHT;
  return [Math.round(SIZE / 2 + n[0] / k * scale), Math.round(SIZE / 2 - n[1] / k * scale)];
}

/** Runs the checks and returns what draws the captured mirror, for a person to look at. */
async function run(engine: Engine): Promise<() => void> {
  const front = engine.createCamera({ projection: 'orthographic', height: HEIGHT });
  lookAt(front, 0, 0, 3, 0, 0, 0);
  front.near = 0.05;
  const back = engine.createCamera({ projection: 'orthographic', height: HEIGHT });
  lookAt(back, 0, 0, -3, 0, 0, 0);
  const matteCamera = engine.createCamera({ projection: 'orthographic', height: HEIGHT });
  lookAt(matteCamera, 20, 0, 3, 20, 0, 0);
  let time = 0;
  const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;
  const draw = (scene: Scene, camera: Camera): Uint8ClampedArray => {
    engine.frame(scene, camera, time += 16);
    return readCanvas(canvas);
  };
  const bytes = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
  // The reflection directions of the front camera: five axes and the three marks, with each mark's mirror image bare.
  const aims: readonly [string, Vec, string][] = [
    ['+X', AXES[0], '+X'], ['-X', AXES[1], '-X'], ['+Y', AXES[2], '+Y'], ['-Y', AXES[3], '-Y'], ['+Z', AXES[4], '+Z'],
    ['mark on +X', MARKS[0].at, 'white'], ['bare on +X', [4, 0, -1.6], '+X'], ['mark on +Y', MARKS[1].at, 'white'],
    ['bare on +Y', [-1.6, 4, 0], '+Y'], ['mark on +Z', MARKS[2].at, 'white'], ['bare on +Z', [-1.6, 0, 4], '+Z'],
  ];
  const seen = (p: Uint8ClampedArray): string[] => aims.map(([, to]) => wall(at(p, ...seenAt(to))));
  const right = (got: string[]): boolean => got.every((g, i) => g === aims[i][2]);

  const make = async (mask: number) => {
    const capture = await createCubeCapture(engine, { size: 128, mask });
    const scene = await engine.createScene(room(), { environment: capture.environment, mergeStatics: false });
    await capture.attach(scene);
    return { capture, scene };
  };
  const drop = ({ capture, scene }: Awaited<ReturnType<typeof make>>): void => { scene.destroy(); capture.destroy(); };
  // The diffuse light on WebGL 2 follows a read-back.
  const settle = async (capture: { probe(): Promise<Float32Array> }): Promise<Float32Array> => {
    const probe = await capture.probe();
    await new Promise((done) => setTimeout(done, 50));
    return probe;
  };

  const { capture, scene } = await make(ROOM_BIT);
  draw(scene, front);
  check('steps', capture.steps === 12, { steps: capture.steps });
  check('update finishes', capture.update() === true, { draws: capture.draws });
  const draws = capture.draws;
  const probe = await settle(capture);
  let got = seen(draw(scene, front));
  check('walls and marks in the mirror', right(got) && clean(), { got: got.join(' '), late: engine.stats.lateCompiles });
  const behind = wall(at(draw(scene, back), 100, 100));
  check('the wall behind', behind === '-Z', { behind });
  // Each probe lobe leans to its own wall's colour.
  const lobes = WALLS.map((w, i) => {
    const l = [...probe.subarray(i * 3, i * 3 + 3)];
    return Math.min(...l.filter((_, c) => w[c] === 1)) > Math.max(0, ...l.filter((_, c) => w[c] === 0));
  });
  check('probe lobes', lobes.every(Boolean), { probe: [...probe].map((v) => v.toFixed(2)).join() });
  let matte = draw(scene, matteCamera);
  const face = at(matte, 100, 100), top = at(matte, 100, 24);
  check('diffuse light follows', face[2] > face[0] + 20 && face[2] > face[1] + 20 && top[1] > top[0] + 20 && top[1] > top[2] + 20 && clean(),
    { face: face.join(), top: top.join() });

  // A thing moved in: the next update shows it, one step a frame.
  scene.add('blocker');
  check('before the update the mirror is as it was', wall(at(draw(scene, front), ...seenAt(AXES[0]))) === '+X', {});
  const finished: boolean[] = [];
  for (let i = 0; i < capture.steps; i++) { draw(scene, front); finished.push(capture.update(1)); }
  got = seen(draw(scene, front));
  check('budgeted update follows', got[0] === 'white' && got[1] === '-X' && finished.indexOf(true) === capture.steps - 1 && clean(),
    { got: got.join(' '), finished: finished.join() });
  drop({ capture, scene });

  // With its own bit in the mask the sphere is in its own reflection.
  const itself = await make(ROOM_BIT | BALL_BIT);
  itself.capture.update();
  await settle(itself.capture);
  got = seen(draw(itself.scene, front));
  check('left in the mask it sees itself', !right(got), { got: got.join(' ') });
  drop(itself);

  // Creating and destroying leaves the tracked bytes where they were.
  const cycle = async (): Promise<void> => {
    const made = await make(ROOM_BIT);
    draw(made.scene, front);
    made.capture.update();
    await settle(made.capture);
    draw(made.scene, front);
    drop(made);
  };
  await cycle(); await cycle();
  const kept = bytes();
  await cycle(); await cycle();
  check('bytes return', bytes().every((v, i) => v === kept[i]), { after: bytes().join(), before: kept.join() });

  // Two captures attached to one scene at once, with particles: both work, and the particles are drawn throughout.
  const smoky = await engine.createScene({ meshes: [] }, {
    particles: { smoke: { capacity: 2000, rate: 1000, life: 4, size: 0.5, speed: 1, spread: 3, blend: 'premultiplied', color: [1, 1, 1, 1] } },
  });
  smoky.clearColor.fill(0);
  smoky.addEmitter('smoke', { position: [0, 0, -5] });
  const eye = engine.createCamera({ position: [0, 0, 0], target: [0, 0, -1] });
  const lit = (p: Uint8ClampedArray): number => p.reduce((n, v, i) => n + (i % 4 === 0 && v > 40 ? 1 : 0), 0);
  for (let i = 0; i < 60; i++) draw(smoky, eye);
  const whole = lit(draw(smoky, eye));
  const two = [await createCubeCapture(engine, { size: 16 }), await createCubeCapture(engine, { size: 16 })];
  let attaching = true;
  const settled = Promise.allSettled(two.map((c) => c.attach(smoky))).finally(() => { attaching = false; });
  const during: number[] = [];
  while (attaching && during.length < 200) {
    during.push(lit(draw(smoky, eye)));
    await new Promise((done) => setTimeout(done, 1));
  }
  const failed = (await settled).flatMap((s) => (s.status === 'rejected' ? [String(s.reason)] : []));
  if (failed.length === 0) for (const c of two) c.update();
  const after = lit(draw(smoky, eye));
  check('two captures attach to one scene at once and leave its particles', failed.length === 0 && whole > 1000
    && during.length > 0 && Math.min(...during, after) > whole / 2 && clean(), { whole, during: Math.min(...during), after, frames: during.length, failed: failed.join() });
  smoky.destroy();
  for (const c of two) c.destroy();

  // What a capture holds, each size read after a frame.
  const plain = await engine.createScene(room());
  const size = (): number[] => { draw(plain, front); return bytes(); };
  const more = (to: number[], from: number[]): number[] => to.map((v, i) => v - from[i]);
  const empty = size();
  const held = await createCubeCapture(engine, { size: 128 });
  const alone = size();
  const holder = await engine.createScene(room(), { environment: held.environment, mergeStatics: false });
  const scened = size();
  await held.attach(holder);
  held.update();
  const attached = size();
  let refused = '';
  try { held.destroy(); } catch (e) { refused = String(e); }
  check('refuses to destroy under a live scene', /live/.test(refused), { refused });
  harness.stats.cost = { create: more(alone, empty).join(), attachAndUpdate: more(attached, scened).join(), draws };
  drop({ capture: held, scene: holder });
  plain.destroy();

  const shown = await make(ROOM_BIT);
  shown.capture.update();
  await settle(shown.capture);
  return () => { draw(shown.scene, front); };
}

async function main(): Promise<void> {
  canvas.width = SIZE; canvas.height = SIZE;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0, taa: false });
  harness.stats.backend = engine.backend;
  const show = await run(engine);
  finishChecks();
  const tick = (): void => { show(); harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { fail(e instanceof Error ? e.stack ?? e.message : String(e)); finishChecks(); });
