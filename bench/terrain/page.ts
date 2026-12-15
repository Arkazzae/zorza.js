import { buildMesh, createEngine, createSceneStreamTarget, createWorldStreamer, lookAt, updateCamera, type PackLevel } from '../../src/index.ts';
import { fail, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { readBake } from '../gi/bake.ts';
import { digest } from '../cluster-lod/inputs.ts';
import { inputsFor, type Manifest, type Mode } from './assets.ts';
import { fetchAsset, loader, optionalTree, type Transfer } from './load.ts';

const now = () => performance.now();
async function decode(png: Uint8Array, size: number) {
  const bitmap = await createImageBitmap(new Blob([png.slice()], { type: 'image/png' }),
    { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  try {
    if (bitmap.width !== size || bitmap.height !== size) throw Error('Wrong texture dimensions');
    const ctx = new OffscreenCanvas(size, size).getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, size, size);
  } finally { bitmap.close(); }
}

async function main() {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const mode = (params.get('source') ?? 'raw') as Mode;
  if (!['raw', 'height', 'pack', 'stream'].includes(mode)) throw Error('Unknown asset source');
  const exercise = params.has('exercise'), started = now();
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { backend, tier: 'medium', onError: fail });
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  const manifest: Manifest = await (await fetch('manifest.json')).json();
  const control = new AbortController(), transfers: Transfer[] = [];
  const read = (file: string, signal: AbortSignal) => fetch(file, { signal });
  const beginGrid = now();
  const [gi] = inputsFor([manifest.gi], backend);
  const grid = await readBake(await fetchAsset(gi, manifest.source, control.signal, read, transfers), manifest.giFingerprint);
  const gridMs = now() - beginGrid;
  const water = buildMesh({ name: 'shallows', indices: [0, 2, 1, 2, 0, 3],
    positions: [-5, 0, -12, 5, 0, -12, 5, 0, 12, -5, 0, 12] });
  const scene = await engine.createScene({
    meshes: [water], statics: [{ mesh: 0 }],
    materials: [{ name: 'pool', alphaMode: 'blend', baseColorFactor: [0.02, 0.27, 0.28, 0.42], roughnessFactor: 0.12 }],
    lights: [{ kind: 'directional', direction: [0.75, -0.65, -0.4], intensity: 3.2 }],
  }, { editable: true, irradianceGrid: grid, mergeStatics: false });
  scene.clearColor.set([0.24, 0.36, 0.48]);
  const camera = engine.createCamera({ fovY: 0.71, near: 0.1 });
  lookAt(camera, 1.65, 3.7, 9.3, 0, 1.85, -3);
  updateCamera(camera, canvas.width, canvas.height);
  let broken = false;
  const assets = loader(manifest, mode, async (file, signal) => {
    const response = await read(file, signal);
    if (!broken) return response;
    broken = false;
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[bytes.length - 1] ^= 1;
    return new Response(bytes);
  }, decode);
  const target = createSceneStreamTarget(scene);
  let wanted = 0, last: PackLevel | undefined;
  const failures: string[] = [];
  const streamer = createWorldStreamer<PackLevel>({
    regions: [{ name: 'slate', min: [-12, -1, -12], max: [12, 8, 12], levels: 2 }],
    target, policy: () => wanted, retryDelay: 0.03,
    source: {
      load: async (_, level, signal) => {
        const content = await assets.load(level, signal);
        signal.throwIfAborted();
        last = content;
        return content;
      },
      uploadBytes: c => target.uploadBytes(c),
    },
    onError: (_, __, error) => failures.push(String(error)),
  });
  const step = () => streamer.update(camera, canvas.height, 1 / 60);
  if (exercise) {
    step(); wanted = -1; step(); // abort a real in-flight fetch before it can enter the cache
    wanted = 0;
    broken = true;
  }
  const s = engine.stats, peak = { buffers: 0, textures: 0, targets: 0, total: 0 };
  const checkpoints: { level: number; elapsedMs: number; handedOver: number; drawCalls: number; image: string }[] = [];
  const loading = now();
  let first = 0, submittedMs = 0, readbackMs = 0, firstCpuMs = 0, firstGpuMs: number | null = null;
  let previous = -1, firstImage: Uint8ClampedArray | undefined;
  while (checkpoints.length < 3 || s.frame < first + 12) {
    if (now() - loading > 12000 || failures.length > Number(exercise)) throw Error('Stream stalled ' + failures.join());
    const time = await new Promise<number>(resolve => requestAnimationFrame(resolve));
    step();
    const before = now();
    engine.frame(scene, camera, time);
    const submitted = now();
    harness.frame++;
    peak.buffers = Math.max(peak.buffers, s.bufferBytes);
    peak.textures = Math.max(peak.textures, s.textureBytes);
    peak.targets = Math.max(peak.targets, s.targetBytes);
    peak.total = Math.max(peak.total, s.bufferBytes + s.textureBytes + s.targetBytes);
    if (first && s.gpuSampleFrame === first) firstGpuMs = s.gpuMs.total;
    if (s.triangles >= 18432 && !first) {
      first = s.frame;
      submittedMs = submitted - started;
      firstCpuMs = submitted - before;
      firstImage = readCanvas(canvas);
      readbackMs = now() - started;
    }
    if (first && s.triangles < 18432) throw Error('A quality swap left the frame without terrain');
    const level = streamer.drawn(0);
    if (level !== previous && level >= 0) {
      previous = level;
      const image = new Uint8Array(readCanvas(canvas).buffer);
      checkpoints.push({ level, elapsedMs: submitted - loading, handedOver: streamer.stats.bytesHandedOver,
        drawCalls: s.drawCalls, image: await digest(image) });
      if (checkpoints.length < 3) wanted = 1 - level;
    }
  }
  if (!firstImage || !last || s.gpuErrors || assets.levels.hits !== 1 || failures.length !== Number(exercise)
    || streamer.stats.loadsCancelled !== Number(exercise)) throw Error('Missing publication, retry or cache hit');
  const image = await digest(new Uint8Array(firstImage.buffer));
  if (checkpoints[0].image !== image || checkpoints[1].image === image || checkpoints[2].image !== image) {
    throw Error('Texture swap did not restore the full-detail frame');
  }
  const tree = params.has('hierarchy') ? await optionalTree(manifest, last.meshes[0], read, control.signal) : null;
  if (params.has('hierarchy') && !tree) throw Error('Invalid optional hierarchy');
  harness.stats = { backend, mode, exercise, failures, checkpoints, gridMs, transfers, peak, width: s.width, height: s.height,
    first, firstCpuMs, firstGpuMs, submittedMs, readbackMs, terrainMs: submittedMs - (loading - started),
    records: assets.records, stream: { ...streamer.stats }, cacheHits: assets.levels.hits, geometryHits: assets.geometry.hits,
    hierarchy: tree?.nodes.length ?? null, lateCompiles: s.lateCompiles };
  harness.ready = true;
  streamer.destroy();
  const render = (time: number) => { engine.frame(scene, camera, time); harness.frame++; requestAnimationFrame(render); };
  requestAnimationFrame(render);
}

main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
