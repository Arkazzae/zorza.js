// Scene backgrounds (zorzajs/background) on a GPU, read back. The expected colours come from the images and the
// geometry of the cameras: every source colour is 0 or 1 per channel, the output is sRGB with no tone mapping, so a
// pixel holds the source bytes.
// node tools/build.ts && node tools/gpu-pass.ts --only background-check
import { createEngine, lookAt, type Camera, type Engine, type EnvironmentImage, type SceneContent, type SceneOptions } from '../../src/index.ts';
import { createBackground, type Background, type BackgroundDesc } from '../../src/render/background.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const SIZE = 200;
type Rgb = readonly [number, number, number];
const RED: Rgb = [255, 0, 0], CYAN: Rgb = [0, 255, 255], GREEN: Rgb = [0, 255, 0], MAGENTA: Rgb = [255, 0, 255],
  BLUE: Rgb = [0, 0, 255], YELLOW: Rgb = [255, 255, 0], WHITE: Rgb = [255, 255, 255];
/** +X, −X, +Y, −Y, +Z, −Z. */
const AXES: readonly Rgb[] = [RED, CYAN, GREEN, MAGENTA, BLUE, YELLOW];
const DIRECTIONS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

function image(width: number, height: number, colour: (x: number, y: number) => Rgb): EnvironmentImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...colour(x, y), 255], (y * width + x) * 4);
  return { width, height, data };
}

const quadrants = image(64, 64, (x, y) => y < 32 ? (x < 32 ? RED : GREEN) : (x < 32 ? BLUE : WHITE));
const columns = image(128, 64, (x) => [RED, GREEN, BLUE, WHITE][x >> 5]);
/** The panorama whose texel shows the axis its direction is closest to (+X at the centre column, +Y at the top). */
const panorama = image(512, 256, (x, y) => {
  const phi = ((x + 0.5) / 512 - 0.5) * 2 * Math.PI, theta = (y + 0.5) / 256 * Math.PI;
  const d = [Math.sin(theta) * Math.cos(phi), Math.cos(theta), Math.sin(theta) * Math.sin(phi)];
  const axis = [0, 1, 2].reduce((a, b) => Math.abs(d[b]) > Math.abs(d[a]) ? b : a);
  return AXES[axis * 2 + (d[axis] < 0 ? 1 : 0)];
});
const cube = { faces: AXES.map((c) => image(4, 4, () => c)) as unknown as [EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage] };

const quad = (name: string, x0: number, y0: number, x1: number, y1: number, z: number, material: number) =>
  buildMesh({ name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], indices: [0, 1, 2, 0, 2, 3], material });
/** Nothing in view: a triangle far below. */
const nothing: SceneContent = { meshes: [quad('far', -1, -1001, 1, -1000, 0, 0)], materials: [{ name: 'm', unlit: true }], statics: [{ mesh: 0 }] };
/** An opaque red quad on the right and a half-clear white one on the left, three metres ahead. */
const occluders: SceneContent = {
  meshes: [quad('solid', 0.3, -0.4, 1.1, 0.4, -3, 0), quad('glass', -1.1, -0.4, -0.3, 0.4, -3, 1)],
  materials: [{ name: 'solid', unlit: true, color: [1, 0, 0] }, { name: 'clear', unlit: true, color: [1, 1, 1], alpha: 0.5, alphaMode: 'blend' }],
  statics: [{ mesh: 0 }, { mesh: 1 }],
};

const canvas = document.createElement('canvas');
const at = (p: Uint8ClampedArray, x: number, y: number): number[] => [...p.subarray((y * canvas.width + x) * 4, (y * canvas.width + x) * 4 + 3)];
const near = (a: number[], b: Rgb | readonly number[], tolerance = 2): boolean => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
const srgb = (x: number): number => Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));

function look(camera: Camera, axis: number): void {
  const d = DIRECTIONS[axis];
  camera.up[0] = 0; camera.up[1] = Math.abs(d[1]) > 0 ? 0 : 1; camera.up[2] = Math.abs(d[1]) > 0 ? 1 : 0;
  lookAt(camera, 0, 0, 0, d[0], d[1], d[2]);
}

