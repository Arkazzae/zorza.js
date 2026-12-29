// Cluster cuts that change level while the camera pans at half render scale, against the ordinary mesh: the motion the
// temporal pass reads, the picture it resolves, and the silhouette of cluster and fixed cuts at one projected error.
// On WebGPU the temporal pass is zorzajs/upscale; WebGL 2 has its own TAA. Both draw moving cluster lists a second
// time with the previous transforms.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildClusterMesh, type ClusterMesh } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import { clusterIndices } from '../../src/core/cluster-lod.ts';
import { createDiagnostics, type DiagnosticView } from '../../src/devtools/index.ts';
import { createEngine, type Camera, type Engine, type MeshDesc, type Scene } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 360, FRAMES = 96;
const FOV = 1;

/** A closed bumpy sphere of 2 · around · (across − 1) triangles, radius about 1. */
function rock(around: number, across: number) {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const at = (i: number, j: number) => j === 0 ? 0 : j === across ? 1 : 2 + (j - 1) * around + i % around;
  const point = (theta: number, phi: number) => {
    const r = 1 + 0.06 * Math.sin(7 * theta) * Math.sin(phi) * Math.sin(5 * phi);
    const x = Math.sin(phi) * Math.cos(theta), y = Math.cos(phi), z = -Math.sin(phi) * Math.sin(theta);
    positions.push(r * x, r * y, r * z);
    normals.push(x, y, z);
    uvs.push(theta / (2 * Math.PI), phi / Math.PI);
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
    uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices) };
}

const source = rock(192, 128);
const cluster = (pixelError: number): ClusterMesh => buildClusterMesh(source, { clusterTriangles: 64, groupClusters: 8, pixelError });
const raf = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
let clock = 0, gpuErrors = 0;

interface Run {
  readonly engine: Engine;
  readonly canvas: HTMLCanvasElement;
  readonly camera: Camera;
  readonly scene: Scene;
  readonly mover: ReturnType<Scene['add']>;
  readonly motion: DiagnosticView;
}

/** A half-scale engine with the temporal pass of its backend, a still placement of the mesh and a moving one. */
async function open(mesh: MeshDesc): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', msaa: 1, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error('Asked for ' + backend + ', got ' + engine.backend);
  const diagnostics = createDiagnostics(engine);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, renderScale: 0.5, taa: true });
  const scene = await engine.createScene({ meshes: [mesh],
    textures: [await bitmapTexture('bands', 'color', 256, checker(16, 256, [216, 176, 112], [57, 74, 106]))],
    materials: [{ color: [1, 1, 1], roughness: 0.8, colorTexture: 0 }],
    lights: [{ kind: 'directional', direction: [-0.4, -0.6, -1], color: [1, 1, 1], intensity: 3, castShadows: false }],
    statics: [{ mesh: 0, position: [-1.25, 0, 0] }] }, { dynamicCapacity: 4 });
  if (backend === 'webgpu') await createUpscaler(scene);
  scene.clearColor.set([0, 0, 0]);
  const mover = scene.add(0, { position: [1.25, 0, 0] });
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], fovY: FOV });
  return { engine, canvas, camera, scene, mover, motion: await diagnostics.open('motion') };
}

/** A pan that closes in and backs away, so both placements change level, while one of them moves and turns. */
function pose(r: Run, f: number): void {
  const x = 0.6 * Math.sin(0.07 * f), distance = 5 - 2.4 * Math.sin(0.065 * f);
  r.camera.position.set([x, 0.25, distance]);
  r.camera.target.set([x * 0.5, 0, 0]);
  r.mover.position.set(1.25, 0.35 * Math.sin(0.15 * f), 0);
  r.mover.rotation.set(0, 0.03 * f, 0);
}

interface Frame { readonly pixels: Uint8ClampedArray; readonly vectors: Float32Array; readonly width: number; readonly triangles: number }

async function step(r: Run, f: number): Promise<Frame> {
  pose(r, f);
  const now = await raf();
  clock = Math.max(clock + 1000 / 60, now);
  let pixels!: Uint8ClampedArray;
  const [image] = await r.motion.capture(() => {
    r.engine.frame(r.scene, r.camera, clock);
    pixels = readCanvas(r.canvas);
  });
  gpuErrors += r.engine.stats.gpuErrors;
  harness.frame++;
  return { pixels, vectors: image.vectors!, width: image.width, triangles: r.engine.stats.triangles };
}

/**
 * Pixels of the render rectangle whose motion neither pixel of `b` next to it has within a quarter pixel: a silhouette
 * that moved by one render pixel is allowed, a surface that moves differently is not.
 */
