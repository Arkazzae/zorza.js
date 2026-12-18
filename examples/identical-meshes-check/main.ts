// GPU check of what decides an image when two sets of instances should draw the same: two meshes built by two
// buildMesh calls on the same typed arrays, one mesh spawned twice, and two scenes given the same calls. The engine
// does not fix the order of the instances inside an instanced draw, which decides only the samples where two of them
// lie at exactly equal depth (docs/guides/scenes-and-instances.md). A bumpy sphere of 9,216 triangles, one material,
// 4× MSAA (tier medium), no dither, the instances from 3 to 600 radii away: the far ones are a pixel or two across,
// many triangles to a pixel. Every comparison is of two frames on the canvas, to the bit. The cases:
//   two meshes, apart        meshes a and b, 30 instances each at the same transforms, no two meeting, spawned a, b,
//                            a, b, …, so b's draw lists its instances in another order than a's (an instance spawned
//                            into an earlier draw moves the first instance of each later draw to its end); a's set
//                            drawn alone, then b's: equal;
//   one mesh twice, apart    two sets of mesh a, the first spawned with a hidden instance of another mesh after each
//                            (which reorders it), the second as one block: equal;
//   same calls, meeting      two scenes given the same calls: ten groups of mesh a from near to far, pairs that
//                            interpenetrate and coincident pairs, red then blue at one transform, whose surfaces tie
//                            at every sample (GEQUAL: the instance later in its draw shows), each instance followed by
//                            a hidden instance of another mesh (which reorders a's draw), and halfway those removed
//                            and a frame drawn, so the later ones reuse their slots: equal, the coincident pairs'
//                            colour included;
//   errors                   no GL or GPU error and nothing reported, read after 100 ms, a draw, 100 ms and a draw.
// Every image must also show the instances (at least MIN_COVERED pixels off the clear colour). Faults (?break=),
// each failing the checks named:
//   nudge       the far half of each second set (46 to 600 radii, 21 down to under two pixels across) each a
//               quarter of a pixel aside: both "apart" cases;
//   sequence    the second scene spawns the nearest coincident pair blue first, so that pair's two instances
//               stand in a's draw in the other order: same calls, meeting;
//   glerror     an invalid GL call before the settle draws (WebGL 2 only): errors.
// ?backend=webgl2 runs every case on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/identical-meshes-check/index.html --frames 3 [--url-params backend=webgl2]

import type { Instance } from '../../src/scene/instance.ts';
import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { check, checks, diffImages, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const FAULTS = ['nudge', 'sequence', 'glerror'];
const FAULT = params.get('break');
const W = 960, H = 540, FOV = 1, NEAR = 0.02;
/** Sphere radius, and the largest radius after the bumps. */
const R = 0.5, BUMP = 0.04, RMAX = R * (1 + BUMP);
const MIN_COVERED = 2000;
const WHITE = [1, 1, 1, 1] as const, RED = [1, 0.2, 0.15, 1] as const, BLUE = [0.2, 0.35, 1, 1] as const;
/** Mesh indices: another mesh first (spawning it reorders the draws after it), then a and b. */
const FILLER = 0, A = 1, B = 2;

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
interface Place { position: Vec3; quaternion: Quat; tint: readonly number[] }

/** The same arrays go to both buildMesh calls: a sphere with bumps, smooth normals made by buildMesh. */
function content(): SceneContent {
  const g = sphere(R, 96, 48), positions = Float32Array.from(g.positions);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const k = 1 + BUMP * Math.sin(7 * Math.atan2(z, x)) * Math.cos(5 * Math.acos(Math.max(-1, Math.min(1, y / R))));
    positions[i] = x * k; positions[i + 1] = y * k; positions[i + 2] = z * k;
  }
  const uvs = Float32Array.from(g.uvs), indices = Uint32Array.from(g.indices);
  const f = box(0.2, 0.2, 0.2);
  return {
    meshes: [
      buildMesh({ name: 'filler', positions: f.positions, normals: f.normals, uvs: f.uvs, indices: f.indices, material: 0 }),
      buildMesh({ name: 'a', positions, uvs, indices, material: 0 }),
      buildMesh({ name: 'b', positions, uvs, indices, material: 0 }),
    ],
    materials: [{ name: 'clay', color: [0.72, 0.68, 0.6], roughness: 0.55, metallic: 0 }],
    textures: [], statics: [],
    lights: [{ kind: 'directional', direction: [-0.45, -0.75, -0.5], color: [1, 0.97, 0.92], intensity: 2.5, castShadows: false }],
  } as unknown as SceneContent;
}

