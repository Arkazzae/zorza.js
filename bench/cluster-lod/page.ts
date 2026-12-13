// Diagnostic replay. Every mode sees the same flight, output, materials, lights and shadow toggles.
import { buildMesh, createEngine, fetchPackStream, lookAt, openPack, type MeshDesc } from '../../src/index.ts';
import { ridge, terrainContent } from '../../examples/terrain-check/ridge.ts';
import { fail, harness } from '../../examples/lifecycle/harness.ts';
import { digest, readTree, type Manifest } from './inputs.ts';
import { pageDirectory, runPaged } from './paged.ts';
import { prepareRanges, type Mode } from './ranges.ts';
import { frames, viewpoint } from './track.ts';

const params = new URLSearchParams(location.search);
const now = () => performance.now();
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
async function main() {
  const started = now();
  const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const requested = params.get('mode') ?? 'original';
  const source = params.get('source') ?? 'stream';
  const multi = params.get('scene') === 'three', shadows = params.get('shadow') !== '0';
  const pixels = Number(params.get('error') ?? 9);
  if (!['original', 'cluster', 'shared', 'object', 'paged'].includes(requested) || !['pack', 'stream', 'raw'].includes(source)
    || !(pixels >= 0 && Number.isFinite(pixels))) throw Error('Invalid comparison options');
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, onError: fail });
  const manifest: Manifest = await (await fetch('manifest.json')).json();
  const loads: Record<string, { bytes: number; downloadMs?: number; streamMs?: number }> = {};
  async function load(name: string) {
    const start = now();
    const res = await fetch(name);
    if (!res.ok) throw Error(name + ' HTTP ' + res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    loads[name] = { bytes: bytes.length, downloadMs: now() - start };
    return bytes;
  }
  const pixelsData = await load('ridge.rgba');
  if (await digest(pixelsData) !== manifest.files['ridge.rgba'].sha256) throw Error('Invalid albedo');
  const begin = now();
  let mesh: MeshDesc;
  if (source === 'raw') {
    const samples = await load('ridge.i16');
    if (await digest(samples) !== manifest.files['ridge.i16'].sha256) throw Error('Invalid elevation');
    mesh = buildMesh(ridge(samples));
  } else {
    let sections = 0, bytes = 0;
    const pack = source === 'pack' ? await openPack(await load('ridge.bin')) :
      await fetchPackStream('ridge.bin', { onProgress: n => { bytes = n; }, onSection: () => { sections++; } });
    const content = await pack.content();
    if (source === 'stream') {
      await pack.done;
      if (sections === 0 || bytes !== manifest.files['ridge.bin'].bytes) throw Error('Incomplete pack stream');
      // Streaming inflates sections as they arrive. A separate network-only time is unavailable here.
      loads['ridge.bin'] = { bytes, streamMs: now() - begin };
    }
    mesh = content.meshes[0];
  }
  const assetMs = now() - begin;
  const decodeMs = source === 'stream' ? null : assetMs - loads[source === 'raw' ? 'ridge.i16' : 'ridge.bin'].downloadMs!;
  let tree = null, fallback: string | null = null;
  const beforeTree = now();
  if (requested === 'paged') {
    let pages;
    try {
      const bytes = await load('pages.json');
      if (params.has('corrupt')) bytes[0] ^= 1;
      pages = await pageDirectory(mesh, manifest, bytes);
    } catch (e) {
      fallback = String(e);
      if (params.has('verify')) throw e;
    }
    if (pages) return runPaged(engine, canvas, mesh, pixelsData, pages, params, multi, shadows, pixels);
  } else if (requested !== 'original') {
    try {
      const bytes = await load(params.has('missing') ? 'missing.clusterlod' : 'ridge.clusterlod');
      if (params.has('corrupt')) bytes[0] ^= 1;
      tree = await readTree(mesh, bytes, manifest);
    } catch (e) {
      fallback = String(e);
      if (params.has('verify')) throw e;
    }
  }
  const mode = (tree ? requested : 'original') as Mode;
  const hierarchyMs = now() - beforeTree;
  const prep = now(), ranges = prepareRanges(mesh, tree, mode, multi);
  const scene = await engine.createScene(terrainContent(ranges.meshes, pixelsData, !multi, shadows),
    { dynamicCapacity: ranges.dynamicCapacity, mergeStatics: false });
  const select = ranges.bind(scene, pixels);
  const camera = engine.createCamera({ near: 0.1 });
  scene.clearColor.set([0.24, 0.36, 0.48]);
  const s = engine.stats;
  const loadInfo = { loads, assetMs, decodeMs, hierarchyMs, setupMs: now() - prep, sceneBuildMs: s.sceneBuildMs,
    geometryBytes: ranges.geometryBytes, firstSubmittedMs: 0, nextAnimationFrameMs: 0 };
  const measure = { selectionMs: [] as number[], cpuFrameMs: [] as number[], encodeMs: [] as number[],
    draws: [] as number[], triangles: [] as number[], ranges: [] as number[], terrain: [] as number[], upload: [] as number[] };
  const gpu: number[] = [], mainPass: number[] = [], shadowPass: number[] = [];
  let tick = -24, lastGpu = 0, shortcuts = 0, peak = 0;
  const held = params.has('frame') ? Number(params.get('frame')) : null;
  if (held !== null && (!Number.isInteger(held) || held < 0 || held >= frames)) throw Error('Invalid frame');
  const samples = held === null ? frames : 1;
  function frame() {
    if (tick === -23) loadInfo.nextAnimationFrameMs = now() - started;
    const view = viewpoint(held ?? Math.max(0, tick), canvas.width, canvas.height, multi, params.has('second'));
    const [x, y, z] = view.position, d = view.forward;
    camera.fovY = view.fovY;
    lookAt(camera, x, y, z, x + d[0], y + d[1], z + d[2]);
    const start = now(), draw = select(view), selected = now();
    engine.frame(scene, camera, (tick + 24) * (1000 / 60));
    const end = now();
    if (tick === -24) loadInfo.firstSubmittedMs = end - started;
    peak = Math.max(peak, s.bufferBytes + s.targetBytes + s.textureBytes);
    if (s.gpuErrors || s.lateCompiles) throw Error('GPU error or late compilation');
    if (tick >= 0 && tick < samples) {
      measure.selectionMs.push(selected - start);
      measure.cpuFrameMs.push(end - start);
      measure.encodeMs.push(s.cpuMs.encode);
      measure.draws.push(s.drawCalls);
      measure.triangles.push(s.triangles);
      measure.ranges.push(draw.ranges);
      measure.terrain.push(draw.triangles);
      measure.upload.push(s.uploadBytes);
      shortcuts += draw.shortcuts;
      if (s.gpuSampleFrame && s.gpuSampleFrame > lastGpu && s.gpuSampleFrame > 24) {
        lastGpu = s.gpuSampleFrame;
        gpu.push(s.gpuMs.total);
        mainPass.push(s.gpuMs.main);
        shadowPass.push(s.gpuMs.shadow);
      }
    }
    if (++tick === samples) {
      harness.stats = { backend, source, requested, mode, fallback, multi, shadows, pixels, frames: samples, held, shortcuts, peak, loadInfo,
        width: s.width, height: s.height, buffers: s.bufferBytes, textures: s.textureBytes, targets: s.targetBytes,
        means: Object.fromEntries(Object.entries(measure).map(([k, a]) => [k, mean(a)])),
        gpuSamples: gpu.length, gpuMs: gpu.length ? mean(gpu) : null,
        mainMs: gpu.length ? mean(mainPass) : null, shadowMs: gpu.length ? mean(shadowPass) : null };
      harness.ready = true;
    }
    harness.frame++;
    requestAnimationFrame(run);
  }
  function run() { try { frame(); } catch (e) { fail(e instanceof Error ? e.stack ?? e.message : String(e)); } }
  requestAnimationFrame(run);
}
main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