function disagreeing(a: Frame, b: Frame, rw: number, rh: number): number {
  let n = 0;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const p = 2 * (y * a.width + x), vx = a.vectors[p], vy = a.vectors[p + 1];
      let found = false;
      for (let j = -1; j <= 1 && !found; j++) {
        for (let i = -1; i <= 1 && !found; i++) {
          const q = 2 * (Math.min(rh - 1, Math.max(0, y + j)) * b.width + Math.min(rw - 1, Math.max(0, x + i)));
          found = Math.abs(vx - b.vectors[q]) <= 0.25 && Math.abs(vy - b.vectors[q + 1]) <= 0.25;
        }
      }
      if (!found) n++;
    }
  }
  return n;
}

/** Mean difference of the channels, of 255, over pixels either picture drew, and how many differ by more than 48. */
function difference(a: Uint8ClampedArray, b: Uint8ClampedArray): { mean: number; far: number } {
  let sum = 0, drawn = 0, far = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] + a[i + 1] + a[i + 2] + b[i] + b[i + 1] + b[i + 2] === 0) continue;
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    sum += d;
    drawn++;
    if (d > 48) far++;
  }
  return { mean: sum / Math.max(1, drawn), far: far / Math.max(1, drawn) };
}

async function motion(): Promise<void> {
  const full = await open(buildMesh(source)), cut = await open(cluster(1)), coarse = await open(cluster(24));
  const rw = W / 2, rh = H / 2;
  let switches = 0, triangles = 0, wrong = 0, worst = 0, control = 0, fastest = 0, invalid = 0;
  let mean = 0, far = 0, coarseMean = 0, coarseFar = 0, last: Frame | undefined;
  let luma = 0, coarseTriangles = 0, fullTriangles = 0, switchedSum = 0, steadySum = 0;
  // Warm up: the temporal pass's code and targets arrive over the first frames, and a capture needs them.
  for (let f = -24; f < 0; f++) {
    for (const r of [full, cut, coarse]) {
      pose(r, f);
      await raf();
      r.engine.frame(r.scene, r.camera, clock += 1000 / 60);
    }
  }
  for (let f = -1; f < FRAMES; f++) {
    const reference = await step(full, f), a = await step(cut, f), b = await step(coarse, f);
    if (f < 0) { triangles = a.triangles; last = reference; continue; }
    const switched = a.triangles !== triangles;
    if (switched) switches++;
    triangles = a.triangles;
    const n = disagreeing(a, reference, rw, rh);
    wrong += n;
    worst = Math.max(worst, n);
    control += disagreeing(a, last!, rw, rh);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const p = 2 * (y * a.width + x);
        if (a.vectors[p] >= 9999) invalid++;
        else fastest = Math.max(fastest, Math.hypot(a.vectors[p], a.vectors[p + 1]));
      }
    }
    for (let i = 1; i < reference.pixels.length; i += 4) luma = Math.max(luma, reference.pixels[i]);
    coarseTriangles += b.triangles;
    fullTriangles += reference.triangles;
    const d = difference(a.pixels, reference.pixels), c = difference(b.pixels, reference.pixels);
    mean = Math.max(mean, d.mean);
    if (switched) switchedSum += d.mean;
    else steadySum += d.mean;
    far = Math.max(far, d.far);
    coarseMean = Math.max(coarseMean, c.mean);
    coarseFar = Math.max(coarseFar, c.far);
    last = reference;
  }
  const pixels = FRAMES * rw * rh;
  check('the temporal pass runs at half scale', cut.engine.stats.renderWidth === rw,
    { renderWidth: cut.engine.stats.renderWidth });
  check('the cuts change level during the pan', switches >= 20, { switches, frames: FRAMES });
  check('every frame has the ordinary mesh\'s motion, up to a silhouette pixel', wrong <= pixels * 2e-4 && invalid === 0,
    { wrong, worstFrame: worst, invalid, fastest: +fastest.toFixed(2) });
  check('the motion comparison can fail: the frame before moved differently', control > 20 * Math.max(wrong, FRAMES),
    { control, wrong });
  check('the resolved picture stays near the ordinary mesh\'s through every switch', mean <= 6 && far <= 0.03,
    { mean: +mean.toFixed(2), far: +far.toFixed(4) });
  // A switch the temporal pass amplified, by rejecting or smearing history, would stand out against the steady frames.
  const atSwitch = switchedSum / Math.max(1, switches), steady = steadySum / Math.max(1, FRAMES - switches);
  check('a frame that changes level differs no more than one that does not', atSwitch <= 1.25 * steady + 0.5,
    { atSwitch: +atSwitch.toFixed(2), steady: +steady.toFixed(2), switches, steadyFrames: FRAMES - switches });
  check('the picture comparison can fail: a cut of 24 pixels of error is told apart', coarseMean > 1.5 * mean && coarseFar > 1.5 * far,
    { coarseMean: +coarseMean.toFixed(2), coarseFar: +coarseFar.toFixed(4), luma, coarseTriangles, fullTriangles });
  coarse.engine.destroy();
  coarse.canvas.remove();
  // The last pair stays on the page: the ordinary mesh above the cluster cut.
  for (const r of [full, cut]) r.motion.close();
}

