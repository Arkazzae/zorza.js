// Checks the diagnostic views of zorzajs/devtools on a real GPU, on planted scenes whose answers are known: three stacked
// quads, a grid of known triangle size, five lights at one spot, textures at a known distance, a bar that moves a known
// number of pixels, a cut, a door, and three boxes rejected for three reasons. ?backend=webgl2, ?show=<kind>.
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import {
  createDiagnostics, createFrameDebugger, freezeCulling, openOverlay, createTrace, type DiagnosticImage, type DiagnosticKind,
  type DiagnosticOptions, type Diagnostics,
} from '../../src/devtools/index.ts';
import { check, checks, cpuContext, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
/** The canvas is square, the camera 8 units away with a 90 degree field of view: 16 pixels a unit on the z = 0 plane. */
const SIZE = 256, DISTANCE = 8, PIXELS = SIZE / 2 / DISTANCE;

/** A square of side `side` in the z = 0 plane, facing +z, of `cells` × `cells` cells; uv0 from 0 to 1 across it. */
function grid(name: string, side: number, cells = 1, material = 0) {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let y = 0; y <= cells; y++) {
    for (let x = 0; x <= cells; x++) {
      positions.push((x / cells - 0.5) * side, (y / cells - 0.5) * side, 0);
      normals.push(0, 0, 1);
      uvs.push(x / cells, 1 - y / cells);
    }
  }
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      const a = y * (cells + 1) + x, b = a + cells + 1;
      indices.push(a, a + 1, b + 1, a, b + 1, b);
    }
  }
  return buildMesh({ name, positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint16Array(indices), material });
}

async function picture(): Promise<ImageBitmap> {
  const canvas = new OffscreenCanvas(256, 256), g = cpuContext(canvas);
  for (let y = 0; y < 256; y += 32) for (let x = 0; x < 256; x += 32) {
    g.fillStyle = (x + y) / 32 % 2 ? '#d0d0d0' : '#404040';
    g.fillRect(x, y, 32, 32);
  }
  return createImageBitmap(canvas);
}

const content = (c: unknown): SceneContent => c as SceneContent;
/** The pixel at (x, y) from the top left. */
const at = (image: DiagnosticImage, x: number, y: number): number => image.values[y * image.width + x];
const round = (v: number): number => Math.round(v * 1000) / 1000;

async function shoot(engine: Engine, diagnostics: Diagnostics, kind: DiagnosticKind, scene: Scene, camera: ReturnType<Engine['createCamera']>,
  options?: DiagnosticOptions, before?: () => void): Promise<DiagnosticImage> {
  const view = await diagnostics.open(kind, options);
  for (let i = 0; i < 3; i++) engine.frame(scene, camera, await raf());
  const now = await raf();
  before?.();
  const images = await view.capture(() => engine.frame(scene, camera, now));
  view.close();
  return images[0];
}

