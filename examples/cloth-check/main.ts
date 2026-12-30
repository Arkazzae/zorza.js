// zorzajs/cloth on a GPU, by readback: a sheet at rest is drawn where its pins say; a sheet the wind blows out of its
// rest box is drawn where its net is and shades the floor from there; both faces are lit; a sheet turning about its
// own middle, whose object does not move, is motion-blurred along velocities that only its joints can give, and leaves
// no trail under temporal antialiasing; a capsule pushes a curtain and no point ends inside; an inactive cloth keeps
// its picture; one seed gives one picture. The page ends on curtains and a flag to look at.
// node tools/build.ts && node tools/shot.ts --page examples/cloth-check/index.html --url-params "backend=webgl2"
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneOptions } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { clothMesh, createClothWorld, fabrics, type Cloth, type ClothWorld } from '../../src/cloth/index.ts';
import { motionBlur } from '../../src/screen-effects/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 480, height = 360;
type V3 = [number, number, number];

const canvas = document.createElement('canvas');
canvas.width = width;
canvas.height = height;
document.body.append(canvas);

const sheet = { columns: 12, rows: 12, width: 2, height: 1.5 } as const;

/** A floor at y = −1 and two sheet meshes, under one sun. */
async function stage(engine: Engine, sun: V3, options: SceneOptions = {}): Promise<Scene> {
  const floor = buildMesh({
    name: 'floor', material: 0, positions: [-8, -1, -8, -8, -1, 8, 8, -1, 8, 8, -1, -8], indices: [0, 1, 2, 0, 2, 3],
  });
  return engine.createScene({
    meshes: [floor, clothMesh(sheet, { name: 'sheet', material: 1 }), clothMesh(sheet, { name: 'blue', material: 2 })],
    materials: [
      { name: 'floor', color: [0.7, 0.7, 0.7], roughness: 1 },
      { name: 'red', color: [0.7, 0.03, 0.02], roughness: 1, doubleSided: true },
      { name: 'blue', color: [0.03, 0.1, 0.6], roughness: 0.9, doubleSided: true },
    ],
    statics: [{ mesh: 0 }],
    lights: [{ kind: 'directional', direction: sun, color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 1, distance: 30 } }],
  }, options);
}

let time = 0;
function draw(engine: Engine, scene: Scene, camera: Camera, frames = 3): Uint8ClampedArray {
  for (let i = 0; i < frames; i++) engine.frame(scene, camera, time += 16);
  return readCanvas(canvas);
}

/** The pixel a world point shows at, or null off the canvas. */
function pixel(camera: Camera, p: ArrayLike<number>): [number, number] | null {
  const m = camera.viewProj;
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const q = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  const px = Math.floor((x / q + 1) / 2 * width), py = Math.floor((1 - y / q) / 2 * height);
  return px >= 0 && px < width && py >= 0 && py < height ? [px, py] : null;
}
function at(pixels: Uint8ClampedArray, camera: Camera, p: ArrayLike<number>): V3 {
  const q = pixel(camera, p);
  if (q === null) return [-1, -1, -1];
  const i = (q[1] * width + q[0]) * 4;
  return [pixels[i], pixels[i + 1], pixels[i + 2]];
}

const redAt = (pixels: Uint8ClampedArray, i: number): boolean => pixels[i] > 40 && pixels[i] > 2.5 * pixels[i + 1] && pixels[i] > 2.5 * pixels[i + 2];
const isRed = (c: V3): boolean => c[0] > 40 && c[0] > 2.5 * c[1] && c[0] > 2.5 * c[2];
const luma = (c: V3): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const point = (cloth: Cloth, column: number, row: number): V3 => {
  const o = (row * cloth.columns + column) * 3, p = cloth.positions;
  return [p[o], p[o + 1], p[o + 2]];
};