const OPTIONS = { ambient: { sky: [0.55, 0.6, 0.7], ground: [0.25, 0.22, 0.2], intensity: 0.8 } } as SceneOptions;

const random = rng(0x1de7);
const turn = (): Quat => { const a = 2 * Math.PI * random(); return [0, Math.sin(a / 2), 0, Math.cos(a / 2)]; };
const distance = (p: Vec3, q: Vec3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/**
 * Centres at distances from `near` to `far` (geometric), on a golden-angle spiral over the view of a camera at the
 * origin looking down −z, each at least `gap` from every earlier one (turned further round the spiral until it is).
 */
function centres(count: number, near: number, far: number, gap: number): Vec3[] {
  const tanY = Math.tan(FOV / 2), tanX = tanY * W / H, list: Vec3[] = [];
  for (let j = 0; j < count; j++) {
    const d = near * (far / near) ** (j / (count - 1));
    for (let step = 0; ; step++) {
      if (step > 500) throw new Error(`identical-meshes-check: no room for instance ${j}`);
      const phi = (j + 0.37 * step) * 2.39996, u = 0.8 * Math.sqrt(((j + 0.21 * step) % count + 0.5) / count);
      const x = u * Math.cos(phi) * tanX, y = u * Math.sin(phi) * tanY, l = Math.hypot(x, y, 1);
      const c: Vec3 = [d * x / l, d * y / l, -d / l];
      if (list.every(p => distance(p, c) > gap)) { list.push(c); break; }
    }
  }
  return list;
}

/** Apart: 30 instances from 3 to 600 radii, no two within 2.1 largest radii of each other. */
function apartPlaces(): Place[] {
  return centres(30, 3 * R, 600 * R, 2.1 * RMAX).map(position => ({ position, quaternion: turn(), tint: WHITE }));
}

/**
 * Meeting: ten groups from 3 to 400 radii, each two instances: even groups coincident (red, then blue at the same
 * transform), odd groups a pair whose centres are 0.6 radii apart, so they interpenetrate. Groups do not meet.
 */
function meetingPlaces(): Place[] {
  const list: Place[] = [], spread = 0.3 * R;
  centres(10, 3 * R, 400 * R, 2.1 * (RMAX + spread)).forEach((c, g) => {
    if (g % 2 === 0) {
      const q = turn();
      list.push({ position: c, quaternion: q, tint: RED }, { position: [...c], quaternion: [...q], tint: BLUE });
    } else {
      const a = 2 * Math.PI * random(), b = Math.acos(2 * random() - 1), v = [Math.sin(b) * Math.cos(a), Math.cos(b), Math.sin(b) * Math.sin(a)];
      list.push({ position: [c[0] - spread * v[0], c[1] - spread * v[1], c[2] - spread * v[2]], quaternion: turn(), tint: WHITE });
      list.push({ position: [c[0] + spread * v[0], c[1] + spread * v[1], c[2] + spread * v[2]], quaternion: turn(), tint: WHITE });
    }
  });
  return list;
}

const APART = apartPlaces(), MEETING = meetingPlaces();

/** One set's spawn of a place: hidden until shown; `nudge` moves it a quarter of a pixel at its distance along x. */
function spawnAt(scene: Scene, mesh: number, p: Place, nudge = false): Instance {
  const pixel = 2 * Math.tan(FOV / 2) * Math.hypot(...p.position) / H;
  const position: Vec3 = nudge ? [p.position[0] + 0.25 * pixel, p.position[1], p.position[2]] : p.position;
  return scene.add(mesh, { position, quaternion: p.quaternion, tint: p.tint, visible: false });
}

/** A hidden instance of the filler, whose draw comes before a's and b's: its spawn reorders both. */
const filler = (scene: Scene): Instance => scene.add(FILLER, { position: [0, 0, 5], visible: false });

/**
 * The two sets' spawns: first[i] then second[i] for two meshes (b's draw comes after a's, so a's spawns reorder it);
 * for one mesh every first with a filler after each, then every second.
 */
function spawnSets(scene: Scene, meshes: readonly [number, number], places: readonly Place[], nudgeFar: boolean): { first: Instance[]; second: Instance[] } {
  const first: Instance[] = [], second: Instance[] = [], half = places.length / 2;
  if (meshes[0] !== meshes[1]) {
    places.forEach((p, i) => { first.push(spawnAt(scene, meshes[0], p)); second.push(spawnAt(scene, meshes[1], p, nudgeFar && i >= half)); });
  } else {
    places.forEach(p => { first.push(spawnAt(scene, meshes[0], p)); filler(scene); });
    places.forEach((p, i) => second.push(spawnAt(scene, meshes[1], p, nudgeFar && i >= half)));
  }
  return { first, second };
}

/**
 * The calls both scenes of "same calls, meeting" are given: the meeting places in mesh a, each followed by a filler;
 * after the fifth group every filler so far removed and a frame drawn. `swap`: the first group's two spawned the other
 * way round.
 */
function sameCalls(run: Run, scene: Scene, swap: boolean): Instance[] {
  const shown: Instance[] = [], fillers: Instance[] = [], order = MEETING.map((_, i) => i);
  if (swap) [order[0], order[1]] = [order[1], order[0]];
  order.forEach((place, i) => {
    shown.push(spawnAt(scene, A, MEETING[place]));
    fillers.push(filler(scene));
    if (i === 9) {
      for (const h of fillers.splice(0)) h.remove();
      draw(run, scene);
    }
  });
  return shown;
}

interface Run { engine: Engine; canvas: HTMLCanvasElement; camera: Camera; time: number; said: string[] }

function draw(run: Run, scene: Scene): void {
  run.engine.frame(scene, run.camera, run.time += 16);
}

/** Shows `on` alone and draws twice; the canvas straight after, and the frame's draw calls and triangles. */
function image(run: Run, scene: Scene, on: readonly Instance[], off: readonly Instance[]) {
  for (const h of off) h.visible = false;
  for (const h of on) h.visible = true;
  draw(run, scene);
  draw(run, scene);
  return { pixels: readCanvas(run.canvas), drawCalls: run.engine.stats.drawCalls, triangles: run.engine.stats.triangles };
}

/** Pixels off the clear colour, and those where red or blue tint shows (a channel well above the other two). */
function census(p: Uint8ClampedArray) {
  let covered = 0, red = 0, blue = 0;
  for (let i = 0; i < p.length; i += 4) {
    if (p[i] !== p[0] || p[i + 1] !== p[1] || p[i + 2] !== p[2]) covered++;
    if (p[i] > 1.6 * p[i + 2] && p[i] > 1.6 * p[i + 1] && p[i] > 40) red++;
    if (p[i + 2] > 1.6 * p[i] && p[i + 2] > 1.3 * p[i + 1] && p[i + 2] > 40) blue++;
  }
  return { covered, red, blue };
}

async function newScene(run: Run): Promise<Scene> {
  const scene = await run.engine.createScene(content(), OPTIONS);
  scene.clearColor.set([0.07, 0.08, 0.1]);
  return scene;
}

type Image = ReturnType<typeof image>;

function same(name: string, a: Image, b: Image, instances: number): void {
  const d = diffImages(a.pixels, b.pixels, W), ca = census(a.pixels), cb = census(b.pixels);
  check(name, d.pixels === 0 && a.drawCalls === b.drawCalls && a.triangles === b.triangles && ca.covered >= MIN_COVERED, {
    differing: d.pixels, maxDiff: d.maxDiff, at: d.at.slice(0, 160), instances,
    drawCalls: `${a.drawCalls}/${b.drawCalls}`, triangles: `${a.triangles}/${b.triangles}`,
    covered: `${ca.covered}/${cb.covered}`, red: `${ca.red}/${cb.red}`, blue: `${ca.blue}/${cb.blue}`,
  });
}

/** Two sets in one scene, at the same transforms: one drawn alone, then the other. */
async function sameImage(run: Run, name: string, meshes: readonly [number, number], places: readonly Place[], nudgeFar: boolean): Promise<void> {
  const scene = await newScene(run);
  const { first, second } = spawnSets(scene, meshes, places, nudgeFar);
  same(name, image(run, scene, first, second), image(run, scene, second, first), places.length);
  scene.destroy();
}

/** Two scenes given the same calls (`swap`: not quite, see sameCalls); returns the second. */
async function sameScenes(run: Run, swap: boolean): Promise<Scene> {
  const first = await newScene(run), a = image(run, first, sameCalls(run, first, false), []);
  first.destroy();
  const second = await newScene(run), b = image(run, second, sameCalls(run, second, swap), []);
  same('same calls, meeting', a, b, MEETING.length);
  return second;
}

async function main(): Promise<void> {
  if (FAULT !== null && !FAULTS.includes(FAULT)) throw new Error(`identical-meshes-check: unknown fault ${FAULT}; expected one of ${FAULTS.join(', ')}`);
  if (FAULT === 'glerror' && BACKEND !== 'webgl2') throw new Error('identical-meshes-check: break=glerror is a WebGL 2 fault; add backend=webgl2');
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const said: string[] = [];
  const engine = await createEngine(canvas, {
    backend: BACKEND, tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, onError: (message: string) => { said.push(message); },
  } as Parameters<typeof createEngine>[1]);
  try {
    if (engine.backend !== BACKEND) throw new Error(`identical-meshes-check: the engine started ${engine.backend}, not ${BACKEND}`);
    // No dither, so the background is one colour and `covered` counts the instances alone.
    engine.post.dither = 0;
    const camera = engine.createCamera({ fovY: FOV, near: NEAR, position: [0, 0, 0], target: [0, 0, -1] });
    const run: Run = { engine, canvas, camera, time: 0, said };
    const nudge = FAULT === 'nudge';
    await sameImage(run, 'two meshes, apart', [A, B], APART, nudge);
    await sameImage(run, 'one mesh twice, apart', [A, A], APART, nudge);
    const scene = await sameScenes(run, FAULT === 'sequence');
    // Errors arrive late: wait, draw, wait, draw, then read them.
    await new Promise(done => setTimeout(done, 100));
    const gl = BACKEND === 'webgl2' ? canvas.getContext('webgl2') : null;
    if (FAULT === 'glerror') gl!.bindBuffer(0x1234, null);
    draw(run, scene);
    await new Promise(done => setTimeout(done, 100));
    draw(run, scene);
    let glErrors = 0;
    if (gl !== null) for (let e = gl.getError(); e !== gl.NO_ERROR && glErrors < 64; e = gl.getError()) glErrors++;
    check('errors', glErrors === 0 && engine.stats.gpuErrors === 0 && said.length === 0, {
      glErrors, gpuErrors: engine.stats.gpuErrors, reported: said.slice(0, 3).join(' | ').slice(0, 200),
    });
    scene.destroy();
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

harness.stats.backend = BACKEND;
harness.stats.fault = FAULT;
main().catch((e: unknown) => check('ran', false, { error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) })).finally(() => {
  harness.stats.checks = checks.map(c => ({ name: c.name, pass: c.pass, ...c.measured }));
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
