// Exercise the packaged mesh path, PBR shaders and actual backend command encoders. Use one fresh page per mode.
import { ClusterGroupStream, ClusterStream, type ClusterGroupManifest, type ClusterManifest } from '../../../src/cluster-lod/index.ts';
import { createEngine, type MeshDesc } from '../../../src/engine.ts';
import type { ClusterDraws } from '../../../src/render/cluster-draws.ts';
import { fieldInstances, pathCamera, projectsWithin } from './scene.ts';
import { FrameWindow } from './frame-window.ts';
import { terrainCamera } from './terrain.ts';
import { createConeCulling, cullAfterCuts } from '../../../examples/cone-culling-experiment/cones.ts';

const flags = new URLSearchParams(location.search);
const backend = flags.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const terrain = flags.get('fixture') === 'terrain', fixture = terrain ? 'terrain' : 'field';
const mode = flags.get('mode') ?? 'cluster', count = terrain ? 1 : 100;
const frames = Number(flags.get('frames') ?? 120);
const stats: Record<string, unknown> = { backend, fixture, mode };
const harness = { frame: 0, ready: false, error: '', stats };
Object.assign(globalThis, { __zorza: harness });

function quantiles(samples: number[]): Record<string, number> | null {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  return { n: samples.length, p50: samples[Math.floor(samples.length / 2)], p95: samples[Math.floor(samples.length * 0.95)] };
}