/** Pixels where two coverage masks differ and `a` has one value all round at `reach` pixels: off its silhouette. */
function offSilhouette(a: Uint8Array, b: Uint8Array, reach: number): number {
  let n = 0;
  for (let p = 0; p < a.length; p++) {
    if (a[p] === b[p]) continue;
    const x = p % W, y = (p / W) | 0;
    let edge = false;
    for (let j = -reach; j <= reach && !edge; j++) {
      for (let i = -reach; i <= reach && !edge; i++) {
        const u = x + i, v = y + j;
        edge = u >= 0 && v >= 0 && u < W && v < H && a[v * W + u] !== a[p];
      }
    }
    if (!edge) n++;
  }
  return n;
}

/** The coarsest error that projects within `tau` pixels at this distance: one cut for the whole instance. */
function fixedError(mesh: ClusterMesh, distance: number, tau: number): number {
  const lod = mesh.clusterLod!, closest = distance - lod.radius, radial = lod.radius / closest;
  const perUnit = H / (2 * Math.tan(FOV / 2));
  let best = 0;
  for (let i = 4; i < lod.groups.length; i += 5) {
    const e = lod.groups[i];
    if (e > best && e / closest * perUnit * Math.sqrt(1 + radial * radial) <= tau) best = e;
  }
  return best;
}

function fixedCut(mesh: ClusterMesh, error: number): MeshDesc {
  const ids = clusterIndices(mesh.clusterLod!, meshIndices(mesh), error);
  return { ...mesh, clusterLod: undefined, indexFormat: 'uint32', indices: new Uint8Array(ids.buffer),
    submeshes: [{ firstIndex: 0, indexCount: ids.length, material: 0 }] };
}

async function silhouettes(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', msaa: 1 });
  Object.assign(engine.post, { dither: 0, bloom: 0, autoExposure: false, toneMapper: 'none' });
  engine.post.directOutput = false;
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], fovY: FOV });
  const draw = async (mesh: MeshDesc, distance: number) => {
    const scene = await engine.createScene({ meshes: [mesh], materials: [{ color: [1, 1, 1], unlit: true }], statics: [{ mesh: 0 }] });
    scene.clearColor.set([0, 0, 0]);
    camera.position.set([0, 0, distance]);
    await raf();
    engine.frame(scene, camera, clock += 1000 / 60);
    const px = readCanvas(canvas);
    gpuErrors += engine.stats.gpuErrors;
    const mask = new Uint8Array(W * H);
    for (let p = 0; p < mask.length; p++) mask[p] = +(px[4 * p] > 127);
    const triangles = engine.stats.triangles;
    scene.destroy();
    return { mask, triangles };
  };
  const mesh = cluster(1), source3 = buildMesh(source);
  const rows: string[] = [];
  let clusterOff = 0, fixedOff = 0, coarseOff = 0, clusterTriangles = 0, fixedTriangles = 0, fullTriangles = 0;
  for (const distance of [2.2, 3, 4.5, 7, 12]) {
    const full = await draw(source3, distance);
    const clusters = await draw(mesh, distance);
    const fixed = await draw(fixedCut(mesh, fixedError(mesh, distance, 1)), distance);
    const coarse = await draw(fixedCut(mesh, fixedError(mesh, distance, 64)), distance);
    // One pixel of projected error and one of rasterisation.
    clusterOff += offSilhouette(full.mask, clusters.mask, 2);
    fixedOff += offSilhouette(full.mask, fixed.mask, 2);
    coarseOff += offSilhouette(full.mask, coarse.mask, 2);
    clusterTriangles += clusters.triangles;
    fixedTriangles += fixed.triangles;
    fullTriangles += full.triangles;
    rows.push(`${distance}: ${full.triangles}/${fixed.triangles}/${clusters.triangles}`);
  }
  check('cluster and fixed cuts at one pixel of error keep the silhouette', clusterOff === 0 && fixedOff === 0, { clusterOff, fixedOff });
  check('the silhouette comparison can fail at 64 pixels of error', coarseOff > 0, { coarseOff });
  check('both cuts draw less than the mesh', clusterTriangles < fullTriangles && fixedTriangles < fullTriangles,
    { fullTriangles, fixedTriangles, clusterTriangles, byDistance: rows.join(', ') });
  engine.destroy();
  canvas.remove();
}

async function run(): Promise<void> {
  await silhouettes();
  await motion();
  harness.stats.backend = backend;
  check('no GPU error', gpuErrors === 0, { errors: gpuErrors });
  finishChecks();
  // tools/shot.ts waits for frames after readiness.
  for (;;) { await raf(); harness.frame++; }
}

harness.stats.checks = checks;
run().catch(error => fail(String(error instanceof Error ? error.stack : error)));
