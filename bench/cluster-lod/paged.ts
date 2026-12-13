// Opt-in experiment. Keep the source as a fallback and replace a placement with one
// uploaded index span only when every node of its cut is verified and resident.
import { lookAt, type Engine, type MeshDesc, type Scene } from '../../src/index.ts';
import { terrainContent } from '../../examples/terrain-check/ridge.ts';
import { fail, harness } from '../../examples/lifecycle/harness.ts';
import { digest, fingerprint, type Manifest } from './inputs.ts';
import { checkDirectory, pageCache, readPage, type Directory } from './pages.ts';
import { gpuSelector } from './project.ts';
import { createClusterLodSelector, type ClusterLodSelection, type ClusterLodView } from './selector.ts';
import { frames, instances, viewpoint } from './track.ts';

export async function pageDirectory(mesh: MeshDesc, manifest: Manifest, bytes: Uint8Array) {
  if (mesh.indexFormat !== 'uint16' || mesh.layout !== 'static' || mesh.submeshes.length !== 1
    || mesh.submeshes[0].firstIndex !== 0 || mesh.submeshes[0].baseVertex || mesh.submeshes[0].material !== 0
    || mesh.submeshes[0].indexCount * 2 !== mesh.indices.byteLength || mesh.vertexCount > 65535
    || await digest(bytes) !== manifest.files['pages.json'].sha256 || await fingerprint(mesh) !== manifest.source) {
    throw Error('Incompatible cluster LOD pages');
  }
  const directory: Directory = JSON.parse(new TextDecoder().decode(bytes));
  return { directory, leaves: checkDirectory(directory, manifest.source, mesh.submeshes[0].indexCount) };
}

// Bench-only access like the shared-range comparator. Update only the fixed slots reserved
// by this scene, never the source. Its vertices and quantisation box are shared by all cuts.
function slotWriter(scene: Scene, device: GPUDevice | undefined, gl: WebGL2RenderingContext | null) {
  const arena = scene.internal.arena, g = arena.geometry;
  const buffer = arena.indexBuffers[0]!;
  return (slot: number, indices: Uint16Array<ArrayBuffer>, count: number) => {
    const row = arena.firstGeometry[slot];
    const offset = g.firstIndex[row] * 2;
    const padded = count + count % 2;
    if (device) device.queue.writeBuffer(buffer, offset, indices, 0, padded);
    else if (gl) {
      const current = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, (buffer as unknown as { handle: WebGLBuffer }).handle);
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, offset, indices, 0, padded);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, current);
    } else throw Error('No cluster LOD upload target');
    g.baseVertex[row] = g.baseVertex[arena.firstGeometry[0]];
    g.indexCount[row] = count;
    return padded * 2;
  };
}

