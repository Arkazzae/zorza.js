// Checks the frame debugger and the memory inspector of zorzajs/devtools on a real GPU: planted draws and batch breaks,
// the draw count against the engine's, a capture's pixels against the colour that was given, the byte cap, a view list,
// attaching twice, and a texture that is held and then released. ?backend=webgl2, ?overlay=0.
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { buildMesh, sphere } from '../../src/asset/geometry.ts';
import {
  createFrameDebugger, createTrace, diffMemory, inspectMemory, openOverlay, type CapturedAttachment, type FrameDraw,
  type FrameRecording,
} from '../../src/devtools/index.ts';
import { check, checks, cpuContext, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

/** What each planted draw is, stated here and not read back from the engine. */
const PLANTED: Record<string, { instances: number; pipeline: string; textures: string; page: number }> = {
  'ball red': { instances: 3, pipeline: 'opaque', textures: 'paint', page: 16 },
  'ball blue': { instances: 2, pipeline: 'opaque', textures: 'ink', page: 16 },
  'gem red': { instances: 1, pipeline: 'opaque', textures: 'paint', page: 16 },
  'wide red': { instances: 1, pipeline: 'opaque', textures: 'paint', page: 32 },
  'ghost mist': { instances: 1, pipeline: 'blend', textures: '', page: 16 },
};

/** The linear colour of the unlit wall: the scene's colour target must hold exactly this. */
const WALL: [number, number, number] = [0.25, 0.5, 0.75];

function mesh(name: string, segments: number, material: number) {
  const shape = sphere(0.7, segments, segments);
  return buildMesh({ name, positions: shape.positions, normals: shape.normals, uvs: shape.uvs, indices: shape.indices, material });
}

async function picture(color: string): Promise<ImageBitmap> {
  const canvas = new OffscreenCanvas(8, 8), g = cpuContext(canvas);
  g.fillStyle = color;
  g.fillRect(0, 0, 8, 8);
  return createImageBitmap(canvas);
}

async function content(): Promise<SceneContent> {
  const gem = mesh('gem', 6, 0), wide = mesh('wide', 8, 0);
  const short = new Uint16Array(wide.indices.buffer, wide.indices.byteOffset, wide.indices.byteLength / 2);
  return {
    meshes: [
      mesh('ball', 12, 0), gem,
      // The same kind of geometry with 32-bit indices: it lives in the other index buffer.
      { ...wide, indexFormat: 'uint32', indices: new Uint8Array(new Uint32Array(short).buffer) },
      mesh('ghost', 10, 2),
    ],
    textures: [
      { name: 'paint', usage: 'color', colorSpace: 'srgb', image: await picture('#e06040') },
      { name: 'ink', usage: 'color', colorSpace: 'srgb', image: await picture('#4060e0') },
    ],
    materials: [
      { name: 'red', colorTexture: 0 }, { name: 'blue', colorTexture: 1 }, { name: 'mist', alphaMode: 'blend', alpha: 0.5 },
    ] as unknown as SceneContent['materials'],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3 }] as unknown as SceneContent['lights'],
  };
}

function plant(scene: Scene): void {
  for (let i = 0; i < 3; i++) scene.add('ball', { position: [i * 1.6 - 5, 1, 0] });
  for (let i = 0; i < 2; i++) scene.add('ball', { position: [i * 1.6 + 1, 1, 0], material: 'blue' });
  scene.add('gem', { position: [-2, -1.5, 0] });
  scene.add('wide', { position: [2, -1.5, 0] });
  scene.add('ghost', { position: [0, -1.5, 2] });
}

const mainDraws = (r: FrameRecording): FrameDraw[] => r.passes.filter(p => p.main).flatMap(p => p.draws);
const nameOf = (d: FrameDraw): string => `${d.object?.mesh} ${d.object?.materials.join('+')}`;

/** Why two planted draws cannot be one, from PLANTED alone. */
function reason(a: FrameDraw, b: FrameDraw): string {
  const x = PLANTED[nameOf(a)], y = PLANTED[nameOf(b)];
  if (x === undefined || y === undefined) return 'unplanted';
  if (x.pipeline !== y.pipeline) return 'pipeline';
  if (x.textures !== y.textures) return 'textureSet';
  return x.page !== y.page ? 'geometryPage' : 'geometry';
}

/** One channel of an unsigned small float of `bits` mantissa bits and 5 exponent bits (rg11b10ufloat). */
function small(value: number, bits: number): number {
  const exponent = value >>> bits, mantissa = value & ((1 << bits) - 1), scale = 1 << bits;
  return exponent === 0 ? mantissa / scale / 16384 : (1 + mantissa / scale) * 2 ** (exponent - 15);
}