async function run(): Promise<void> {
  const base = '../../../assets/' + fixture;
  const { manifest: m, offsets } = await (await fetch(base + '.json')).json() as { manifest: ClusterManifest; offsets: number[] };
  const bytes = new Uint8Array(await (await fetch(base + '.bin')).arrayBuffer());
  const stream = await ClusterStream.open(m, async i => bytes.subarray(offsets[i], offsets[i + 1]), bytes.length);
  const meshes: MeshDesc[] = [];
  if (mode === 'fixed') {
    for (let i = 0; i < m.levels.length - 1; i++) {
      if (i && !await stream.request(m.levels[i].error)) throw new Error('level ' + i);
      meshes.push({ ...stream.mesh, name: fixture + i });
    }
  }
  if (!await stream.request(0)) throw new Error('incomplete hierarchy');
  const full = stream.mesh;
  // mode=paged draws the same mesh through group pages, within budgetMiB, updating once a frame.
  let paged: ClusterGroupStream | undefined;
  if (mode === 'paged') {
    const groups = await (await fetch(base + '.groups.json')).json() as { manifest: ClusterGroupManifest; offsets: number[] };
    const data = new Uint8Array(await (await fetch(base + '.groups.bin')).arrayBuffer());
    paged = await ClusterGroupStream.open(groups.manifest, async i => data.subarray(groups.offsets[i], groups.offsets[i + 1]),
      { budgetBytes: Number(flags.get('budgetMiB') ?? 96) * 1048576, maxInFlight: 16 });
    meshes.push(paged.mesh);
  } else meshes.push(mode === 'cluster' || mode === 'cones' ? full : { ...full, clusterLod: undefined });
  const canvas = document.createElement('canvas'), width = canvas.width = innerWidth, height = canvas.height = innerHeight;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, timestamps: true });
  if (engine.backend !== backend) throw new Error('backend unavailable');
  engine.post.renderScale = 1;
  engine.post.taa = false;
  engine.post.autoExposure = false;
  const camera = engine.createCamera({ fovY: 1, near: terrain ? 0.05 : 0.02 });
  const scene = await engine.createScene({ meshes, materials: [{ color: [0.4,0.5,0.55], roughness: 0.7, metallic: 0 }],
    lights: [{ kind: 'directional', direction: [0.6,-1,0.5], color: [1,1,1], intensity: 3 }] });
  // mode=cones is the cluster cut with the clusters that face away taken out (examples/cone-culling-experiment).
  const cones = mode === 'cones' ? createConeCulling(full) : undefined;
  if (cones) cullAfterCuts((scene as unknown as { internal: { dynamic: { clusterDraws: ClusterDraws } } }).internal.dynamic.clusterDraws, cones);
  const list = fieldInstances(count);
  const objects = list.map((item, k) => meshes.map((_, i) => {
    const o = scene.add(i, { position: [item.x,0,item.z], visible: i === 0 });
    if (!terrain) o.rotation.set(item.tilt, item.yaw, 0, 'YXZ');
    if (k === 0 && i === 0) stats.source = full.submeshes[0].indexCount / 3 * list.length;
    return o;
  }));
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const ext = gl?.getExtension('EXT_disjoint_timer_query_webgl2');
  const pending: WebGLQuery[] = [];
  const cpu: number[] = [], gpu: number[] = [], tris: number[] = [], draws: number[] = [], wall: number[] = [];
  const next = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
  let last = 0, arriving = false, peakArrivalCpu = 0, peakArrivalMs = 0, midFallback = 0;
  let window: FrameWindow | undefined;
  function collectWebGpu(): void {
    const s = engine.stats;
    window?.collect(s.gpuSampleFrame, s.gpuSampleView, s.gpuMs.main, s.gpuMs.total);
  }
  const centre = [0,0,0];
  const radius = Math.hypot(...m.aabbMin.map((x, i) => Math.max(Math.abs(x), Math.abs(m.aabbMax[i]))));
  function collect(): void {
    if (!gl || !ext) return;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) throw new Error('Disjoint GL timer query');
    while (pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = pending.shift()!;
      gpu.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
  }
  for (let f = -24; f < frames; f++) {
    const now = await next(), t = Math.max(0, f), pose = terrain ? terrainCamera(t, width, height) : pathCamera(t, count, width, height);
    camera.position.set(pose.eye);
    camera.target.set(pose.target);
    for (let k = 0; k < count; k++) {
      const a = list[k], choices = objects[k];
      let level = 0;
      if (mode === 'fixed') {
        centre[0] = a.x; centre[2] = a.z;
        while (!projectsWithin(pose, centre, radius, m.levels[level].error, m.pixelError)) level++;
        for (let i = 0; i < choices.length; i++) if (choices[i].visible !== (i === level)) choices[i].visible = i === level;
      }
      if (a.moving) choices[level].rotation.set(a.tilt, a.yaw + 0.01 * t, 0, 'YXZ');
    }
    const query = f >= 0 && gl && ext ? gl.createQuery() : null;
    if (query) gl!.beginQuery(ext.TIME_ELAPSED_EXT, query);
    engine.frame(scene, camera, now);
    if (query) { gl!.endQuery(ext.TIME_ELAPSED_EXT); pending.push(query); }
    // What an update made resident is written inside the next engine.frame: time the frames that carry it.
    if (paged && f >= -23) {
      if (arriving) { peakArrivalCpu = Math.max(peakArrivalCpu, engine.stats.cpuMs.total); peakArrivalMs = Math.max(peakArrivalMs, now - last); }
    }
    paged?.update();
    arriving = (paged?.uploadBytes ?? 0) > 0;
    if (paged && f === frames >> 1) midFallback = paged.fallbackFrames;
    collect();
    const s = engine.stats;
    if (s.gpuErrors) throw new Error('GPU error');
    if (f >= 0) {
      cpu.push(s.cpuMs.total); wall.push(now - last); tris.push(s.dynamicTriangles); draws.push(s.drawCalls);
      if (s.timestampQuery && backend === 'webgpu') {
        if (f === 0) window = new FrameWindow(s.frame, frames);
        collectWebGpu();
      }
    }
    last = now;
  }
  for (let i = 0; i < 80 && pending.length; i++) { await next(); collect(); }
  // The renderer publishes timestamp results during frame submission. Keep the final pose while draining.
  // Never include these extra draws in CPU, geometry or interval statistics.
  for (let i = 0; i < 80 && window && !window.complete; i++) {
    engine.frame(scene, camera, await next());
    if (engine.stats.gpuErrors) throw new Error('GPU error while draining timestamp queries');
    collectWebGpu();
  }
  const total = window?.total ?? gpu;
  if ((window || ext) && total.length !== frames) throw new Error('Incomplete GPU sample window: ' + total.length + ' of ' + frames);
  const s = engine.stats;
  if (paged) {
    stats.paged = { poolBytes: paged.poolBytes, residentBytes: paged.residentBytes, residentPages: paged.residentPages,
      pages: paged.pageCount, slots: paged.slotCount, peakUploadBytes: paged.peakUploadBytes, peakUpdateMs: paged.peakUpdateMs,
      fallbackFrames: paged.fallbackFrames, fallbackAtHalf: midFallback, failedReads: paged.failedReads, evictedPages: paged.evictedPages, peakArrivalCpu, peakArrivalMs };
  }
  if (cones) stats.cones = { ...cones.stats };
  Object.assign(stats, { firstGpuFrame: window?.first, width, height, renderWidth: s.renderWidth, renderHeight: s.renderHeight,
    cpu: quantiles(cpu), frameMs: quantiles(wall), gpu: quantiles(total), main: quantiles(window?.main ?? []), triangles: quantiles(tris),
    draws: quantiles(draws), bufferBytes: s.bufferBytes, targetBytes: s.targetBytes, textureBytes: s.textureBytes });
  harness.ready = true;
  function tick(): void { harness.frame++; requestAnimationFrame(tick); }
  tick();
}
run().catch(e => { harness.error = String(e.stack ?? e); console.error(e); });