export async function runPaged(engine: Engine, canvas: HTMLCanvasElement, mesh: MeshDesc, albedo: Uint8Array,
  pages: { directory: Directory; leaves: number }, params: URLSearchParams, multi: boolean, shadows: boolean, pixels: number) {
  const { directory, leaves } = pages;
  const held = params.has('frame') ? Number(params.get('frame')) : null;
  if (held !== null && (!Number.isInteger(held) || held < 0 || held >= frames)) throw Error('Invalid frame');
  const verify = params.has('verify');
  const serial = params.has('serial');
  const stop = new AbortController();
  const cache = pageCache(directory, mesh.vertexCount, Number(params.get('cache') ?? 98304), Number(params.get('fetch') ?? 32768),
    async id => {
      const response = await fetch('detail-' + id + '.bin', { signal: stop.signal });
      const data = await readPage(response, directory.nodes[id].indexCount * 2);
      if (params.has('corruptPage')) data[0] ^= 1;
      return data;
    });
  const maxUpload = Number(params.get('upload') ?? 131072);
  if (!Number.isSafeInteger(maxUpload) || maxUpload < 0) throw Error('Invalid cluster LOD upload budget');
  const placements = instances(multi);
  const original = directory.originalIndices.length;
  const padded = original + original % 2;
  const slots = placements.map((_, i) => ({ ...mesh, name: 'cut-' + i, vertexCount: 3,
    vertices: mesh.vertices.slice(0, 72), indices: new Uint8Array(2 * padded) }));
  const backend = engine.backend;
  const scene = await engine.createScene(terrainContent([mesh, ...slots], albedo, !multi, shadows),
    { dynamicCapacity: placements.length * 2, mergeStatics: false, editable: true });
  const device = backend === 'webgpu' ? (canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration?.()?.device : undefined;
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const upload = slotWriter(scene, device, gl);
  const rows = placements.map(({ position }, i) => {
    const base = scene.spawn(0, { position, materials: [i] });
    const detail = scene.spawn(i + 1, { position, materials: [i] });
    scene.setVisible(detail, false);
    return { base, detail, current: '', selected: false, cpu: createClusterLodSelector(directory) };
  });
  const cpu = (view: ClusterLodView, limit = pixels) => rows.map((row, i) => row.cpu.select(view, placements[i], limit));
  const compare = (cuts: ClusterLodSelection[], view: ClusterLodView, frame: string, limit = pixels) => {
    const ref = cpu(view, limit);
    for (const [i, cut] of cuts.entries()) {
      if (cut.count !== ref[i].count || cut.triangles !== ref[i].triangles
        || !cut.nodes.subarray(0, cut.count).every((id, j) => id === ref[i].nodes[j])) {
        throw Error('Cluster LOD GPU mismatch at ' + frame + ', placement ' + i);
      }
    }
  };
  const staging = new Uint16Array(padded);
  let gpu: Awaited<ReturnType<typeof gpuSelector>> | undefined;
  let selectorFallback = '';
  if (device && params.get('select') !== 'cpu') {
    try { gpu = await gpuSelector(device, directory, placements); }
    catch (e) { if (verify) throw e; selectorFallback = String(e); }
  }
  scene.clearColor.set([0.24, 0.36, 0.48]);
  const camera = engine.createCamera({ near: 0.1 });
  const stats = {
    serial, cpuFrameMs: 0, encodeMs: 0, draws: 0, renderGpuMs: 0, gpuSamples: 0, peak: 0,
    backend, mode: 'paged', selector: gpu ? 'gpu' : 'cpu', selectorFallback, cache: cache.stats, frames: 0,
    compared: 0, probeComparisons: 0, readbackBytes: 0, selectorBuffers: gpu?.bytes ?? 0, uploadBytes: 0, maxUpload: 0,
    selectorMs: 0, streamingMs: 0, fallbackDraws: 0, shortcuts: 0, detailDraws: 0, terrain: 0, lastTerrain: 0,
    detailSlotBytes: placements.length * padded * 2, residentBuffers: 0,
  };
  const submit = () => {
    engine.frame(scene, camera, harness.frame++ * 1000 / 60);
    if (engine.stats.gpuErrors || engine.stats.lateCompiles) throw Error('GPU error or late compilation');
  };
  let pending: Promise<void> | null = null, lastGpu = 0;
  window.addEventListener('pagehide', () => { stop.abort(); scene.destroy(); }, { once: true });
  try {
    if (verify && gpu) {
      const root = directory.nodes[directory.root], [x, y, z] = root.bounds.center;
      const ortho = { projection: 'orthographic' as const, orthoHeight: 64, outputWidth: 64, outputHeight: 64,
        position: [x, y, z + root.bounds.radius + 5], forward: [0, 0, -1], near: 0.1 };
      for (const view of [ortho, { ...ortho, position: [x, y, z] },
        { ...ortho, projection: 'perspective' as const, fovY: 0.8, position: [x, y, z + root.bounds.radius + 0.05] }]) {
        compare(await gpu.select(view, root.error), view, 'projection probe', root.error);
        stats.probeComparisons += placements.length;
      }
    }
    for (let tick = -24; tick < (held === null ? frames : 1); tick++) {
      await new Promise(requestAnimationFrame);
      if (stop.signal.aborted) return;
      const view = viewpoint(held ?? Math.max(0, tick), canvas.width, canvas.height, multi, params.has('second'));
      const [x, y, z] = view.position, d = view.forward;
      camera.fovY = view.fovY;
      lookAt(camera, x, y, z, x + d[0], y + d[1], z + d[2]);
      const start = performance.now();
      const cuts = gpu ? await gpu.select(view, pixels) : cpu(view);
      if (stop.signal.aborted) return;
      stats.selectorMs += performance.now() - start;
      stats.readbackBytes += gpu?.readBytes ?? 0;
      if (verify && gpu) {
        compare(cuts, view, 'frame ' + tick);
        stats.compared += cuts.length;
      }
      // All leaves together are the source draw, as established before page generation.
      const full = cuts.map(cut => cut.count === leaves && cut.nodes.subarray(0, cut.count).every(id => !directory.nodes[id].children.length));
      if (!pending && (device || gl)) {
        const streamStart = performance.now();
        // load snapshots the desired IDs before its first await. Slots already hold their own copy.
        pending = cache.load(cuts.filter((cut, i) => {
          const n = cut.triangles * 3;
          return !full[i] && n <= original && 2 * (n + n % 2) <= maxUpload
            && rows[i].current !== cut.nodes.subarray(0, cut.count).join();
        }), stop.signal).finally(() => {
          pending = null;
          stats.streamingMs += performance.now() - streamStart;
        });
        if (serial) await pending;
      }
      if (stop.signal.aborted) return;
      let sent = 0, triangles = 0;
      for (const [i, row] of rows.entries()) {
        const cut = cuts[i], count = cut.triangles * 3;
        const key = full[i] ? '' : cut.nodes.subarray(0, cut.count).join();
        if (key && key !== row.current && sent + 2 * (count + count % 2) <= maxUpload && cache.copy(cut, staging)) {
          // A still-visible draw whose geometry changes must invalidate the shadow cache.
          if (row.selected) scene.setVisible(row.detail, false);
          row.selected = false;
          sent += upload(i + 1, staging, count);
          row.current = key;
        }
        const detail = key !== '' && key === row.current;
        scene.setVisible(row.base, !detail);
        if (detail !== row.selected) scene.setVisible(row.detail, detail);
        row.selected = detail;
        triangles += (detail ? count : original) / 3;
        if (tick >= 0) {
          if (full[i]) stats.shortcuts++;
          else if (detail) stats.detailDraws++;
          else stats.fallbackDraws++;
        }
      }
      stats.uploadBytes += sent;
      stats.maxUpload = Math.max(stats.maxUpload, sent);
      if (tick >= 0) { stats.frames++; stats.lastTerrain = triangles; stats.terrain += triangles; }
      submit();
      const s = engine.stats;
      stats.peak = Math.max(stats.peak, s.bufferBytes + s.targetBytes + s.textureBytes + stats.selectorBuffers);
      if (tick >= 0) {
        stats.cpuFrameMs += performance.now() - start;
        stats.encodeMs += s.cpuMs.encode;
        stats.draws += s.drawCalls;
        if (s.gpuSampleFrame && s.gpuSampleFrame > lastGpu && s.gpuSampleFrame > 24) {
          lastGpu = s.gpuSampleFrame;
          stats.renderGpuMs += s.gpuMs.total;
          stats.gpuSamples++;
        }
      }
    }
  } finally {
    gpu?.destroy();
    await pending;
  }
  stats.cpuFrameMs /= stats.frames;
  stats.encodeMs /= stats.frames;
  stats.draws /= stats.frames;
  if (stats.gpuSamples) stats.renderGpuMs /= stats.gpuSamples;
  stats.residentBuffers = engine.stats.bufferBytes;
  harness.stats = stats;
  harness.ready = true;
  function refresh() {
    if (stop.signal.aborted) return;
    try { submit(); requestAnimationFrame(refresh); } catch (e) { fail(String(e)); }
  }
  requestAnimationFrame(refresh);
}