/** The box of the red pixels: left, top, right, bottom. */
function redBox(pixels: Uint8ClampedArray): [number, number, number, number] {
  let l = width, t = height, r = -1, b = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!redAt(pixels, (y * width + x) * 4)) continue;
    if (x < l) l = x;
    if (x > r) r = x;
    if (y < t) t = y;
    if (y > b) b = y;
  }
  return [l, t, r, b];
}

function run(world: ClothWorld, seconds: number): void {
  for (let i = 0; i < seconds * 60; i++) world.fixedStep();
  world.write();
}

/** At rest under its pins: the drawn outline is the sheet's own rectangle. */
async function rest(engine: Engine): Promise<void> {
  const scene = await stage(engine, [0, -0.3, -1]);
  const world = createClothWorld();
  const cloth = world.add({ ...sheet, position: [0, 1.5, 0] });
  cloth.draw(scene, 'sheet');
  run(world, 4);
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 0, 0.75, 4, 0, 0.75, 0);
  const got = redBox(draw(engine, scene, camera));
  // Hung by the top row from y = 1.5: 2 m wide and 1.5 m tall, up to the 2 % a net may stretch.
  const a = pixel(camera, [-1, 1.5, 0])!, b = pixel(camera, [1, 0, 0])!;
  const error = Math.max(Math.abs(got[0] - a[0]), Math.abs(got[1] - a[1]), Math.abs(got[2] - b[0]), Math.abs(got[3] - b[1]));
  check('at rest under its pins', error <= 5, { error, drawn: got.join(' '), expected: `${a} ${b}` });
  check('a resting sheet sleeps', cloth.sleeping, {});
  scene.destroy();
}

/** Blown far from where it hung: drawn there, and shading the floor from there. */
async function blown(engine: Engine): Promise<void> {
  const scene = await stage(engine, [0.6, -1, 0]);
  const world = createClothWorld({ wind: [0, 0, 25], gust: 0 });
  const cloth = world.add({ ...sheet, position: [0, 1.5, 0], fabric: { ...fabrics.cotton, drag: 8 } });
  cloth.draw(scene, 'sheet');
  run(world, 5);
  const hem = point(cloth, 5, 9);
  // Looks only at a strip the sheet as it hung never reached.
  const camera = engine.createCamera({ near: 0.1, far: 40, fovY: 0.3 });
  lookAt(camera, hem[0] + 0.6, 8, hem[2] + 0.02, hem[0] + 0.6, -1, hem[2]);
  const shadow: V3 = [hem[0] + 0.6 * (hem[1] + 1), -1, hem[2]];
  const pixels = draw(engine, scene, camera);
  const seen = at(pixels, camera, hem), shaded = at(pixels, camera, shadow);
  cloth.remove();
  const bare = at(draw(engine, scene, camera), camera, shadow);
  check('blown out of its rest shape: drawn where the net is', hem[2] > 0.9 && isRed(seen), { z: hem[2], r: seen[0], g: seen[1], b: seen[2] });
  check('blown out of its rest shape: casts its shadow', luma(shaded) >= 0 && luma(shaded) < 0.6 * luma(bare), { shaded: luma(shaded), bare: luma(bare) });
  scene.destroy();
}

/** A hanging sheet under a sun from one side, seen from both. */
async function faces(engine: Engine): Promise<void> {
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  for (const sun of [-1, 1]) {
    const scene = await stage(engine, [0, -0.3, sun]);
    const world = createClothWorld();
    const cloth = world.add({ ...sheet, position: [0, 1.5, 0] });
    cloth.draw(scene, 'sheet');
    run(world, 3);
    const middle = point(cloth, 5, 6);
    lookAt(camera, 0, middle[1], 4, 0, middle[1], 0);
    const front = luma(at(draw(engine, scene, camera), camera, middle));
    lookAt(camera, 0, middle[1], -4, 0, middle[1], 0);
    const back = luma(at(draw(engine, scene, camera), camera, middle));
    const lit = sun < 0 ? front : back, unlit = sun < 0 ? back : front;
    check(`both faces: the ${sun < 0 ? 'front' : 'back'} is lit by the sun on it`, lit > 25 && lit > 1.5 * unlit, { front, back });
    scene.destroy();
  }
}