/** A scene with its background, which goes with the scene. */
async function withBackground(engine: Engine, content: SceneContent, background: BackgroundDesc, options?: SceneOptions) {
  const scene = await engine.createScene(content, options);
  const sky: Background = await createBackground(scene, background);
  return Object.assign(scene, { sky });
}

async function run(engine: Engine): Promise<void> {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  let time = 0;
  const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;
  const draw = (scene: Parameters<Engine['frame']>[0], from: Camera = camera): Uint8ClampedArray => {
    engine.frame(scene, from, time += 16);
    return readCanvas(canvas);
  };
  const corners = (p: Uint8ClampedArray): number[][] => [at(p, 50, 50), at(p, 150, 50), at(p, 50, 150), at(p, 150, 150)];

  // A screen image: its quadrants in the view's quadrants, then the three fits of a two-to-one image in a square view.
  const flat = await withBackground(engine, nothing, { image: quadrants });
  let p = draw(flat);
  check('image quadrants', corners(p).every((c, i) => near(c, [RED, GREEN, BLUE, WHITE][i])) && clean(), { got: corners(p).join(' | ') });
  flat.sky.set({ image: columns });
  const row = (y = 100): number[][] => { p = draw(flat); return [20, 80, 120, 180].map((x) => at(p, x, y)); };
  let got = row();
  check('cover crops the sides', [GREEN, GREEN, BLUE, BLUE].every((c, i) => near(got[i], c)), { got: got.join(' | ') });
  flat.sky.fit = 'stretch';
  got = row();
  check('stretch shows all', [RED, GREEN, BLUE, WHITE].every((c, i) => near(got[i], c)), { got: got.join(' | ') });
  flat.sky.fit = 'contain';
  flat.clearColor[0] = 0; flat.clearColor[1] = 0; flat.clearColor[2] = 1;
  got = row();
  const bar = at(p, 100, 20);
  check('contain keeps bars of the clear colour', [RED, GREEN, BLUE, WHITE].every((c, i) => near(got[i], c)) && near(bar, BLUE), { got: got.join(' | '), bar: bar.join() });
  flat.sky.fit = 'cover';
  flat.sky.set({ image: image(8, 8, () => WHITE) });
  flat.sky.intensity = 0.5;
  p = draw(flat);
  check('live image and intensity', near(at(p, 100, 100), [srgb(0.5), srgb(0.5), srgb(0.5)]) && clean(), { got: at(p, 100, 100).join(), want: srgb(0.5), late: engine.stats.lateCompiles });

  // A sky seen along the six axes, as a panorama and as a cube, replaced live.
  flat.sky.intensity = 1;
  for (const [name, sky] of [['panorama', panorama], ['cube', cube]] as const) {
    flat.sky.set({ sky });
    const seen = DIRECTIONS.map((_, axis) => { look(camera, axis); return at(draw(flat), 100, 100); });
    check(`${name} along six axes`, seen.every((c, i) => near(c, AXES[i])) && clean(), { got: seen.join(' | ') });
  }
  // A quarter turn carries +X to −Z.
  flat.sky.rotation = Math.PI / 2;
  look(camera, 5);
  got = [at(draw(flat), 100, 100)];
  check('rotation', near(got[0], RED), { got: got.join() });
  flat.sky.rotation = 0;
  // An orthographic camera's rays are parallel: the whole view shows its forward direction.
  const ortho = engine.createCamera({ projection: 'orthographic', height: 2 });
  look(ortho, 0);
  p = draw(flat, ortho);
  check('orthographic', corners(p).every((c) => near(c, RED)), { got: corners(p).join(' | ') });
  // The same view direction far from the origin shows the same sky: bars one degree wide, which a direction computed
  // from world positions in f32 cannot hold 20 km out.
  flat.sky.set({ sky: image(720, 360, (x) => (x >> 1) % 2 ? WHITE : [0, 0, 0]) });
  const narrow = engine.createCamera({ fovY: 0.35 });
  const from = (x: number, z: number): Uint8ClampedArray => { lookAt(narrow, x, 0, z, x + 0.6, 0, z - 0.8); return draw(flat, narrow); };
  const home = from(0, 0);
  const moved = [[1000, 700], [20000, 14000]].map(([x, z]) => diffImages(home, from(x, z), SIZE, 40).pixels);
  check('sky far from the origin', moved.every((n) => n <= 16) && clean(), { differing: moved.join() });

  flat.destroy();

  // A hook: the direction as colour, scaled by a parameter.
  const hooked = await withBackground(engine, nothing, { hook: {
    name: 'axes', wgsl: 'fn background(c: BackgroundHookIn) -> vec3f { return c.dir * c.params.gain * 0.5 + vec3f(0.5); }', params: { gain: 'f32' },
  }, params: { gain: 1 } });
  look(camera, 0);
  got = [at(draw(hooked), 100, 100)];
  hooked.sky.setParam('gain', 0);
  got.push(at(draw(hooked), 100, 100));
  check('hook and parameter', near(got[0], [255, srgb(0.5), srgb(0.5)], 3) && near(got[1], [srgb(0.5), srgb(0.5), srgb(0.5)], 3) && clean(), { got: got.join(' | ') });
  hooked.destroy();

  // In front of the background: an opaque surface covers it, a blended one mixes with it.
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  camera.up.set([0, 1, 0]);
  const green = image(4, 4, () => GREEN);
  for (const fog of [undefined, { color: [1, 1, 1] as const, density: 0.01 }]) {
    const mixed = await withBackground(engine, occluders, { image: green }, fog ? { fog } : {});
    p = draw(mixed);
    const solid = at(p, 175, 100), blended = at(p, 25, 100), open = at(p, 100, 100);
    check(`in front of the background${fog ? ' with fog' : ''}`, near(open, GREEN) && solid[0] > 240 && solid[1] < 30
      && near(blended, [srgb(0.5), 255, srgb(0.5)], 6) && clean(), { solid: solid.join(), blended: blended.join(), open: open.join() });
    mixed.destroy();
  }
  // A dynamic thing is drawn after the background in the pass, and covers it all the same.
  const moving = await withBackground(engine, occluders, { image: green }, { keepMergedSources: true });
  moving.add('solid', { position: [-0.7, 0, 0] });
  p = draw(moving);
  check('a dynamic thing covers the background', at(p, 100, 100)[0] > 240 && at(p, 100, 100)[1] < 30 && clean(), { got: at(p, 100, 100).join() });
  moving.destroy();
  await withBackground(engine, nothing, { image: green }, { fog: { color: [1, 1, 1], density: 0.1, space: 'srgb' } })
    .then(() => check('display fog refused', false, {}), (e: unknown) => check('display fog refused', /display-space fog/.test(String(e)), { error: String(e) }));

  // Split screen and a texture view: each view's own direction and rectangle.
  const monitor: SceneContent = {
    meshes: [quad('screen', -0.5, -0.5, 0.5, 0.5, -2, 0)], textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 64 } }],
    materials: [{ name: 'screen', unlit: true, colorTexture: 0 }], statics: [{ mesh: 0, visibility: 2 }],
  };
  const split = await withBackground(engine, monitor, { sky: cube });
  const left = engine.createCamera(), right = engine.createCamera(), feed = engine.createCamera();
  look(left, 0); look(right, 1); look(feed, 4);
  let views = await engine.prepareViews(split, [
    { camera: left, rect: { x: 0, y: 0, width: 100, height: 200 } }, { camera: right, rect: { x: 100, y: 0, width: 100, height: 200 } },
  ]);
  engine.frameViews(split, views, time += 16);
  p = readCanvas(canvas);
  check('split screen', near(at(p, 50, 100), RED) && near(at(p, 150, 100), CYAN) && clean(), { left: at(p, 50, 100).join(), right: at(p, 150, 100).join() });
  views.release();
  look(right, 5);
  views = await engine.prepareViews(split, [{ camera: feed, destination: 0, mask: 1 }, { camera: right }]);
  engine.frameViews(split, views, time += 16);
  p = readCanvas(canvas);
  check('texture view', near(at(p, 100, 100), BLUE) && near(at(p, 10, 10), YELLOW) && clean(), { monitor: at(p, 100, 100).join(), around: at(p, 10, 10).join(), gpu: engine.stats.gpuErrors, late: engine.stats.lateCompiles, draws: engine.stats.drawCalls });
  engine.frameViews(split, views, time += 16);
  p = readCanvas(canvas);
  check('texture view, second frame', near(at(p, 100, 100), BLUE) && near(at(p, 10, 10), YELLOW) && clean(), { monitor: at(p, 100, 100).join(), around: at(p, 10, 10).join() });
  views.release();
  split.destroy();

  // Temporal antialiasing while the camera turns: the screen image stays, the sky follows.
  if (engine.caps.taa) {
    const stripes = image(SIZE, SIZE, (x) => (x >> 2) % 2 ? WHITE : [0, 0, 0]);
    for (const [name, desc] of [['image', { image: stripes }], ['sky', { sky: panorama }]] as const) {
      // Turned on before the scene: its creation awaits the antialiasing's code, which a frame only starts to load. Loaded
      // by a frame, it arrives whenever the browser has compiled it: after the frames below, or in the middle of the
      // byte counts at the end.
      engine.post.taa = true;
      const scene = await withBackground(engine, nothing, desc);
      const turn = (frame: number): void => lookAt(camera, 0, 0, 0, Math.cos(frame * 0.05), 0, Math.sin(frame * 0.05));
      engine.post.taa = false;
      turn(12);
      const still = draw(scene);
      engine.post.taa = true;
      for (let i = 0; i < 4; i++) { turn(0); draw(scene); }
      let moving!: Uint8ClampedArray;
      for (let i = 1; i <= 12; i++) { turn(i); moving = draw(scene); }
      const d = diffImages(still, moving, SIZE, 24);
      // The sky's colour borders differ by antialiasing only; a smeared screen image differs on every stripe edge.
      check(`taa while turning, ${name}`, d.pixels < (name === 'image' ? 40 : 800) && clean(), { ...d, history: engine.stats.taa.historyFrames });
      engine.post.taa = false;
      scene.destroy();
    }
  }

  // Removed, the scene shows its clear colour again and takes another.
  const gone = await withBackground(engine, nothing, { image: quadrants });
  draw(gone);
  gone.sky.remove();
  gone.clearColor[0] = 0; gone.clearColor[1] = 0; gone.clearColor[2] = 1;
  const cleared = at(draw(gone), 100, 100);
  const again = await createBackground(gone, { image: image(4, 4, () => RED) });
  const back = at(draw(gone), 100, 100);
  check('remove and give again', near(cleared, BLUE) && near(back, RED) && clean(), { cleared: cleared.join(), back: back.join() });
  again.remove();
  gone.destroy();

  // Creating and destroying leaves the tracked bytes where they were.
  const bytes = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
  const cycle = async (): Promise<void> => {
    for (const background of [{ sky: cube }, { image: quadrants }]) {
      const scene = await withBackground(engine, nothing, background);
      draw(scene);
      scene.sky.set({ sky: panorama });
      scene.sky.set({ sky: cube });
      draw(scene);
      scene.destroy();
    }
  };
  // The first cycles settle what the engine keeps: a readback buffer it may add once, when a frame's is still mapped.
  for (let i = 0; i < 4; i++) await cycle();
  const before = bytes();
  await cycle(); await cycle();
  check('bytes return', bytes().every((v, i) => v === before[i]), { after: bytes().join(), before: before.join() });
}

async function main(): Promise<void> {
  canvas.width = SIZE; canvas.height = SIZE;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  harness.stats.backend = engine.backend;
  await run(engine);
  engine.destroy();
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { fail(e instanceof Error ? e.stack ?? e.message : String(e)); finishChecks(); });
