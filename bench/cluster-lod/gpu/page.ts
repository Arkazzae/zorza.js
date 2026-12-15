// Decision C6 on WebGPU: the cluster LOD draw path against the two ways of drawing it replaces, in one page
// with one fragment stage, one vertex record and the same targets.
//
//   (a) full: the source mesh without LOD, one instanced indexed draw of every instance in the frustum.
//   (b) levels: the fixed-error cuts of baseline.ts as discrete levels. The CPU gives each instance in the
//       frustum the coarsest level whose error projects to at most τ over the instance's sphere (the
//       arithmetic of accepts()), then draws each level once, instanced.
//   (c) cluster: the compute cull and one drawIndirect per bucket of runtime.ts.
//   (f) flat, a diagnostic: (a) without an index buffer, every corner its own vertex (3 per triangle, as in
//       (c)), through the same vertex stage as (a). It separates the cost of unshared vertices from the cost of
//       (c)'s pulling.
//
// run=time: GPU time of each mode from timestamp queries, the frames of the three modes interleaved in rounds
//   along one camera path; the queries are resolved into one buffer and read once, after the last frame.
// run=check: the correctness cases: τ = 0 equals (a), no cracks over random cameras, the cull equals the
//   TypeScript selector, a too-small capacity recovers, and no GPU errors. With layout=terrain only τ = 0, the
//   cracks and the GPU errors, on the terrain's one instance, at cameras that look at its open border.
//
// Parameters: run=check|time  fixture=field  instances=100  size=WxH  msaa=4  tau=1  frames=120  capacity=4096
//   modes=a,b,c (time; f adds the diagnostic)  cameras=200  seed=  break=<a fault of draw.wgsl.ts or rule.wgsl.ts>|nogrow|validation
//   layout=field|terrain (the field of instances, or with fixture=terrain its one instance: under terrain.ts's
//   walking camera for time, at its border cameras for check)  clusterCull=1|0 (time: the per-cluster frustum test of (c))
import { createClusterLodDagSelector } from '../dag/select.ts';
import type { ClusterLodView } from '../selector.ts';
import { readBaseline, type Baseline } from './baseline.ts';
import { seeded } from './cameras.ts';
import { checkFault, CLUSTER_VERTICES, FRAME_BYTES, meshDrawSource } from './draw.wgsl.ts';
import { delay, fail, failure, fetchWords, finish, gpuDevice, harness, readBuffer } from './harness.ts';
import { NONE, poolSelectionDag, readClusterLodPool, type PoolView } from './pool.ts';
import { createClusterRuntime, type ClusterRuntime } from './runtime.ts';
import {
  basis, fieldInstances, frustumPlanes, gpuMatrix, instanceSphere, packFrame, packInstances, pathCamera, projectsWithin,
  SPACING, sphereVisible, type Camera, type FieldInstance,
} from './scene.ts';
import { terrainBorderCameras, terrainCamera, terrainCorner } from './terrain.ts';

const params = new URLSearchParams(location.search);
const fault = params.get('break');
const number = (name: string, fallback: number) => { const v = params.get(name); return v === null ? fallback : Number(v); };
const FORMAT: GPUTextureFormat = 'rgba8unorm';
/** Material × {static, moving}: one material here. */
const BUCKETS = 2;
const BAND = 1e-4;
const CLUSTER_CULL = params.get('clusterCull') !== '0';

type Mode = 'a' | 'b' | 'c' | 'f';
type Layout = 'field' | 'terrain';
/** The terrain is one instance where the mesh was made: no turn, no tilt, static. */
const TERRAIN_INSTANCE: FieldInstance = { x: 0, z: 0, yaw: 0, tilt: 0, moving: false };

interface Assets {
  readonly device: GPUDevice;
  readonly pool: PoolView;
  readonly baseline: Baseline;
  readonly vertices: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly meshModule: GPUShaderModule;
  readonly meshPipelines: Map<number, GPURenderPipeline>;
  /** Level 0 with every corner's record written out, for (f); made on first use. */
  flat: GPUBuffer | null;
}

interface Scene {
  readonly assets: Assets;
  readonly list: readonly FieldInstance[];
  readonly frame: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly ids: GPUBuffer;
  readonly frameData: ArrayBuffer;
  readonly instanceData: ArrayBuffer;
  readonly idData: Uint32Array;
  readonly meshGroups: Map<GPURenderPipeline, GPUBindGroup>;
}

interface Target {
  readonly width: number;
  readonly height: number;
  readonly samples: number;
  readonly color: GPUTexture;
  readonly resolve: GPUTexture | null;
  readonly depth: GPUTexture;
}

interface View {
  readonly camera: Camera;
  readonly tau: number;
  /** Animation time: moving instances turn with it. */
  readonly t: number;
  /** Frustum culling of instances (all modes) and clusters (c). Off for the cull parity case. */
  readonly culls: boolean;
}

interface Drawn {
  draws: number;
  inFrustum: number;
  triangles: number;
  readonly levels: number[];
}