/**
 * A sheet turned about its own middle: its object stays put, so only the joints of this frame and the last can say
 * how each pixel moved. Motion blur shows the velocities; temporal antialiasing must leave no trail.
 */
async function motion(engine: Engine): Promise<void> {
  engine.post.taa = true;
  const scene = await stage(engine, [0, -0.3, -1], { screen: [...motionBlur({ shutter: 1 })] });
  const world = createClothWorld({ gravity: [0, 0, 0] });
  const cloth = world.add({ ...sheet, pins: [], position: [0, 0.75, 0], fabric: { ...fabrics.cotton, drag: 0 } });
  cloth.draw(scene, 'sheet');
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  // The frame's origin is on the top edge: turn it about the middle of the sheet.
  const turn = (angle: number): void => {
    const h = angle / 2, s = Math.sin(angle), c = Math.cos(angle);
    cloth.teleport([-0.75 * s, 0.75 * c, 0], [0, 0, Math.sin(h), Math.cos(h)]);
  };
  let angle = 0;
  turn(angle);
  world.write();
  draw(engine, scene, camera, 16);
  let blurred = readCanvas(canvas);
  for (let i = 0; i < 8; i++) {
    turn(angle += 0.1);
    world.write();
    blurred = draw(engine, scene, camera, 1);
  }
  // The same pose standing still.
  const still = draw(engine, scene, camera, 24);
  const moved = diffImages(blurred, still, width, 12).pixels;
  check('turning joints give velocities', moved > 600, { moved });
  // Red further from the sheet's outline than a blur of one step reaches would be left over from earlier frames.
  const s = Math.sin(angle), c = Math.cos(angle);
  let trail = 0, body = 0;
  const eye = pixel(camera, [0, 0, 0])!, unit = (pixel(camera, [1, 0, 0])![0] - eye[0]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!redAt(blurred, (y * width + x) * 4)) continue;
    body++;
    const wx = (x + 0.5 - eye[0]) / unit, wy = -(y + 0.5 - eye[1]) / unit;
    if (Math.abs(c * wx + s * wy) > 1 + 0.15 || Math.abs(-s * wx + c * wy) > 0.75 + 0.15) trail++;
  }
  check('no trail behind the turning sheet', body > 2000 && trail <= 20, { trail, body });
  engine.post.taa = false;
  scene.destroy();
}

/** A capsule walks into a curtain: the picture gives way, no point ends inside; inactive, it keeps its picture. */
async function push(engine: Engine): Promise<void> {
  const scene = await stage(engine, [-0.4, -1, -0.7]);
  const world = createClothWorld();
  const cloth = world.add({ ...sheet, position: [0, 1.5, 0] });
  cloth.draw(scene, 'sheet');
  run(world, 3);
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 3.5, 0.8, 1.5, 0, 0.7, 0);
  const before = draw(engine, scene, camera);
  const ball = world.addCapsule([0, 0.5, -1.5], [0, 0.5, -1.5], 0.35);
  let z = -1.5;
  for (let i = 0; i < 90; i++) {
    z = Math.min(0.1, z + 0.03);
    ball.set(0, 0.5, z);
    world.fixedStep();
  }
  world.write();
  let nearest = Infinity;
  for (let o = 0; o < cloth.positions.length; o += 3) {
    nearest = Math.min(nearest, Math.hypot(cloth.positions[o], cloth.positions[o + 1] - 0.5, cloth.positions[o + 2] - z));
  }
  const pushed = draw(engine, scene, camera);
  const changed = diffImages(before, pushed, width, 20).pixels;
  check('a capsule pushes it and no point ends inside', nearest >= 0.35 && changed > 500, { nearest, changed });
  cloth.running = false;
  const frozen = Array.from(cloth.positions);
  ball.teleport(0, 0.5, -3);
  const start = performance.now();
  for (let i = 0; i < 600; i++) {
    world.fixedStep();
    world.write();
  }
  const cost = (performance.now() - start) / 600;
  const inactive = diffImages(pushed, draw(engine, scene, camera), width, 2).pixels;
  cloth.running = true;
  world.write();
  const back = diffImages(pushed, draw(engine, scene, camera), width, 20).pixels;
  const same = frozen.every((v, i) => v === cloth.positions[i]);
  check('inactive: nothing moves and it does not jump back', same && inactive === 0 && back < 100 && cost < 0.05,
    { same, inactive, back, costMs: cost });
  scene.destroy();
}