/** The red, green and blue of the pixel in the middle of a captured float attachment, or null for another format. */
function middle(image: CapturedAttachment): number[] | null {
  const at = (Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) * image.bytesPerPixel;
  const view = new DataView(image.data.buffer, image.data.byteOffset + at, image.bytesPerPixel);
  if (image.format === 'rgba32float') return [0, 4, 8].map(o => view.getFloat32(o, true));
  if (image.format === 'rg11b10ufloat') {
    const word = view.getUint32(0, true);
    return [small(word & 0x7ff, 6), small((word >>> 11) & 0x7ff, 6), small(word >>> 22, 5)];
  }
  if (image.format === 'rgba16float') {
    return [0, 2, 4].map((o) => {
      const half = view.getUint16(o, true), exponent = (half >> 10) & 31, mantissa = half & 1023;
      return (half & 0x8000 ? -1 : 1) * (exponent === 0 ? mantissa * 2 ** -24 : (1 + mantissa / 1024) * 2 ** (exponent - 15));
    });
  }
  return null;
}

async function planted(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const methods = () => [engine.frame, engine.frameViews, engine.start];
  const before = methods();
  for (let i = 0; i < 2; i++) createFrameDebugger(engine, { attachments: true }).detach();
  check('attaching and detaching twice restores the engine', methods().every((m, i) => m === before[i]), {});

  const debug = createFrameDebugger(engine, { attachments: true });
  const camera = engine.createCamera({ position: [0, 0, 14], target: [0, 0, 0] });
  const scene = await engine.createScene(await content(), { dynamicCapacity: 16 });
  plant(scene);
  const draw = async () => { engine.frame(scene, camera, await raf()); };
  for (let i = 0; i < 4; i++) await draw();

  const now = await raf();
  const { recording } = debug.capture(() => engine.frame(scene, camera, now));
  const draws = mainDraws(recording);
  check('the planted draws are listed', JSON.stringify(draws.map(nameOf).sort()) === JSON.stringify(Object.keys(PLANTED).sort())
    && draws.every(d => d.instanceCount === PLANTED[nameOf(d)]?.instances), { draws: draws.map(d => `${nameOf(d)} x${d.instanceCount}`).join(', ') });
  check('each batch break is the planted one', draws.slice(1).every((d, i) => d.batchBreak === reason(draws[i], d)),
    { breaks: draws.map(d => d.batchBreak ?? '-').join(' ') });
  check('the count is the engine\'s', recording.totals.sceneDraws === engine.stats.drawCalls && recording.totals.engineDrawCalls === engine.stats.drawCalls
    && recording.totals.complete, { recorded: recording.totals.sceneDraws, engine: engine.stats.drawCalls });
  const bound = draws.filter(d => d.bindings.some(b => b.entries?.some(e => e.label === 'paint' && e.width === 8))).map(nameOf);
  check('the red draws name their texture', ['ball red', 'gem red', 'wide red'].every(n => bound.includes(n)) && !bound.includes('ball blue'),
    { draws: bound.join(', ') });
  check('the record is plain JSON', JSON.stringify(JSON.parse(JSON.stringify(recording))) === JSON.stringify(recording),
    { bytes: JSON.stringify(recording).length });
  harness.stats.passes = recording.passes.map(p => `${p.label || p.type}:${p.draws.length}`).join(' ');
  harness.stats.unavailable = [...new Set([...recording.unavailable, ...recording.passes.flatMap(p => p.unavailable), ...draws.flatMap(d => d.unavailable)])];

  if (params.get('overlay') !== '0') {
    const panel = await openOverlay(createTrace(), { frames: debug });
    [...panel.element.querySelectorAll('button')].find(b => b.textContent === 'Record frame')!.click();
    await draw();
    await raf();
    check('the overlay shows the recorded frame', panel.element.textContent!.includes('ball') && panel.element.textContent!.includes('not batched'), {});
    if (params.get('overlay') !== '1') panel.destroy();
  }

  await capture(engine, debug, camera, draw);
  await viewList(engine, debug, scene, canvas);
  debug.detach();
  check('detaching restores the engine', methods().every((m, i) => m === before[i]), {});
  scene.destroy();
}