async function run(): Promise<void> {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail });
  const methods = () => [engine.frame, engine.frameViews, engine.start, engine.cut];
  const before = methods();
  const diagnostics = createDiagnostics(engine);
  const camera = engine.createCamera({ position: [0, 0, DISTANCE], target: [0, 0, 0], fovY: Math.PI / 2 });
  const paint = await picture();
  const textures = [{ name: 'checks', usage: 'color', colorSpace: 'srgb', image: paint }];
  const flat = { name: 'flat', unlit: true, color: [0.5, 0.5, 0.5] };

  // Three quads of 4 units stacked in depth.
  const stack = await engine.createScene(content({ meshes: [grid('quad', 4)], materials: [flat], statics: [] }), { dynamicCapacity: 8 });
  for (const z of [-0.5, 0, 0.5]) stack.add('quad', { position: [0, 0, z] });
  const over = await shoot(engine, diagnostics, 'overdraw', stack, camera);
  check('three stacked quads give overdraw 3', at(over, 128, 128) === 3 && at(over, 4, 4) === 0 && over.width === SIZE,
    { centre: at(over, 128, 128), corner: at(over, 4, 4), width: over.width, unavailable: over.unavailable.join('; ') });
  const seen = await shoot(engine, diagnostics, 'overdraw', stack, camera, { hidden: false });
  check('without hidden fragments there are fewer', at(seen, 128, 128) >= 1 && at(seen, 128, 128) <= 3 && at(seen, 4, 4) === 0, { centre: at(seen, 128, 128) });
  stack.destroy();

  // A grid of 8 × 8 cells over 8 units: 128 triangles over 128 × 128 pixels, 1 triangle per 128 pixels.
  const mesh = await engine.createScene(content({ meshes: [grid('grid', 8, 8)], materials: [flat], statics: [{ mesh: 0 }] }));
  const density = await shoot(engine, diagnostics, 'triangleDensity', mesh, camera, { tile: 32 });
  check('the grid\'s triangles are counted exactly', density.triangles === 128, { triangles: density.triangles ?? -1 });
  // The tile [96, 128) holds the points of the cells it covers: 1/128 a pixel within the boundary vertices' share.
  const inner = at(density, 96, 96);
  check('a mesh of known triangle size gives its density', inner > 0.6 / 128 && inner < 1.6 / 128 && at(density, 8, 8) === 0,
    { inner: round(inner * 128) });
  mesh.destroy();

  // Five point lights at (4, 4), one at (-4, -4), on a wall that fills the view.
  const lamp = (x: number, y: number) => ({ kind: 'point', position: [x, y, 0.4], color: [1, 1, 1], intensity: 2, range: 1.2, layer: 0 });
  const lit = await engine.createScene(content({
    meshes: [grid('wall', 16)], materials: [{ name: 'matte', color: [0.5, 0.5, 0.5], roughness: 1 }], statics: [{ mesh: 0 }],
    lights: [...Array.from({ length: 5 }, () => lamp(4, 4)), lamp(-4, -4)],
  }), { lightCulling: 'clustered' });
  const lights = await shoot(engine, diagnostics, 'lightCount', lit, camera);
  // World (4, 4) is 64 pixels right of and above the centre.
  const spots = [at(lights, 192, 64), at(lights, 64, 192), at(lights, 128, 128)];
  check(backend === 'webgpu' ? 'five lights in one cluster give five' : 'WebGL 2 walks every local light: six everywhere',
    backend === 'webgpu' ? spots[0] === 5 && spots[1] === 1 && spots[2] === 0 : spots.every(v => v === 6), { spots: spots.join(' ') });
  lit.destroy();

  // A 256-texel texture over 64 pixels is level 2, over 128 pixels level 1.
  const textured = { name: 'textured', unlit: true, color: [1, 1, 1], colorTexture: 0 };
  const far = await engine.createScene(content({
    meshes: [grid('four', 4), grid('eight', 8), grid('plain', 4, 1, 1), grid('two maps', 4, 1, 2)], textures,
    materials: [textured, flat, { name: 'glow', color: [1, 1, 1], colorTexture: 0, emissiveTexture: 0, emissive: [1, 1, 1] }], statics: [],
  }), { dynamicCapacity: 8 });
  const four = far.add('four', { position: [0, 0, 0] });
  const level2 = await shoot(engine, diagnostics, 'mipLevel', far, camera);
  four.remove();
  const eight = far.add('eight', { position: [0, 0, 0] });
  const level1 = await shoot(engine, diagnostics, 'mipLevel', far, camera);
  eight.remove();
  check('a texture at a known distance gives the expected mip', Math.abs(at(level2, 128, 128) - 2) < 0.05 && Math.abs(at(level1, 128, 128) - 1) < 0.05
    && Number.isNaN(at(level2, 4, 4)), { quarter: round(at(level2, 128, 128)), half: round(at(level1, 128, 128)) });

  // One texture, none, and two: the static estimate of each variant.
  far.add('four', { position: [-3, 3, 0] });
  far.add('plain', { position: [3, 3, 0] });
  far.add('two maps', { position: [0, -3, 0] });
  const complexity = await shoot(engine, diagnostics, 'shaderComplexity', far, camera);
  const estimates = [at(complexity, 80, 80), at(complexity, 176, 80), at(complexity, 128, 176)];
  check('the estimate is the variant\'s texture samples', estimates.join() === '1,0,2' && (complexity.pipelines?.length ?? 0) > 0,
    { estimates: estimates.join(' '), pipelines: (complexity.pipelines ?? []).map(p => `${p.value} ${p.label.slice(0, 60)}`).join(' | ') });
  far.destroy();

  // Motion: a bar moving 0.25 units a frame is 4 pixels.
  engine.post.taa = true;
  const moving = await engine.createScene(content({ meshes: [grid('bar', 2), grid('door', 6)], materials: [flat], statics: [] }), { dynamicCapacity: 8 });
  const bar = moving.add('bar', { position: [0, 0, 0] });
  const view = await diagnostics.open('motion');
  const step = async () => {
    const now = await raf();
    bar.position.x += 0.25;
    return view.capture(() => engine.frame(moving, camera, now));
  };
  bar.position.x = -1.5;
  for (let i = 0; i < 4; i++) { bar.position.x = -1.5; engine.frame(moving, camera, await raf()); }
  const [first] = await step();
  const centre = Math.round(128 + bar.position.x * PIXELS), p = 128 * first.width + centre;
  check('a moving bar gives its velocity in pixels', Math.abs(first.vectors![p * 2] - 4) < 0.05 && Math.abs(first.vectors![p * 2 + 1]) < 0.05
    && first.history!.reset === false && first.values[8 * first.width + 8] === 0,
    { x: round(first.vectors![p * 2]), y: round(first.vectors![p * 2 + 1]), reason: first.history!.reason });
  engine.cut();
  const [cut] = await step();
  check('the first frame after a cut rejects the whole history', cut.history!.reset && cut.history!.reason === 'cut' && cut.rejected!.every(v => v === 1),
    { reason: cut.history!.reason, rejected: cut.rejected!.reduce((n, v) => n + v, 0) });
  const [kept] = await step();
  check('the frame after keeps it', !kept.history!.reset && kept.rejected![128 * kept.width + 128] === 0, { reason: kept.history!.reason });
  // A door slides away in front of the bar: its pixels move, what it uncovers is not rejected on a canvas camera.
  const door = moving.add('door', { position: [0, 0, 1] });
  for (let i = 0; i < 3; i++) engine.frame(moving, camera, await raf());
  const now = await raf();
  door.position.x = 4;
  const [opened] = await view.capture(() => engine.frame(moving, camera, now));
  const barPixel = 128 * opened.width + Math.round(128 + bar.position.x * PIXELS);
  check('the first frame through a doorway can be inspected', opened.history!.reset === false && opened.rejected![barPixel] === 0
    && Math.abs(opened.vectors![barPixel * 2]) < 0.05, { uncovered: round(opened.vectors![barPixel * 2]), rejected: opened.rejected![barPixel] });
  view.close();
  engine.post.taa = false;
  moving.destroy();

  // Behind the camera, beyond the cutoff, outside the right side.
  const boxes = await engine.createScene(content({ meshes: [grid('box', 2)], materials: [flat], statics: [] }),
    { dynamicCapacity: 8, lines: true, cutoff: { distance: { hideBeyond: 30, showWithin: 28 } } });
  for (const position of [[0, 0, 0], [0, 0, 20], [0, 0, -40], [20, 0, 0]] as const) boxes.add('box', { position });
  for (let i = 0; i < 3; i++) engine.frame(boxes, camera, await raf());
  const frozen = freezeCulling(boxes, camera);
  const reasons = frozen.items.filter(i => i.type === 'instance').map(i => i.rejection?.reason ?? 'kept');
  check('each box is rejected for its own reason', reasons.join() === 'kept,behind,distance,right', { reasons: reasons.join(' ') });
  const inspect = engine.createCamera({ position: [60, 40, 40], target: [0, 0, -10] });
  engine.frame(boxes, inspect, await raf());
  const plain = engine.stats.drawCalls;
  const remove = frozen.draw({ length: 30 });
  engine.frame(boxes, inspect, await raf());
  const drawn = engine.stats.drawCalls;
  remove();
  engine.frame(boxes, inspect, await raf());
  check('the frozen decisions are drawn and removed again', drawn > plain && engine.stats.drawCalls === plain, { plain, drawn });

  // Closed views leave the frame as it was: the same draws, and no pass of their own.
  const debug = createFrameDebugger(engine);
  const labels = async () => {
    const t = await raf();
    return debug.capture(() => engine.frame(boxes, camera, t)).recording.passes.map(q => `${q.label}:${q.draws.length}`).join(' ');
  };
  const closed = await labels(), calls = engine.stats.drawCalls;
  const open = await diagnostics.open('overdraw');
  const idle = await labels();
  open.close();
  check('a view that is open and not capturing, or closed, adds nothing', idle === closed && engine.stats.drawCalls === calls && !closed.includes('diagnostic'),
    { passes: closed, idle });
  debug.detach();

  const show = params.get('show') as DiagnosticKind | null;
  if (show !== null) {
    const panel = await openOverlay(createTrace(), { diagnostics });
    [...panel.element.querySelectorAll('button')].find(b => b.textContent === show)!.click();
    for (let i = 0; i < 20; i++) engine.frame(boxes, camera, await raf());
  } else {
    boxes.destroy();
    diagnostics.detach();
    check('detaching restores the engine', methods().every((m, i) => m === before[i]), {});
  }

  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  document.getElementById('status')!.textContent = `${engine.backend}  ·  ${checks.filter(c => c.pass).length}/${checks.length} checks`;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
