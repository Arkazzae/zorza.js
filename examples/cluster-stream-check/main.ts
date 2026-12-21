// Group-paged clusters against a fully resident copy of the same pool, held to the same eligible groups: every frame
// while pages arrive late, fail or arrive damaged must give the same picture, so the same coverage and depth.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildClusterMesh, ClusterGroupStream, packClusterGroups, type ClusterMesh } from '../../src/cluster-lod/index.ts';
import { createEngine, type Camera, type Engine, type MeshDesc, type Scene } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 360;
const BACKGROUND = [1, 0, 1];

/** A closed bumpy sphere of 2 · around · (across − 1) triangles. */
function rock(around: number, across: number) {
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  const at = (i: number, j: number) => j === 0 ? 0 : j === across ? 1 + around * (across - 1) : 2 + ((j - 1) * around + i % around) - 1;
  const point = (theta: number, phi: number) => {
    const r = 1 + 0.06 * Math.sin(7 * theta) * Math.sin(phi) * Math.sin(5 * phi);
    const x = Math.sin(phi) * Math.cos(theta), y = Math.cos(phi), z = -Math.sin(phi) * Math.sin(theta);
    positions.push(r * x, r * y, r * z);
    normals.push(x, y, z);
  };
  point(0, 0);
  point(0, Math.PI);
  for (let j = 1; j < across; j++) for (let i = 0; i < around; i++) point(2 * Math.PI * i / around, Math.PI * j / across);
  for (let j = 0; j < across; j++) {
    for (let i = 0; i < around; i++) {
      const a = at(i, j), b = at(i, j + 1), c = at(i + 1, j + 1), d = at(i + 1, j);
      if (j > 0) indices.push(a, b, d);
      if (j < across - 1) indices.push(d, b, c);
    }
  }
  return { name: 'rock', positions: Float32Array.from(positions), normals: Float32Array.from(normals),
    uvs: new Float32Array(positions.length / 3 * 2), indices: Uint32Array.from(indices) };
}

interface View {
  readonly engine: Engine;
  readonly canvas: HTMLCanvasElement;
  readonly camera: Camera;
  frames: number;
}

async function view(temporal: boolean): Promise<View> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error('Asked for ' + backend + ', got ' + engine.backend);
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.bloom = 0;
  engine.post.renderScale = temporal ? 0.5 : 1;
  engine.post.taa = temporal;
  return { engine, canvas, camera: engine.createCamera({ position: [0, 0, 3], target: [0, 0, 0] }), frames: 0 };
}

const errors = { gpu: 0 };

function draw(v: View, scene: Scene): Uint8ClampedArray {
  v.engine.frame(scene, v.camera, ++v.frames * 1000 / 60);
  errors.gpu += v.engine.stats.gpuErrors;
  harness.frame++;
  return readCanvas(v.canvas);
}

/** Unlit with dense fog along the view axis, so a pixel's colour is its depth and the background is magenta. */
async function scene(v: View, mesh: MeshDesc): Promise<Scene> {
  const s = await v.engine.createScene({ meshes: [mesh], materials: [{ color: [0, 0, 0], unlit: true }], statics: [{ mesh: 0 }] },
    { fog: { space: 'srgb', color: [1, 1, 1], density: 0.7 } });
  s.clearColor.set(BACKGROUND);
  return s;
}

/** Magenta pixels with drawn pixels on all four sides. The moving instance can enclose one against the rock. */
function holes(px: Uint8ClampedArray): number {
  const clear = (x: number, y: number) => px[4 * (y * W + x)] === 255 && px[4 * (y * W + x) + 1] === 0;
  let n = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (clear(x, y) && !clear(x - 1, y) && !clear(x + 1, y) && !clear(x, y - 1) && !clear(x, y + 1)) n++;
    }
  }
  return n;
}

const tick = () => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); });