async function loadAssets(device: GPUDevice, name: string): Promise<Assets> {
  const pool = readClusterLodPool(await fetchWords(`${name}.zclp`));
  const baseline = readBaseline(await fetchWords(`${name}.zclb`));
  const vertices = device.createBuffer({ label: 'mesh records', size: baseline.records.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(vertices, 0, baseline.records);
  const indices = device.createBuffer({ label: 'mesh levels', size: baseline.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(indices, 0, baseline.indices);
  const meshModule = device.createShaderModule({ label: 'mesh draw', code: meshDrawSource() });
  return { device, pool, baseline, vertices, indices, meshModule, meshPipelines: new Map(), flat: null };
}

function createScene(assets: Assets, list: readonly FieldInstance[]): Scene {
  const { device } = assets, n = list.length;
  return {
    assets, list,
    frame: device.createBuffer({ label: 'frame', size: FRAME_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    instances: device.createBuffer({ label: 'instances', size: 64 * n, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
    ids: device.createBuffer({ label: 'instance ids', size: 4 * n, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
    frameData: new ArrayBuffer(FRAME_BYTES), instanceData: new ArrayBuffer(64 * n), idData: new Uint32Array(n), meshGroups: new Map(),
  };
}

function createTarget(device: GPUDevice, width: number, height: number, samples: number): Target {
  const readable = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  return {
    width, height, samples,
    color: device.createTexture({ size: [width, height], format: FORMAT, sampleCount: samples, usage: samples > 1 ? GPUTextureUsage.RENDER_ATTACHMENT : readable }),
    resolve: samples > 1 ? device.createTexture({ size: [width, height], format: FORMAT, usage: readable }) : null,
    depth: device.createTexture({ size: [width, height], format: 'depth32float', sampleCount: samples, usage: GPUTextureUsage.RENDER_ATTACHMENT }),
  };
}

const output = (target: Target) => target.resolve ?? target.color;

function meshPipeline(assets: Assets, samples: number): GPURenderPipeline {
  let p = assets.meshPipelines.get(samples);
  if (!p) {
    p = assets.device.createRenderPipeline({
      label: `mesh draw ${samples}`, layout: 'auto',
      vertex: { module: assets.meshModule, entryPoint: 'meshVertex', buffers: [{ arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32x4' }] }] },
      fragment: { module: assets.meshModule, entryPoint: 'fragment', targets: [{ format: FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
      multisample: { count: samples },
    });
    assets.meshPipelines.set(samples, p);
  }
  return p;
}

function flatRecords(assets: Assets): GPUBuffer {
  if (!assets.flat) {
    const { baseline } = assets, level = baseline.levels[0], records = new Uint32Array(4 * level.indexCount);
    for (let k = 0; k < level.indexCount; k++) {
      const v = baseline.indices[level.indexWord + k];
      records.set(baseline.records.subarray(4 * v, 4 * v + 4), 4 * k);
    }
    assets.flat = assets.device.createBuffer({ label: 'flat records', size: records.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    assets.device.queue.writeBuffer(assets.flat, 0, records);
  }
  return assets.flat;
}

function meshGroup(scene: Scene, p: GPURenderPipeline): GPUBindGroup {
  let group = scene.meshGroups.get(p);
  if (!group) {
    group = scene.assets.device.createBindGroup({
      layout: p.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: scene.frame } }, { binding: 2, resource: { buffer: scene.instances } }, { binding: 3, resource: { buffer: scene.ids } }],
    });
    scene.meshGroups.set(p, group);
  }
  return group;
}

/** Writes the instances and the Frame uniform of a view. */
function writeView(scene: Scene, view: View): void {
  const { device, pool } = scene.assets;
  packInstances(scene.list, view.t, scene.instanceData);
  device.queue.writeBuffer(scene.instances, 0, scene.instanceData);
  packFrame(view.camera, view.tau, pool, { clusterCull: view.culls && CLUSTER_CULL, instanceCull: view.culls, capacity: 0, buckets: BUCKETS }, scene.frameData);
  device.queue.writeBuffer(scene.frame, 0, scene.frameData);
}

/** Records one frame of a mode. `query` gets the cull pass at base and base + 1, the render pass at + 2 and + 3. */
function encodeFrame(scene: Scene, runtime: ClusterRuntime, mode: Mode, view: View, target: Target, frameNumber: number,
  query?: { set: GPUQuerySet; base: number }): { encoder: GPUCommandEncoder; drawn: Drawn } {
  const { device, pool, baseline, vertices, indices } = scene.assets;
  writeView(scene, view);
  const levels = baseline.levels;
  const drawn: Drawn = { draws: 0, inFrustum: 0, triangles: 0, levels: new Array(levels.length).fill(0) };
  const order: number[][] = levels.map(() => []);
  if (mode !== 'c') {
    const planes = frustumPlanes(view.camera);
    scene.list.forEach((inst, i) => {
      // Rigid instances: the archive's sphere and errors keep their size.
      const s = instanceSphere(pool, gpuMatrix(inst, view.t));
      if (view.culls && !sphereVisible(planes, s.centre, s.radius)) return;
      drawn.inFrustum++;
      let k = 0;
      if (mode === 'b') for (k = levels.length - 1; k > 0; k--) if (projectsWithin(view.camera, s.centre, s.radius, levels[k].error, view.tau)) break;
      order[k].push(i);
    });
    let at = 0;
    for (const ids of order) { scene.idData.set(ids, at); at += ids.length; }
    if (at > 0) device.queue.writeBuffer(scene.ids, 0, scene.idData, 0, at);
  }
  const encoder = device.createCommandEncoder();
  if (mode === 'c') runtime.cull(encoder, frameNumber, query && { querySet: query.set, beginningOfPassWriteIndex: query.base, endOfPassWriteIndex: query.base + 1 });
  const pass = encoder.beginRenderPass({
    colorAttachments: [{
      view: target.color.createView(), resolveTarget: target.resolve?.createView(), clearValue: [0.07, 0.09, 0.1, 0],
      loadOp: 'clear', storeOp: target.resolve ? 'discard' : 'store',
    }],
    depthStencilAttachment: { view: target.depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
    timestampWrites: query && { querySet: query.set, beginningOfPassWriteIndex: query.base + 2, endOfPassWriteIndex: query.base + 3 },
  });
  if (mode === 'c') {
    runtime.draw(pass, FORMAT, target.samples);
    drawn.draws = runtime.buckets;
  } else {
    const p = meshPipeline(scene.assets, target.samples);
    pass.setPipeline(p);
    pass.setBindGroup(0, meshGroup(scene, p));
    pass.setVertexBuffer(0, mode === 'f' ? flatRecords(scene.assets) : vertices);
    pass.setIndexBuffer(indices, 'uint32');
    let first = 0;
    order.forEach((ids, k) => {
      if (ids.length > 0) {
        if (mode === 'f') pass.draw(levels[k].indexCount, ids.length, 0, first);
        else pass.drawIndexed(levels[k].indexCount, ids.length, levels[k].indexWord, 0, first);
        drawn.draws++;
        drawn.levels[k] = ids.length;
        drawn.triangles += ids.length * levels[k].indexCount / 3;
      }
      first += ids.length;
    });
  }
  pass.end();
  return { encoder, drawn };
}

async function submit(device: GPUDevice, runtime: ClusterRuntime, encoder: GPUCommandEncoder): Promise<void> {
  device.queue.submit([encoder.finish()]);
  runtime.submitted();
  await device.queue.onSubmittedWorkDone();
}

/** Reads an rgba8unorm texture back, tightly packed. Checks only. */
async function readTexture(device: GPUDevice, texture: GPUTexture): Promise<Uint8Array> {
  const { width, height } = texture, row = Math.ceil((4 * width) / 256) * 256;
  const buffer = device.createBuffer({ size: row * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const padded = new Uint8Array(buffer.getMappedRange()), out = new Uint8Array(4 * width * height);
  for (let y = 0; y < height; y++) out.set(padded.subarray(y * row, y * row + 4 * width), 4 * width * y);
  buffer.destroy();
  return out;
}

interface Difference {
  /** Pixels covered in the reference (alpha above 0). */
  covered: number;
  /**
   * Pixels within one pixel of the reference's silhouette: a 3 × 3 neighbourhood with mixed coverage, or reaching past
   * the image's edge, where the silhouette may lie just outside the frame.
   */
  band: number;
  /** Covered in the reference, not in the image, outside the band: cracks. */
  missing: number;
  /** Covered in the image, not in the reference, outside the band. */
  extra: number;
  /** Pixels with a colour channel more than 1 apart (quantisation allows 1). */
  overOne: number;
  /** Pixels with a colour channel more than 8 apart (about 3%). */
  overEight: number;
  meanAbs: number;
  psnr: number;
  maxChannel: number;
  /** Where the first missing and extra pixels are, x and y, at most four each. */
  firstMissing: number[][];
  firstExtra: number[][];
}

/** Compares an image against a reference, both rgba8 with alpha 0 on the background. */
function compareImages(reference: Uint8Array, image: Uint8Array, width: number, height: number): Difference {
  const d: Difference = { covered: 0, band: 0, missing: 0, extra: 0, overOne: 0, overEight: 0, meanAbs: 0, psnr: Infinity, maxChannel: 0, firstMissing: [], firstExtra: [] };
  const covered = (img: Uint8Array, x: number, y: number) => img[4 * (y * width + x) + 3] > 0;
  let sum = 0, squares = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = 4 * (y * width + x), a = reference[p + 3] > 0, c = image[p + 3] > 0;
    if (a) d.covered++;
    let band = false;
    for (let dy = -1; dy <= 1 && !band; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height || covered(reference, nx, ny) !== a) { band = true; break; }
    }
    if (band) d.band++;
    else if (a && !c) {
      d.missing++;
      if (d.firstMissing.length < 4) d.firstMissing.push([x, y]);
    }
    else if (c && !a) {
      d.extra++;
      if (d.firstExtra.length < 4) d.firstExtra.push([x, y]);
    }
    let worst = 0;
    for (let k = 0; k < 3; k++) {
      const diff = Math.abs(reference[p + k] - image[p + k]);
      sum += diff; squares += diff * diff; worst = Math.max(worst, diff);
    }
    if (worst > 1) d.overOne++;
    if (worst > 8) d.overEight++;
    d.maxChannel = Math.max(d.maxChannel, worst);
  }
  const n = 3 * width * height;
  d.meanAbs = sum / n;
  d.psnr = squares === 0 ? Infinity : 10 * Math.log10((255 * 255) / (squares / n));
  return d;
}

const between = (random: () => number, a: number, b: number) => a + (b - a) * random();
const logBetween = (random: () => number, a: number, b: number) => Math.exp(between(random, Math.log(a), Math.log(b)));

/** Random cameras around a block: eyes mostly above the ground, at `distances` × `reach` from its centre. */
function randomCameras(count: number, seed: number, centre: readonly number[], reach: number, width: number, height: number,
  distances: readonly [number, number], taus: readonly [number, number]): { camera: Camera; tau: number }[] {
  const random = seeded(seed), list: { camera: Camera; tau: number }[] = [];
  for (let k = 0; k < count; k++) {
    const y = between(random, -0.25, 1), a = between(random, 0, 2 * Math.PI), r = Math.sqrt(1 - y * y);
    const distance = reach * logBetween(random, distances[0], distances[1]);
    const eye = [centre[0] + r * Math.cos(a) * distance, centre[1] + y * distance, centre[2] + r * Math.sin(a) * distance].map(Math.fround);
    const target = centre.map(c => c + between(random, -0.6, 0.6) * reach);
    list.push({ camera: { eye, target, fovY: between(random, 0.6, 1.2), near: Math.fround(0.01), width, height }, tau: Math.fround(logBetween(random, taus[0], taus[1])) });
  }
  return list;
}

/** The selector's view of a camera: the same float32 eye, direction, near plane and output size the GPU sees. */
function selectorView(camera: Camera): ClusterLodView {
  return { position: camera.eye, forward: basis(camera).forward.map(Math.fround), outputWidth: camera.width, outputHeight: camera.height,
    near: camera.near, projection: 'perspective', fovY: camera.fovY };
}

/**
 * The GPU error count, read the safe way: after the pixels, wait, draw twice more with waits, then read.
 * break=validation adds an unaligned write to the first of those draws, so the count must catch a late error.
 */
async function settledErrors(device: GPUDevice, frame: GPUBuffer, draw: () => Promise<void>): Promise<number> {
  for (let k = 0; k < 2; k++) {
    await delay(100);
    if (k === 0 && fault === 'validation') device.queue.writeBuffer(frame, 2, new Uint8Array(4));
    await draw();
  }
  await delay(100);
  await device.queue.onSubmittedWorkDone();
  return harness.gpuErrors.length;
}

async function runChecks(device: GPUDevice, assets: Assets, width: number, height: number, layout: Layout): Promise<void> {
  const { pool } = assets;
  // Field: four instances in a square, the second one moving, so both buckets are in use. Terrain: the one static
  // instance, and cameras at its open border (terrain.ts), where the simplifier's border vertices slide.
  const terrain = layout === 'terrain';
  const list = terrain ? [TERRAIN_INSTANCE] : fieldInstances(4).map((inst, k) => ({ ...inst, moving: k === 1 }));
  const scene = createScene(assets, list);
  const runtime = createClusterRuntime(device, { pool, instances: scene.instances, instanceCount: list.length, frame: scene.frame, buckets: BUCKETS, capacity: 65536, fault });
  const single = createTarget(device, width, height, 1), multi = createTarget(device, width, height, 4);
  const centre = [SPACING / 2, 0, SPACING / 2], reach = SPACING / Math.SQRT2 + pool.sphere.radius;
  const seed = number('seed', 0xc6c6);
  const cameras: { camera: Camera; tau: number; outside?: boolean }[] = terrain
    ? terrainBorderCameras(number('cameras', 200), seed, width, height)
    : randomCameras(number('cameras', 200), seed, centre, reach, width, height, [0.5, 12], [0.3, 1]);
  const overview: { camera: Camera; tau: number } = terrain
    ? { camera: terrainCorner(width, height), tau: 1 }
    : { camera: { eye: [-2.5, 2, -2.5].map(Math.fround), target: centre, fovY: 1, near: Math.fround(0.01), width, height }, tau: 1 };
  let frameNumber = 0;
  const render = async (mode: Mode, view: View, target: Target, r: ClusterRuntime = runtime) => {
    const { encoder } = encodeFrame(scene, r, mode, view, target, frameNumber++);
    await submit(device, r, encoder);
    return readTexture(device, output(target));
  };

  // τ = 0: every source triangle, so (c) equals (a) up to rounding, single-sample and 4× MSAA.
  const zero: unknown[] = [];
  for (const [k, cam] of [overview, ...cameras.slice(0, 3)].entries()) {
    for (const target of [single, multi]) {
      const view: View = { camera: cam.camera, tau: 0, t: k, culls: true };
      const d = compareImages(await render('a', view, target), await render('c', view, target), width, height);
      zero.push({ camera: k, samples: target.samples, ...d });
      if (d.overOne || d.missing || d.extra) fail(`τ = 0, camera ${k}, ${target.samples} samples: (c) differs from (a) at ${d.overOne} pixels, ${d.missing} missing, ${d.extra} extra`);
    }
  }
  harness.stats.tauZero = zero;

  // Cracks: coverage of (c) against (a) at random cameras and τ ≤ 1 pixel, outside a one-pixel silhouette band.
  runtime.history = [];
  const cracks = { layout, cameras: cameras.length, width, height, covered: 0, band: 0, missing: 0, extra: 0, camerasMissing: 0, camerasExtra: 0,
    worstMissing: { camera: -1, pixels: 0 }, worstExtra: { camera: -1, pixels: 0 }, overEight: 0, meanAbs: 0, triangleShare: [] as number[], camerasEmpty: 0,
    // Terrain only: the cameras outside the border, apart.
    outside: terrain ? { cameras: 0, covered: 0, band: 0, missing: 0, extra: 0 } : null, examples: [] as unknown[] };
  const sourceTriangles = pool.sourceTriangles * list.length;
  for (const [k, cam] of cameras.entries()) {
    const view: View = { camera: cam.camera, tau: cam.tau, t: k, culls: true };
    const d = compareImages(await render('a', view, single), await render('c', view, single), width, height);
    cracks.covered += d.covered; cracks.band += d.band; cracks.missing += d.missing; cracks.extra += d.extra; cracks.overEight += d.overEight;
    cracks.meanAbs += d.meanAbs / cameras.length;
    if (d.missing) cracks.camerasMissing++;
    if (d.extra) cracks.camerasExtra++;
    if (d.missing > cracks.worstMissing.pixels) cracks.worstMissing = { camera: k, pixels: d.missing };
    if (d.extra > cracks.worstExtra.pixels) cracks.worstExtra = { camera: k, pixels: d.extra };
    if ((d.missing || d.extra) && cracks.examples.length < 4) {
      cracks.examples.push({ camera: k, tau: cam.tau, outside: cam.outside ?? null, missing: d.missing, extra: d.extra, at: d.firstMissing, extraAt: d.firstExtra, eye: cam.camera.eye, target: cam.camera.target, fovY: cam.camera.fovY });
    }
    if (cracks.outside && cam.outside) {
      const o = cracks.outside;
      o.cameras++; o.covered += d.covered; o.band += d.band; o.missing += d.missing; o.extra += d.extra;
    }
  }
  await delay(50);
  const shares = (runtime.history ?? []).map(h => (h.triangles[0] + h.triangles[1]) / sourceTriangles).sort((x, y) => x - y);
  cracks.triangleShare = [shares[0], shares[Math.floor(shares.length / 2)], shares[shares.length - 1]];
  cracks.camerasEmpty = shares.filter(x => x === 0).length;
  runtime.history = null;
  harness.stats.cracks = cracks;
  if (cracks.missing) fail(`cracks: ${cracks.missing} pixels covered by (a) are uncovered by (c) outside the silhouette band, at ${cracks.camerasMissing} of ${cameras.length} cameras; first: ${JSON.stringify(cracks.examples.slice(0, 2))}`);
  if (terrain) {
    // Cull parity and overflow recovery do not depend on the border; they run on the field layout.
    const errors = await settledErrors(device, scene.frame, async () => { await render('c', { camera: overview.camera, tau: 1, t: 0, culls: true }, single); });
    if (errors) fail(`GPU errors: ${errors} (${harness.gpuErrors[0]})`);
    // show=<camera>,<mode>: the page's picture is that crack camera in that mode, to look at a failure.
    const [shown, mode] = (params.get('show') ?? '').split(',');
    if (shown) await render((mode ?? 'c') as Mode, { camera: cameras[Number(shown)].camera, tau: cameras[Number(shown)].tau, t: 0, culls: true }, single);
    present(device, output(single));
    return;
  }

  // Cull parity: the pairs the cull appends equal the TypeScript selector's cut per instance, culling off,
  // at the first cameras and at far ones where whole instances take the coarse shortcut.
  const selector = createClusterLodDagSelector(poolSelectionDag(pool));
  const C = pool.clusterCount;
  const producedBy = new Int32Array(C), belongsTo = new Int32Array(C);
  for (let c = 0; c < C; c++) {
    const r = pool.cluster(c);
    producedBy[c] = r.producedBy === NONE ? -1 : r.producedBy;
    belongsTo[c] = r.belongsTo === NONE ? -1 : r.belongsTo;
  }
  const far = randomCameras(20, seed + 1, centre, reach, width, height, [8, 600], [0.5, 16]);
  const parity = { cameras: 0, instances: 0, coarse: 0, pairs: 0, duplicates: 0, wrongBucket: 0, excused: 0, outside: 0, examples: [] as unknown[] };
  for (const [k, cam] of [...cameras.slice(0, 20), ...far].entries()) {
    const view: View = { camera: cam.camera, tau: cam.tau, t: k, culls: false };
    writeView(scene, view);
    const encoder = device.createCommandEncoder();
    runtime.cull(encoder, frameNumber++);
    await submit(device, runtime, encoder);
    const draws = new Uint32Array(await readBuffer(device, runtime.drawBuffer, 16 * BUCKETS));
    const pairs = new Uint32Array(await readBuffer(device, runtime.visibleBuffer(), 8 * runtime.capacity * BUCKETS));
    const gpu = list.map(() => new Uint8Array(C));
    for (let b = 0; b < BUCKETS; b++) {
      for (let j = 0; j < draws[4 * b + 1]; j++) {
        const i = pairs[2 * (b * runtime.capacity + j)], c = pairs[2 * (b * runtime.capacity + j) + 1];
        parity.pairs++;
        if ((list[i].moving ? 1 : 0) !== b) parity.wrongBucket++;
        if (gpu[i][c]) parity.duplicates++;
        gpu[i][c] = 1;
      }
    }
    parity.cameras++;
    const sv = selectorView(cam.camera);
    list.forEach((inst, i) => {
      const instance = { matrix: gpuMatrix(inst, view.t) };
      selector.select(sv, instance, cam.tau * (1 - BAND));
      const low = selector.accepted.slice();
      selector.select(sv, instance, cam.tau * (1 + BAND));
      const high = selector.accepted.slice();
      const cut = selector.select(sv, instance, cam.tau);
      const want = new Uint8Array(C);
      for (let n = 0; n < cut.count; n++) want[cut.clusters[n]] = 1;
      parity.instances++;
      if (cut.count === pool.roots.length && Array.from(pool.roots).every(c => want[c])) parity.coarse++;
      const inBand = (g: number) => g >= 0 && low[g] !== high[g];
      for (let c = 0; c < C; c++) {
        if (gpu[i][c] === want[c]) continue;
        if (inBand(producedBy[c]) || inBand(belongsTo[c])) parity.excused++;
        else {
          parity.outside++;
          if (parity.examples.length < 4) parity.examples.push({ camera: k, instance: i, cluster: c, gpu: gpu[i][c], typescript: want[c], tau: cam.tau });
        }
      }
    });
  }
  harness.stats.cullParity = parity;
  if (parity.outside || parity.duplicates || parity.wrongBucket) {
    fail(`cull parity: ${parity.outside} cluster decisions differ from the selector outside the band, ${parity.duplicates} duplicate and ${parity.wrongBucket} misfiled pairs`);
  }
  if (!parity.coarse) fail('cull parity: no instance took the coarse shortcut, so the case does not test it');

  // Overflow: a 32-pair capacity overflows, the delayed read grows it, and the image then equals a run with
  // room to spare.
  const small = createClusterRuntime(device, { pool, instances: scene.instances, instanceCount: list.length, frame: scene.frame, buckets: BUCKETS, capacity: 32, grow: fault !== 'nogrow', fault });
  small.history = [];
  const still: View = { camera: overview.camera, tau: 1, t: 0, culls: true };
  const capacityAt: number[] = [];
  const FRAMES = 12;
  for (let f = 0; f < FRAMES; f++) {
    const { encoder } = encodeFrame(scene, small, 'c', still, single, f);
    capacityAt.push(small.capacity);
    await submit(device, small, encoder);
    await delay(1);
  }
  await delay(50);
  const last = await readTexture(device, output(single));
  const overflowing = new Array<boolean | null>(FRAMES).fill(null);
  for (const h of small.history) if (h.frame < FRAMES) overflowing[h.frame] = Math.max(...h.pairs) > capacityAt[h.frame];
  const lastOverflow = overflowing.lastIndexOf(true);
  const recoveredAt = lastOverflow + 1;
  const reference = await render('c', still, single);
  const after = compareImages(reference, last, width, height);
  harness.stats.overflow = { capacityAt, overflowing, overflows: small.overflows, grownTo: small.grownTo, recoveredAt, unread: overflowing.filter(o => o === null).length, image: after };
  small.destroy();
  if (small.overflows === 0) fail('overflow: a 32-pair capacity did not overflow, so the case does not test recovery');
  if (lastOverflow === FRAMES - 1 || recoveredAt > 4 || overflowing.slice(recoveredAt).some(o => o !== false)) {
    fail(`overflow: not recovered within 4 frames (overflowing per frame: ${overflowing.map(o => o === null ? '?' : o ? 'x' : '.').join('')})`);
  }
  if (after.overOne || after.missing || after.extra) fail(`overflow: after recovery the image differs from an ample capacity at ${after.overOne} pixels`);

  const errors = await settledErrors(device, scene.frame, async () => { await render('c', still, single); });
  if (errors) fail(`GPU errors: ${errors} (${harness.gpuErrors[0]})`);
  present(device, output(single));
}

function median(values: readonly number[]): number {
  const s = [...values].sort((x, y) => x - y), n = s.length;
  return n === 0 ? NaN : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function spread(values: readonly number[]) {
  const s = [...values].sort((x, y) => x - y), at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  const m = median(s);
  return { median: m, p10: at(0.1), p90: at(0.9), mad: median(s.map(v => Math.abs(v - m))), n: s.length };
}

/** Counts draws and maps while the timed frames run. */
function spy() {
  const counts = { draws: 0, ringMaps: 0, otherMaps: 0 };
  const pass = GPURenderPassEncoder.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'];
  const saved = names.map(n => pass[n]);
  names.forEach((n, k) => { pass[n] = function (this: unknown, ...args: unknown[]) { counts.draws++; return saved[k].apply(this, args); }; });
  const buffer = GPUBuffer.prototype, map = buffer.mapAsync;
  buffer.mapAsync = function (this: GPUBuffer, ...args: Parameters<GPUBuffer['mapAsync']>) {
    if (this.label.startsWith('cull stats read')) counts.ringMaps++;
    else counts.otherMaps++;
    return map.apply(this, args);
  };
  return { counts, remove() { names.forEach((n, k) => { pass[n] = saved[k]; }); buffer.mapAsync = map; } };
}

async function runTiming(device: GPUDevice, assets: Assets, width: number, height: number, layout: Layout): Promise<void> {
  if (!device.features.has('timestamp-query')) throw new Error('timestamp-query is not available on this adapter');
  const { pool } = assets;
  const samples = number('msaa', 4), tau = number('tau', 1), frames = number('frames', 120), rounds = 3;
  const list = layout === 'terrain' ? [TERRAIN_INSTANCE] : fieldInstances(number('instances', 100));
  const scene = createScene(assets, list);
  const runtime = createClusterRuntime(device, { pool, instances: scene.instances, instanceCount: list.length, frame: scene.frame, buckets: BUCKETS, capacity: number('capacity', 4096), fault });
  const target = createTarget(device, width, height, samples);
  const modes = (params.get('modes') ?? 'a,b,c').split(',') as Mode[];
  if (!['a', 'b', 'c'].every(m => modes.includes(m as Mode))) throw new Error('modes must include a, b and c');
  const per = Math.ceil(frames / rounds);
  const viewAt = (t: number): View => ({ camera: layout === 'terrain' ? terrainCamera(t, width, height) : pathCamera(t, list.length, width, height), tau, t, culls: true });
  let frameNumber = 0;
  // Warm-up: pipelines, caches and the runtime's capacity.
  for (const mode of modes) for (let t = 0; t < 30; t++) await submit(device, runtime, encodeFrame(scene, runtime, mode, viewAt(t), target, frameNumber++).encoder);

  const total = rounds * per * modes.length;
  const querySet = device.createQuerySet({ type: 'timestamp', count: 4 * total });
  const slots: { mode: Mode; t: number; frame: number; cpu: number; draws: number; drawn: Drawn }[] = [];
  runtime.history = [];
  const overflowsBefore = runtime.overflows, capacityBefore = runtime.capacity;
  const watch = spy();
  for (let r = 0; r < rounds; r++) {
    for (const mode of r % 2 ? [...modes].reverse() : modes) {
      for (let i = 0; i < per; i++) {
        const t = r * per + i, base = 4 * slots.length, drawsBefore = watch.counts.draws, start = performance.now();
        const { encoder, drawn } = encodeFrame(scene, runtime, mode, viewAt(t), target, frameNumber, { set: querySet, base });
        device.queue.submit([encoder.finish()]);
        runtime.submitted();
        slots.push({ mode, t, frame: frameNumber++, cpu: performance.now() - start, draws: watch.counts.draws - drawsBefore, drawn });
        // Frames do not overlap, so each one's passes are timed alone.
        await device.queue.onSubmittedWorkDone();
      }
    }
  }
  watch.remove();
  await delay(100);

  const resolved = device.createBuffer({ size: 8 * 4 * total, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const encoder = device.createCommandEncoder();
  encoder.resolveQuerySet(querySet, 0, 4 * total, resolved, 0);
  device.queue.submit([encoder.finish()]);
  const stamps = new BigUint64Array(await readBuffer(device, resolved, 8 * 4 * total));
  let written = 0, quantised = 0;
  const ms = (k: number) => Number(stamps[k + 1] - stamps[k]) / 1e6;
  const results: Record<string, unknown> = {};
  const historyByFrame = new Map((runtime.history ?? []).map(h => [h.frame, h]));
  for (const mode of modes) {
    const mine = slots.map((s, k) => ({ ...s, k })).filter(s => s.mode === mode);
    const draw: number[] = [], cull: number[] = [], frame: number[] = [], roundsMedian: number[] = [];
    for (const s of mine) {
      const base = 4 * s.k;
      for (let q = mode === 'c' ? 0 : 2; q < 4; q++) {
        written++;
        if (stamps[base + q] % 100000n === 0n) quantised++;
      }
      const d = ms(base + 2), c = mode === 'c' ? ms(base) : 0;
      draw.push(d); cull.push(c); frame.push(c + d);
    }
    for (let r = 0; r < rounds; r++) roundsMedian.push(median(frame.slice(r * per, (r + 1) * per)));
    const triangles = mode === 'c'
      ? mine.map(s => historyByFrame.get(s.frame)).filter(h => h !== undefined).map(h => ({ slots: CLUSTER_VERTICES / 3 * (h.pairs[0] + h.pairs[1]), drawn: h.triangles[0] + h.triangles[1], pairs: h.pairs[0] + h.pairs[1] }))
      : mine.map(s => ({ slots: s.drawn.triangles, drawn: s.drawn.triangles, pairs: 0 }));
    results[mode] = {
      frameMs: spread(frame), drawMs: spread(draw), ...(mode === 'c' ? { cullMs: spread(cull) } : {}), roundMedians: roundsMedian,
      cpuMs: spread(mine.map(s => s.cpu)), drawsPerFrame: Math.max(...mine.map(s => s.draws)),
      inFrustum: mode === 'c' ? null : median(mine.map(s => s.drawn.inFrustum)),
      submittedTriangles: median(triangles.map(x => x.slots)), drawnTriangles: median(triangles.map(x => x.drawn)), ...(mode === 'c' ? { pairs: median(triangles.map(x => x.pairs)), reads: triangles.length } : {}),
      ...(mode === 'b' ? { levelUse: assets.baseline.levels.map((_, k) => median(mine.map(s => s.drawn.levels[k]))) } : {}),
    };
  }
  runtime.history = null;
  const a = results.a as { frameMs: { median: number } }, b = results.b as { frameMs: { median: number } };
  const c = results.c as { frameMs: { median: number }; cullMs: { median: number }; drawsPerFrame: number };
  harness.stats.timing = {
    width, height, samples, tau, layout, clusterCull: CLUSTER_CULL, instances: list.length, sourceTrianglesPerInstance: pool.sourceTriangles, framesPerMode: rounds * per, rounds,
    results, timestamps: { written, quantisedTo100us: quantised },
    maps: watch.counts, overflowsWhileTimed: runtime.overflows - overflowsBefore, capacity: [capacityBefore, runtime.capacity],
    gates: {
      noMapOnFramePath: watch.counts.otherMaps === 0,
      oneDrawPerBucket: c.drawsPerFrame <= BUCKETS,
      clusterAtMostHalfOfFull: c.frameMs.median <= 0.5 * a.frameMs.median,
      clusterBelowLevels: c.frameMs.median < b.frameMs.median,
      cullAtMostHalfMs: c.cullMs.median <= 0.5,
    },
  };

  // Image difference against (a), at three frames of the path.
  const images: unknown[] = [];
  for (const t of [0, Math.floor(rounds * per / 2), rounds * per - 1]) {
    const view = viewAt(t), shots: Partial<Record<Mode, Uint8Array>> = {};
    for (const mode of modes) {
      await submit(device, runtime, encodeFrame(scene, runtime, mode, view, target, frameNumber++).encoder);
      shots[mode] = await readTexture(device, output(target));
    }
    images.push({ t, b: compareImages(shots.a!, shots.b!, width, height), c: compareImages(shots.a!, shots.c!, width, height), ...(shots.f ? { f: compareImages(shots.a!, shots.f, width, height) } : {}) });
  }
  harness.stats.images = images;
  const errors = await settledErrors(device, scene.frame, async () => { await submit(device, runtime, encodeFrame(scene, runtime, 'c', viewAt(0), target, frameNumber++).encoder); });
  if (errors) fail(`GPU errors: ${errors} (${harness.gpuErrors[0]})`);
  present(device, output(target));
}

let context: GPUCanvasContext | null = null;

/** Shows the last image on the page's canvas. */
function present(device: GPUDevice, texture: GPUTexture): void {
  if (!context) return;
  const canvas = context.canvas as HTMLCanvasElement;
  if (canvas.width !== texture.width || canvas.height !== texture.height) {
    canvas.width = texture.width;
    canvas.height = texture.height;
  }
  context.configure({ device, format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST, alphaMode: 'opaque' });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToTexture({ texture }, { texture: context.getCurrentTexture() }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
}

async function main(): Promise<void> {
  checkFault(fault);
  const device = await gpuDevice(['timestamp-query']);
  context = (document.querySelector('canvas')?.getContext('webgpu') ?? null) as GPUCanvasContext | null;
  const run = params.get('run') ?? 'check';
  const [width, height] = (params.get('size') ?? (run === 'time' ? '1920x1080' : '960x540')).split('x').map(Number);
  const name = params.get('fixture') ?? 'field';
  const layout = params.get('layout') ?? 'field';
  if (layout !== 'field' && layout !== 'terrain') throw new Error(`Unknown layout ${layout}`);
  if (layout === 'terrain' && name !== 'terrain') throw new Error('layout=terrain needs fixture=terrain: its cameras stand on that ground');
  const assets = await loadAssets(device, name);
  const { pool, baseline } = assets;
  harness.stats.fault = fault;
  harness.stats.fixture = {
    name, sourceTriangles: pool.sourceTriangles, groups: pool.groupCount, clusters: pool.clusterCount, roots: pool.roots.length, radius: pool.sphere.radius,
    poolBytes: pool.words.byteLength, levels: baseline.levels.map(l => ({ triangles: l.indexCount / 3, error: l.error })),
  };
  if (run === 'time') await runTiming(device, assets, width, height, layout);
  else await runChecks(device, assets, width, height, layout);
  finish();
}

main().catch(e => { failure(e); finish(); });