/** Two runs with one seed give one picture. */
async function seeded(engine: Engine): Promise<void> {
  const scene = await stage(engine, [-0.4, -1, -0.7]);
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 2, 1, 3.5, 0, 0.7, 0);
  const shot = (seed: number): Uint8ClampedArray => {
    const world = createClothWorld({ wind: [1, 0, 4], gust: 1, seed });
    const cloth = world.add({ ...sheet, position: [0, 1.5, 0] });
    cloth.draw(scene, 'sheet');
    run(world, 2);
    const pixels = draw(engine, scene, camera);
    cloth.remove();
    return pixels;
  };
  const first = shot(5), again = shot(5), other = shot(6);
  const same = diffImages(first, again, width, 0).pixels, differs = diffImages(first, other, width, 20).pixels;
  check('one seed, one picture', same === 0 && differs > 100, { same, differs });
  scene.destroy();
}

/** The picture: two curtains in a draught, one with a ball walking into it, and a flag between them. */
async function room(engine: Engine): Promise<void> {
  const scene = await stage(engine, [-0.4, -1, -0.7]);
  const world = createClothWorld({ wind: [1.5, 0, 3], gust: 0.8 });
  const red = world.add({ ...sheet, position: [-1.3, 1.2, 0] });
  const blue = world.add({ ...sheet, position: [1.3, 1.2, 0], quaternion: [0, -0.13, 0, 0.99] });
  const flag = world.add({ ...sheet, position: [0, 2.6, -3.5], pins: Array.from({ length: 12 }, (_, r) => r * 12), fabric: { ...fabrics.cotton, drag: 5 } });
  red.draw(scene, 'sheet');
  blue.draw(scene, 'blue');
  flag.draw(scene, 'sheet');
  const ball = world.addCapsule([1.3, 0.4, -2], [1.3, 0.4, -2], 0.45);
  for (let i = 0; i < 240; i++) {
    ball.set(1.3, 0.4, Math.min(0.15, -2 + i / 60));
    world.fixedStep();
  }
  world.write();
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, -1.2, 1.6, 4.6, 0.1, 0.7, 0);
  const pixels = draw(engine, scene, camera);
  let reds = 0, blues = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (redAt(pixels, i)) reds++;
    if (pixels[i + 2] > 40 && pixels[i + 2] > 1.8 * pixels[i]) blues++;
  }
  const stats = engine.stats;
  check('the cloths are drawn', reds > 2000 && blues > 1000, { reds, blues });
  check('no error and nothing compiled after loading', stats.gpuErrors === 0 && stats.lateCompiles === 0,
    { gpuErrors: stats.gpuErrors, lateCompiles: stats.lateCompiles });
  // It stays in motion for whoever looks.
  engine.start(scene, camera, dt => {
    world.step(dt);
    world.write();
    harness.frame++;
  });
}

try {
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { autoExposure: false, dither: 0, vignette: 0, grain: 0, bloom: 0 });
  await rest(engine);
  await blown(engine);
  await faces(engine);
  await motion(engine);
  await push(engine);
  await seeded(engine);
  await room(engine);
  harness.stats.checks = checks;
  harness.stats.backend = backend;
  finishChecks();
} catch (error) {
  fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
}