/** A wall of one unlit colour: the scene's colour target holds it, and the cap refuses with the size. */
async function capture(engine: Engine, debug: ReturnType<typeof createFrameDebugger>, camera: ReturnType<Engine['createCamera']>, draw: () => Promise<void>): Promise<void> {
  const wall = await engine.createScene({
    meshes: [buildMesh({
      name: 'wall', positions: new Float32Array([-30, -30, 0, 30, -30, 0, 30, 30, 0, -30, 30, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    })],
    materials: [{ name: 'flat', unlit: true, color: WALL }] as unknown as SceneContent['materials'],
    statics: [{ mesh: 0 }],
  });
  const shoot = async (maxBytes?: number) => {
    const now = await raf();
    return debug.capture(() => engine.frame(wall, camera, now), { attachments: maxBytes === undefined ? {} : { maxBytes } });
  };
  for (let i = 0; i < 3; i++) engine.frame(wall, camera, await raf());
  const got = await shoot();
  const images = await got.attachments;
  harness.stats.captured = images.map(i => `${got.recording.passes[i.pass].label}/${i.slot} ${i.format} ${i.width}x${i.height}`);
  const colours = images.filter(i => i.slot === 'color0').map(middle).filter(c => c !== null);
  const near = (c: number[]) => c.every((v, i) => Math.abs(v - WALL[i]) <= WALL[i] / 32);
  check('a captured colour target holds the colour given', colours.some(near), { pixels: JSON.stringify(colours) });
  const bytes = images.reduce((n, i) => n + i.height * (backend === 'webgpu' ? Math.ceil(i.width * i.bytesPerPixel / 256) * 256 : i.width * i.bytesPerPixel), 0);
  const refused = await (await shoot(bytes - 1)).attachments.then(() => '', (e: Error) => e.message);
  check('over the cap the capture refuses with the size', refused.includes(`need ${bytes} bytes`), { bytes, refused: refused.slice(0, 120) });
  const allowed = await (await shoot(bytes)).attachments;
  check('at the cap it copies', allowed.length === images.length, { images: allowed.length });
  await draw();
  wall.destroy();
}

async function viewList(engine: Engine, debug: ReturnType<typeof createFrameDebugger>, scene: Scene, canvas: HTMLCanvasElement): Promise<void> {
  const half = canvas.width / 2;
  const cameras = [engine.createCamera({ position: [0, 0, 14], target: [0, 0, 0] }), engine.createCamera({ position: [3, 2, 14], target: [0, 0, 0] })];
  const views = await engine.prepareViews(scene, cameras.map((camera, i) => ({ camera, rect: { x: i * half, y: 0, width: half, height: canvas.height } })));
  const trace = createTrace();
  const { attach } = await import('../../src/devtools/index.ts');
  const attachment = attach(engine, trace);
  for (let i = 0; i < 30; i++) engine.frameViews(scene, views, await raf());
  const now = await raf();
  const { recording } = debug.capture(() => engine.frameViews(scene, views, now));
  const per = [0, 1].map(v => mainDraws(recording).filter((_, i) => recording.passes.filter(p => p.main).flatMap(p => p.draws.map(() => p.view))[i] === v).length);
  check('a view list gives each view its draws', per[0] === 5 && per[1] === 5 && recording.totals.sceneDraws === engine.stats.drawCalls,
    { perView: per.join(' '), engine: engine.stats.drawCalls });
  const timed = trace.frames().filter(r => r.gpuMs !== null);
  // WebGPU with timestamps must time the views. WebGL 2 times them where its disjoint-timer extension exists.
  const required = backend === 'webgpu' && engine.stats.timestampQuery;
  check('each prepared view has its own GPU span, or none has one', required || timed.length > 0
    ? [0, 1].every(v => timed.filter(r => r.view === v && r.gpuMs! > 0).length > 10) : true,
    { view0: timed.filter(r => r.view === 0).length, view1: timed.filter(r => r.view === 1).length, required });
  attachment.detach();
}

async function memory(engine: Engine): Promise<void> {
  const inspector = inspectMemory();
  try {
    const debug = createFrameDebugger(engine);
    const camera = engine.createCamera({ position: [0, 0, 14], target: [0, 0, 0] });
    const paint = () => inspector.snapshot().resources.filter(r => r.label === 'paint');
    const cycles: number[] = [], retained: number[] = [];
    let before = inspector.snapshot();
    for (let cycle = 0; cycle < 3; cycle++) {
      const scene = await engine.createScene(await content(), { dynamicCapacity: 16 });
      plant(scene);
      engine.frame(scene, camera, await raf());
      const now = await raf();
      debug.capture(() => engine.frame(scene, camera, now));
      const held = paint();
      if (cycle === 0) {
        check('a held texture is named with its owner and last use', held.length === 1 && held[0].owner.startsWith('scene')
          && held[0].lastUsedFrame === engine.stats.frame, { owner: held[0]?.owner ?? '', format: held[0]?.format ?? '', used: held[0]?.lastUsedFrame ?? -1 });
      }
      scene.destroy();
      check(`cycle ${cycle + 1}: the released texture is gone`, paint().length === 0, { left: paint().length });
      const after = inspector.snapshot();
      cycles.push(after.trackedBytes);
      retained.push(diffMemory(before, after).retainedBytes);
      before = after;
    }
    // The first cycle may create what the engine keeps; the later ones must not grow.
    check('tracked bytes stop growing', cycles[1] === cycles[2] && retained[2] === 0, { bytes: cycles.join(' '), retained: retained.join(' ') });
    debug.detach();
  } finally {
    inspector.stop();
  }
}

async function run(): Promise<void> {
  // The inspector sees what is made after it is on, so the memory cycles come first, on an engine of their own.
  const canvas = document.querySelector('canvas')!;
  const inspector = inspectMemory();
  const first = await createEngine(canvas, { tier: 'medium', backend, onError: fail });
  await memory(first);
  first.destroy();
  inspector.stop();
  const shown = document.createElement('canvas');
  shown.className = 'scene';
  shown.width = canvas.width;
  shown.height = canvas.height;
  canvas.replaceWith(shown);
  const engine = await createEngine(shown, { tier: 'medium', backend, timestamps: true, onError: fail });
  await planted(engine, shown);
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  document.getElementById('status')!.textContent = `${engine.backend}  ·  ${checks.filter(c => c.pass).length}/${checks.length} checks`;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