const BUDGET = 64 << 20;
/** Places around a mesh of radius about 1, near enough for every group there to be asked for. */
const SIDES = [[1.05, 0, 0], [-1.05, 0, 0], [0, 1.05, 0.01], [0, -1.05, 0.01], [0, 0, 1.05], [0, 0, -1.05]];

/** A stream with every page resident: its pool is the fully resident mesh. */
async function resident(mesh: ClusterMesh): Promise<ClusterGroupStream> {
  const { manifest, pages } = packClusterGroups(mesh, 8192);
  const stream = await ClusterGroupStream.open(manifest, async i => pages[i],
    { budgetBytes: BUDGET, maxInFlight: 64, uploadBytesPerFrame: 16 << 20 });
  const filler = await view(false), s = await scene(filler, stream.mesh);
  // A group behind a coarse one is not asked for until its parent is in, so go round until all are.
  for (let i = 0; i < 600 && stream.residentPages < stream.pageCount; i++) {
    filler.camera.position.set(SIDES[Math.floor(i / 4) % SIDES.length]);
    draw(filler, s);
    stream.update();
    await tick();
  }
  check('a resident pool holds every page', stream.residentPages === stream.pageCount,
    { resident: stream.residentPages, pages: stream.pageCount });
  s.destroy();
  filler.engine.destroy();
  filler.canvas.remove();
  return stream;
}

/** The orbit both engines follow: a pan round the mesh that closes in, so cuts change level on the way. */
function pan(v: View, frame: number): void {
  const a = 0.012 * frame, d = 3.4 - 1.9 * Math.min(1, frame / 160);
  v.camera.position.set([d * Math.sin(a), 0.3, d * Math.cos(a)]);
}

/**
 * Draws a paged mesh while its pages arrive up to six frames late, one read in eight missing and one in eight short,
 * beside the fully resident pool held to the same eligible groups.
 */
async function faults(mesh: ClusterMesh, temporal: boolean): Promise<void> {
  // The pan also runs over budget: a quarter of the pages have a slot, so slots are reused while it is compared.
  const label = temporal ? 'pan at 50% temporal scale over budget' : 'still scale';
  const full = await resident(mesh);
  const { manifest, pages } = packClusterGroups(mesh, 8192);
  const slot = Math.max(...manifest.pages.map(p => p.vertexCount)) * 24 + Math.max(...manifest.pages.map(p => p.indexCount)) * 4;
  const budget = temporal ? manifest.groupCount * 40 + manifest.clusterCount * 16 + 6 * manifest.pageBytes +
    Math.ceil(manifest.pages.length / 4) * slot : BUDGET;
  const random = rng(11), hierarchy = manifest.hierarchyChecksums.length;
  let open = false, failed = 0;
  const stream = await ClusterGroupStream.open(manifest, async page => {
    if (page < hierarchy || !open) return pages[page];
    for (let k = Math.floor(random() * 6); k > 0; k--) await tick();
    const roll = random();
    if (roll < 0.125) { failed++; throw new Error('missing'); }
    if (roll < 0.25) { failed++; return pages[page].subarray(2); }
    return pages[page];
  }, { budgetBytes: budget, maxInFlight: 6 });
  open = true;

  const streamed = await view(temporal), reference = await view(temporal);
  const live = await scene(streamed, stream.mesh), whole = await scene(reference, full.mesh);
  const movers = [live, whole].map(s => s.add(0, { position: [1.9, 0, -0.5], scale: 0.5 }));
  const here = stream.mesh.clusterLod!.residency!.eligible, there = full.mesh.clusterLod!.residency!.eligible;
  let differing = 0, worst = '', holed = 0, coarse = 0, switched = 0, before = 0, peakUpload = 0, over = 0, peakMs = 0;
  for (let frame = 0; frame < 240; frame++) {
    for (const v of [streamed, reference]) pan(v, frame);
    // A moving instance, so the velocity pass draws the changing cuts with the previous transforms.
    for (const m of movers) m.position.set(1.9, 0.4 * Math.sin(0.08 * frame), -0.5);
    there.set(here);
    const a = draw(streamed, live), b = draw(reference, whole);
    const d = diffImages(a, b, W);
    if (d.pixels) { differing++; if (!worst) worst = `frame ${frame}: ${d.pixels} pixels, ${d.at}`; }
    holed += Math.max(0, holes(a) - holes(b));
    const triangles = streamed.engine.stats.triangles;
    if (triangles !== before) switched++;
    before = triangles;
    if (!stream.settled) coarse++;
    const start = performance.now();
    stream.update();
    peakMs = Math.max(peakMs, performance.now() - start);
    peakUpload = Math.max(peakUpload, stream.uploadBytes);
    over = Math.max(over, stream.poolBytes + stream.inFlightBytes - budget);
    await tick();
  }
  check(`${label}: late, missing and short pages give the fully resident mesh's picture at the same cut`,
    differing === 0, { differing, worst });
  check(`${label}: no enclosed background the resident mesh does not have`, holed === 0, { holes: holed });
  check(`${label}: the run saw faults, coarse frames and level switches`,
    failed > 0 && coarse > 0 && switched > 5 && stream.failedReads === failed,
    { failed, coarse, switched, failedReads: stream.failedReads, fallbackFrames: stream.fallbackFrames });
  if (temporal) {
    check(`${label}: slots were reused`, stream.evictedPages > 0 && stream.slotCount < stream.pageCount,
      { evicted: stream.evictedPages, slots: stream.slotCount, pages: stream.pageCount });
  }
  check(`${label}: the budget holds and uploads stay under the cap`, over <= 0 && peakUpload <= 512 * 1024 && peakUpload > 0,
    { peakUpload, over, residentBytes: stream.residentBytes, poolBytes: stream.poolBytes, peakUpdateMs: stream.peakUpdateMs, peakMs });
  stream.destroy();
  // The last pair stays on the page: the paged mesh above the fully resident one.
  if (!temporal) for (const v of [streamed, reference]) { v.engine.destroy(); v.canvas.remove(); }
  full.destroy();
}

