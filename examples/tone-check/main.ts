// GPU check of zorzajs/tone. Unlit walls of known radiance, tone mapper 'none', so a pixel is the sRGB code of that
// radiance times the exposure, or of what the film curve makes of it. Checked against numbers worked out here:
//   meter      strength 1 and centre weight 0 draw the stock meter's picture to the byte; two rooms at strength 0.32 are
//              corrected by (key / metered) ^ 0.32 within 2 %; a bright square counts more with the centre weight;
//              remove() gives the stock meter back;
//   film       the fitted ACES curve with lifted blacks over eight grey levels and three saturated colours, against its
//              twin here; a live number; enabled = false and remove() draw as without it; with a screen hook, the film
//              sits between grade and display;
// and no late compiles or errors. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/tone-check/index.html --frames 3 [--url-params backend=webgl2]

import { box, plane } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createExposureMeter, createFilmCurve } from '../../src/render/tone.ts';
import { check, diffImages, finishChecks, harness, meanLuma, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const SIZE = 320;

/** The film curve of the docs: Narkowicz's fit of the ACES curve (2015), its black lifted to `lift`. */
const FILM = `fn film(color: vec3f, p: FilmParams) -> vec3f {
  let x = color * 0.6;
  let curve = x * (2.51 * x + vec3f(0.03)) / (x * (2.43 * x + vec3f(0.59)) + vec3f(0.14));
  return vec3f(p.lift) + curve * (1.0 - p.lift);
}`;
const LIFT = 0.02;
/** The same curve on the CPU. */
const film = (c: number, lift = LIFT): number => {
  const x = c * 0.6;
  return lift + (1 - lift) * ((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
};
const srgb = (l: number): number => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.min(l, 1) ** (1 / 2.4) - 0.055);

/** Eight greys and three saturated colours, linear. */
const PATCHES: readonly (readonly [number, number, number])[] = [
  ...[0, 0.01, 0.05, 0.18, 0.5, 1, 2, 8].map(l => [l, l, l] as const),
  [1, 0.05, 0.02], [0.02, 0.8, 0.1], [0.05, 0.1, 1.5],
];

// Unlit, so a wall's radiance is its colour and nothing of the default environment lies on it.
const lit = (name: string, color: readonly number[]) => ({ name, color, unlit: true });

/** A wall of radiance `wall` over the whole view, and in its middle a square of radiance `square`, if given. */
function content(wall: number, square = 0): SceneContent {
  const back = plane(20, 20), mid = box(1.2, 1.2, 0.1);
  return {
    meshes: [
      buildMesh({ name: 'wall', positions: back.positions, normals: back.normals, uvs: back.uvs, indices: back.indices, material: 0 }),
      buildMesh({ name: 'square', positions: mid.positions, normals: mid.normals, uvs: mid.uvs, indices: mid.indices, material: 1 }),
    ],
    materials: [lit('wall', [wall, wall, wall]), lit('square', [square, square, square])], textures: [], lights: [],
    statics: [{ mesh: 0, position: [0, 0, 0] }, ...(square > 0 ? [{ mesh: 1, position: [0, 0, 0.1] }] : [])],
  } as unknown as SceneContent;
}

/** A tile of each patch, four to a row, facing the camera. */
function patches(): SceneContent {
  const tile = box(1.2, 1.2, 0.1);
  return {
    meshes: PATCHES.map((_, i) => buildMesh({ name: `tile ${i}`, positions: tile.positions, normals: tile.normals, uvs: tile.uvs, indices: tile.indices, material: i })),
    materials: PATCHES.map((c, i) => lit(`patch ${i}`, c)), textures: [], lights: [],
    statics: PATCHES.map((_, i) => ({ mesh: i, position: [(i % 4 - 1.5) * 1.4, (1 - Math.floor(i / 4)) * 1.4, 0] })),
  } as unknown as SceneContent;
}

const canvas = document.createElement('canvas');
canvas.width = canvas.height = SIZE;
canvas.style.width = canvas.style.height = `${SIZE}px`;
document.body.append(canvas);

let time = 0;

async function main(): Promise<void> {
  const said: string[] = [];
  const engine: Engine = await createEngine(canvas, { backend: BACKEND, fixedDt: 1 / 60, onError: m => { said.push(m); } });
  if (engine.backend !== BACKEND) throw new Error(`tone-check: the engine started ${engine.backend}, not ${BACKEND}`);
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  const camera = engine.createCamera({ fovY: 1, position: [0, 0, 6], target: [0, 0, 0] });
  const draw = (scene: Scene, frames: number): Uint8ClampedArray => {
    for (let i = 0; i < frames; i++) engine.frame(scene, camera, time += 16);
    return readCanvas(canvas);
  };
  /** The mean code of a patch of the wall at the left side. */
  const code = (scene: Scene, frames = 3): number => meanLuma(draw(scene, frames), SIZE, 20, SIZE / 2 - 10, 40, SIZE / 2 + 10);
  const near = (name: string, got: number, want: number, tolerance = 2): void => check(name, Math.abs(got - want) <= tolerance, { got: +got.toFixed(2), want: +want.toFixed(2) });
  const linear = (c: number): number => ((c / 255 + 0.055) / 1.055) ** 2.4;

  // Strength 1 and centre weight 0: today's picture, to the byte.
  engine.post.autoExposure = true;
  const spot = await engine.createScene(content(0.05, 1.6));
  const stock = draw(spot, 3).slice();
  const meter = await createExposureMeter(spot);
  const same = diffImages(stock, draw(spot, 3), SIZE);
  check('strength 1, centre weight 0: the stock picture to the byte', same.pixels === 0, { differing: same.pixels, maxDiff: same.maxDiff });
  const even = code(spot);
  meter.centerWeight = 1;
  // Snaps are over: the exposure walks to the new value, at 3 and 1 a second.
  const middle = code(spot, 600);
  check('the middle counts more with the centre weight', middle < even - 10, { even: +even.toFixed(2), middle: +middle.toFixed(2) });
  meter.remove();
  near('removed: the stock meter', code(spot, 600), meanLuma(stock, SIZE, 20, SIZE / 2 - 10, 40, SIZE / 2 + 10), 0.5);
  spot.destroy();

  // Two rooms: each keeps (key / metered)^0.32 of the way, read through a film that only doubles twice.
  for (const [room, radiance] of [['dark room', 0.05], ['bright room', 0.6]] as const) {
    const scene = await engine.createScene(content(radiance));
    const part = await createExposureMeter(scene, { strength: 0.32 });
    await createFilmCurve(scene, { wgsl: 'fn film(color: vec3f) -> vec3f { return color * 1.5; }' });
    const got = linear(code(scene, 600)), want = 1.5 * radiance * (0.18 / radiance) ** 0.32;
    check(`${room} at strength 0.32`, Math.abs(got / want - 1) < 0.02, { got: +got.toFixed(5), want: +want.toFixed(5) });
    part.remove();
    scene.destroy();
  }
  engine.post.autoExposure = false;

  // The film curve over the patches.
  const tiles = await engine.createScene(patches());
  const plain = draw(tiles, 3).slice();
  const curve = await createFilmCurve(tiles, { wgsl: FILM, params: { lift: 'f32' }, values: { lift: LIFT } });
  const pixel = (p: Uint8ClampedArray, i: number): number[] => {
    // The tile's centre on screen: the view is 2 · 6 · tan(0.5) metres high.
    const scale = SIZE / (2 * 6 * Math.tan(0.5));
    const x = Math.round(SIZE / 2 + (i % 4 - 1.5) * 1.4 * scale), y = Math.round(SIZE / 2 - (1 - Math.floor(i / 4)) * 1.4 * scale);
    const o = (y * SIZE + x) * 4;
    return [p[o], p[o + 1], p[o + 2]];
  };
  const compare = (name: string, image: Uint8ClampedArray, lift: number): void => {
    let worst = 0, at = '';
    PATCHES.forEach((c, i) => {
      const got = pixel(image, i), want = c.map(l => srgb(film(l, lift)));
      const d = Math.max(...got.map((g, k) => Math.abs(g - want[k])));
      if (d > worst) { worst = d; at = `${c} got ${got} want ${want.map(w => w.toFixed(1))}`; }
    });
    check(name, worst <= 1.5, { worst: +worst.toFixed(2), at, patches: PATCHES.length });
  };
  compare('film curve against its CPU twin', draw(tiles, 3), LIFT);
  curve.set('lift', 0.1);
  compare('a live number', draw(tiles, 3), 0.1);
  curve.enabled = false;
  const off = diffImages(plain, draw(tiles, 3), SIZE);
  check('disabled: as without it', off.pixels === 0, { differing: off.pixels });
  curve.enabled = true;
  compare('enabled again', draw(tiles, 3), 0.1);
  curve.remove();
  const gone = diffImages(plain, draw(tiles, 3), SIZE);
  check('removed: as without it', gone.pixels === 0, { differing: gone.pixels });
  tiles.destroy();

  // With the scene's screen hook: grade, then the film, then display.
  const hooked: SceneOptions = {
    screen: {
      name: 'halve', params: { shift: 'f32' },
      wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * 0.5; }\nfn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color + vec3f(c.params.shift); }',
    },
    screenParams: { shift: 0.1 },
  };
  const wall = await engine.createScene(content(0.05), hooked);
  near('screen hook alone', code(wall), srgb(0.025) + 25.5);
  const both = await createFilmCurve(wall, { wgsl: 'fn film(color: vec3f) -> vec3f { return color * 10.0; }' });
  near('film between grade and display', code(wall), srgb(0.25) + 25.5);
  wall.screen!.params.shift = 0;
  near('the hook\'s numbers stay live', code(wall), srgb(0.25));
  both.remove();
  near('the hook alone again', code(wall), srgb(0.025));
  wall.destroy();

  // The patches under the curve stay on screen for the screenshot.
  const last = await engine.createScene(patches());
  await createFilmCurve(last, { wgsl: FILM, params: { lift: 'f32' }, values: { lift: LIFT } });
  draw(last, 3);
  check('no late compiles', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });
  check('no errors', engine.stats.gpuErrors === 0 && said.length === 0, { gpuErrors: engine.stats.gpuErrors, said: said.slice(0, 3).join(' | ').slice(0, 300) });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
