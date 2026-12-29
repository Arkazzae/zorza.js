// The town seen from far, drawn three ways: the source buildings (the silhouette reference), each building's coarse cut,
// and one proxy a district, with cuts at the same error. ?mode=individual|proxy is the one that is timed.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MeshDesc, type Scene } from '../../src/engine.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { BUILDINGS, building, coarseCut, district, DISTRICTS, place } from './town.ts';

const flags = new URLSearchParams(location.search);
const backend = flags.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const mode = flags.get('mode') === 'proxy' ? 'proxy' : 'individual';
const W = 1920, H = 1080, FOV = 1, FRAMES = Number(flags.get('frames') ?? 240);
/** The nearest building stands this far; one pixel there is the error both cuts are built to. */
const NEAREST = Number(flags.get('distance') ?? 500);
const ERROR = NEAREST / (H / (2 * Math.tan(FOV / 2)));

interface Town {
  readonly meshes: MeshDesc[];
  readonly statics: { mesh: number; position: [number, number, number] }[];
  readonly triangles: number;
  /** Vertex and index bytes of every mesh. */
  readonly bytes: number;
}

const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

async function run(): Promise<void> {
  const sources = Array.from({ length: DISTRICTS }, (_, d) => Array.from({ length: BUILDINGS }, (_, b) => building(d * BUILDINGS + b + 1)));
  const each = (): Town => {
    const meshes: MeshDesc[] = [], statics: Town['statics'] = [];
    let triangles = 0, bytes = 0;
    sources.forEach((list, d) => list.forEach((g, b) => {
      const cut = coarseCut(`b${d}-${b}`, g, ERROR);
      statics.push({ mesh: meshes.length, position: place(d, b) });
      meshes.push(cut.mesh);
      triangles += cut.triangles;
      bytes += cut.bytes;
    }));
    return { meshes, statics, triangles, bytes };
  };
  const proxies = (): Town => {
    const meshes: MeshDesc[] = [], statics: Town['statics'] = [];
    let triangles = 0, bytes = 0;
    sources.forEach((list, d) => {
      const cut = coarseCut(`district${d}`, district(d, list), ERROR);
      statics.push({ mesh: meshes.length, position: [0, 0, 0] });
      meshes.push(cut.mesh);
      triangles += cut.triangles;
      bytes += cut.bytes;
    });
    return { meshes, statics, triangles, bytes };
  };
  const source = (): Town => {
    const meshes: MeshDesc[] = [], statics: Town['statics'] = [];
    let triangles = 0, bytes = 0;
    sources.forEach((list, d) => list.forEach((g, b) => {
      const mesh = buildMesh({ name: `b${d}-${b}`, ...g });
      statics.push({ mesh: meshes.length, position: place(d, b) });
      meshes.push(mesh);
      triangles += g.indices.length / 3;
      bytes += mesh.vertices.length + mesh.indices.length;
    }));
    return { meshes, statics, triangles, bytes };
  };
  const started = performance.now(), individual = each(), cutAt = performance.now(), proxy = proxies();
  const buildMs = { individual: Math.round(cutAt - started), proxy: Math.round(performance.now() - cutAt) };
  const towns = { source: source(), individual, proxy };

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', msaa: 1, timestamps: true });
  if (engine.backend !== backend) throw new Error('Asked for ' + backend + ', got ' + engine.backend);
  Object.assign(engine.post, { dither: 0, bloom: 0, autoExposure: false, toneMapper: 'none' });
  const camera = engine.createCamera({ fovY: FOV, near: 1 });
  const pose = (f: number) => {
    const sway = 40 * Math.sin(f * 0.02);
    camera.position.set([sway, 180, NEAREST * 0.93]);
    camera.target.set([sway * 0.5, 0, -150]);
  };
  const open = (town: Town, unlit: boolean): Promise<Scene> => engine.createScene(
    { meshes: town.meshes, statics: town.statics, materials: [unlit ? { color: [1, 1, 1], unlit: true } : { color: [0.6, 0.6, 0.65], roughness: 0.8 }],
      lights: [{ kind: 'directional', direction: [-0.5, -0.7, -0.4], color: [1, 1, 1], intensity: 3, castShadows: false }] });

  const masks: Record<string, Uint8Array> = {};
  engine.post.directOutput = false;
  for (const name of ['source', 'individual', 'proxy'] as const) {
    const scene = await open(towns[name], true);
    scene.clearColor.set([0, 0, 0]);
    pose(0);
    engine.frame(scene, camera, await raf());
    engine.frame(scene, camera, await raf());
    const px = readCanvas(canvas);
    masks[name] = Uint8Array.from({ length: W * H }, (_, p) => +(px[4 * p] > 127));
    scene.destroy();
  }
  // Pixels that differ, and those of them farther than two pixels from the source silhouette.
  const compare = (mask: Uint8Array) => {
    let differing = 0, off = 0;
    const a = masks.source;
    for (let p = 0; p < a.length; p++) {
      if (a[p] === mask[p]) continue;
      differing++;
      const x = p % W, y = (p / W) | 0;
      let edge = false;
      for (let j = -2; j <= 2 && !edge; j++) {
        for (let i = -2; i <= 2 && !edge; i++) {
          const u = x + i, v = y + j;
          edge = u >= 0 && v >= 0 && u < W && v < H && a[v * W + u] !== a[p];
        }
      }
      if (!edge) off++;
    }
    return { differing, off };
  };
  const silhouette = { individual: compare(masks.individual), proxy: compare(masks.proxy) };

  const scene = await open(towns[mode], false);
  const cpu: number[] = [], gpu: number[] = [];
  let draws = 0, sampled = 0;
  for (let f = -30; f < FRAMES; f++) {
    pose(Math.max(0, f));
    engine.frame(scene, camera, await raf());
    const s = engine.stats;
    if (s.gpuErrors) throw new Error('GPU error');
    harness.frame++;
    if (f < 0) continue;
    cpu.push(s.cpuMs.total);
    draws = s.drawCalls;
    const frame = s.gpuSampleFrame ?? 0;
    if (frame > sampled) { sampled = frame; gpu.push(s.gpuMs.total); }
  }
  const median = (list: number[]) => list.length ? +list.sort((a, b) => a - b)[list.length >> 1].toFixed(3) : null;
  const summary = (name: 'source' | 'individual' | 'proxy') => ({ triangles: towns[name].triangles, meshes: towns[name].meshes.length,
    geometryBytes: towns[name].bytes });
  Object.assign(harness.stats, { backend, mode, error: +ERROR.toFixed(3), distance: NEAREST, buildMs, silhouette,
    source: summary('source'), individual: summary('individual'), proxy: summary('proxy'),
    timed: { frames: cpu.length, cpuMs: median(cpu), gpuMs: median(gpu), gpuSamples: gpu.length, draws, bufferBytes: engine.stats.bufferBytes } });
  check('both cuts keep the silhouette of the source within two pixels', silhouette.individual.off === 0 && silhouette.proxy.off === 0,
    { individualOff: silhouette.individual.off, proxyOff: silhouette.proxy.off });
  finishChecks();
  for (;;) { await raf(); harness.frame++; }
}

harness.stats.checks = checks;
run().catch(error => fail(String(error instanceof Error ? error.stack : error)));