/** At zero error with every page resident, the lit picture is the ordinary mesh's. */
async function exact(source: ReturnType<typeof rock>): Promise<void> {
  const mesh = buildClusterMesh(source, { clusterTriangles: 64, groupClusters: 8, pixelError: 0 });
  const stream = await resident(mesh), v = await view(false);
  const lit = async (geometry: MeshDesc) => {
    const s = await v.engine.createScene({ meshes: [geometry], materials: [{ color: [0.8, 0.5, 0.2], roughness: 0.7 }],
      lights: [{ kind: 'directional', direction: [-0.4, -0.6, -1], color: [1, 1, 1], intensity: 3 }],
      statics: [{ mesh: 0 }] });
    draw(v, s);
    const picture = draw(v, s), triangles = v.engine.stats.triangles;
    s.destroy();
    return { picture, triangles };
  };
  v.camera.position.set([0.4, 0.5, 2.4]);
  const ordinary = await lit(buildMesh(source)), paged = await lit(stream.mesh);
  const d = diffImages(ordinary.picture, paged.picture, W);
  check('zero error with every page resident is the ordinary mesh', d.pixels === 0 && ordinary.triangles === paged.triangles,
    { ...d, ordinary: ordinary.triangles, paged: paged.triangles });
  v.engine.destroy();
  v.canvas.remove();
  stream.destroy();
}

async function run(): Promise<void> {
  const source = rock(192, 128);
  await exact(source);
  const mesh = buildClusterMesh(source, { clusterTriangles: 64, groupClusters: 8 });
  await faults(mesh, false);
  await faults(mesh, true);
  harness.stats.backend = backend;
  check('no GPU error', errors.gpu === 0, { errors: errors.gpu });
  finishChecks();
  // tools/shot.ts waits for frames after readiness.
  for (;;) { await tick(); harness.frame++; }
}

harness.stats.checks = checks;
run().catch(error => fail(String(error instanceof Error ? error.stack : error)));
