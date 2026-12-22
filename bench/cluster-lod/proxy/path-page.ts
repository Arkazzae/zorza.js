// The proxy under the path tracer of zorzajs/gi/gpu: for each scene of scenes.ts, the camera image with the dense mesh
// against the image with a cut of its cluster DAG in its place, at rising sample counts.
//
//   bias(f)  = RMS(proxy at 16,384 samples − full at 16,384 samples), same seed
//   noise(N) = RMS(full at N samples of another seed − full at 16,384 samples)
//
// A cut is acceptable at N samples when bias(f) ≤ noise(N). Both are taken over two sets of pixels and divided by the
// set's mean reference luminance: "image", every pixel the mesh changes, and "lighting", those of them no primary ray
// of which sees the mesh. The second is the bias a proxy used only for secondary rays would have.
import { buildClusterLodDag } from '../../../src/cluster-lod/dag/build.ts';
import { createPathTracer } from '../../../src/gi/gpu.ts';
import type { DiffuseGiMesh, DiffuseGiOptions } from '../../../src/gi/index.ts';
import { sphereMesh, torusMesh } from '../gpu/fixtures.ts';
import { tubeMesh } from '../quality/fixtures.ts';
import type { ClusterLodMesh } from '../types.ts';
import { proxyCut } from './proxy.ts';
import { placeMesh, SCENES, sceneOptions, sourceSphere, type SceneSpec } from './scenes.ts';

const WIDTH = 256, HEIGHT = 144, PIXELS = WIDTH * HEIGHT, REFERENCE = 16384, COUNTS = [16, 64, 256, 1024, 4096];
const FRACTIONS = [1 / 32, 1 / 128, 2 ** -9.5, 1 / 2048];
const CAMERA = { position: [-1, 1.7, 6.2], target: [-1.9, 0.8, 0.8], up: [0, 1, 0], fovY: 0.75 };
const SKY = [0.1, 0.12, 0.16];
const DENSE: Record<string, () => ClusterLodMesh> = {
  sphere: () => sphereMesh(6, 0x51ab), torus: () => torusMesh(250, 200, 0x7041), tube: () => tubeMesh(224, 224, 0x7b0e),
};
/** A scene of the gate, or one with its mesh scaled unequally about its placement. */
interface Case extends SceneSpec { readonly stretch?: readonly [number, number, number] }
const CASES: readonly Case[] = [
  ...SCENES,
  { ...SCENES.find(s => s.name === 'torus 1.5 cells')!, name: 'torus 1.5 cells, scaled 1 × 1.8 × 1', stretch: [1, 1.8, 1] },
];

const round = (v: number): number => Number(v.toPrecision(3));

function stretched(mesh: DiffuseGiMesh, stretch: Case['stretch']): DiffuseGiMesh {
  if (!stretch) return mesh;
  return { ...mesh, positions: Float32Array.from(mesh.positions, (v, i) => v * stretch[i % 3]) };
}

async function image(device: GPUDevice, options: DiffuseGiOptions, seed: number, counts: readonly number[],
  mask?: number): Promise<{ images: Float32Array[]; seen: Uint8Array }> {
  const tracer = await createPathTracer(device, { meshes: options.meshes, lights: options.lights, sky: SKY },
    { width: WIDTH, height: HEIGHT, seed, bounces: 3, pathsPerStep: 2 ** 20 });
  const images: Float32Array[] = [];
  for (const count of counts) {
    await tracer.accumulate(CAMERA, count);
    images.push(Float32Array.from((await tracer.read()).radiance));
  }
  const seen = new Uint8Array(PIXELS);
  if (mask !== undefined) {
    // Only the mesh emits this much red, and only a primary ray brings all of it back.
    tracer.setMeshEmission(mask, [1e6, 0, 0]);
    await tracer.accumulate(CAMERA, 64);
    const { radiance } = await tracer.read();
    for (let p = 0; p < PIXELS; p++) if (radiance[p * 3] > 1e4) seen[p] = 1;
  }
  tracer.destroy();
  return { images, seen };
}

const luminance = (data: Float32Array, p: number): number =>
  0.2126 * data[p * 3] + 0.7152 * data[p * 3 + 1] + 0.0722 * data[p * 3 + 2];

/** RMS of the luminance difference over the reference's mean luminance, on `pixels`. */
function error(a: Float32Array, reference: Float32Array, pixels: readonly number[]): number {
  let sum = 0, mean = 0;
  for (const p of pixels) {
    sum += (luminance(a, p) - luminance(reference, p)) ** 2;
    mean += luminance(reference, p);
  }
  return round(Math.sqrt(sum / pixels.length) / (mean / pixels.length));
}

async function scene(device: GPUDevice, spec: Case, mesh: ClusterLodMesh): Promise<object> {
  const dag = buildClusterLodDag({ positions: mesh.positions, normals: mesh.normals, uvs: mesh.uvs, indices: mesh.indices, material: 0 });
  const source = sourceSphere(mesh.positions, mesh.indices);
  const place = (positions: Float32Array, indices: Uint32Array): DiffuseGiOptions =>
    sceneOptions(spec, stretched(placeMesh(positions, indices, source, spec), spec.stretch), 64);
  const full = place(mesh.positions as Float32Array, mesh.indices as Uint32Array), index = full.meshes.length - 1;
  const reference = await image(device, full, 1, [REFERENCE], index);
  const other = await image(device, full, 5, COUNTS);
  const empty = await image(device, sceneOptions(spec, null, 64), 1, [REFERENCE]);
  const exact = reference.images[0];
  const changed = [...Array(PIXELS).keys()].filter(p => Math.abs(luminance(exact, p) - luminance(empty.images[0], p))
    > 0.02 * luminance(empty.images[0], p) + 1e-4);
  const rows: object[] = [];
  for (const fraction of FRACTIONS) {
    const cut = proxyCut(dag, { fraction, maxTriangles: 200_000 });
    const proxy = await image(device, place(cut.positions, cut.indices), 1, [REFERENCE], index);
    const lighting = changed.filter(p => !reference.seen[p] && !proxy.seen[p]);
    const measured = (pixels: readonly number[]) => {
      const bias = error(proxy.images[0], exact, pixels), noise = other.images.map(data => error(data, exact, pixels));
      // The most samples at which the bias is still within the noise, 0 when it is above the noise at every count.
      const acceptable = COUNTS.reduce((most, count, i) => (bias <= noise[i] ? count : most), 0);
      return { pixels: pixels.length, bias, noise, acceptableUpTo: acceptable };
    };
    // World units: the cut's error in the mesh's own space, times the placement's scale and the largest stretch.
    const scale = spec.span / 2 / source.radius * Math.max(...spec.stretch ?? [1, 1, 1]);
    rows.push({ fraction: `1/${round(1 / fraction)}`, triangles: cut.triangles, worldError: round(cut.error * scale),
      image: measured(changed), lighting: measured(lighting) });
  }
  return { scene: spec.name, triangles: mesh.indices.length / 3, doubleSided: spec.doubleSided === true, rows };
}

const zorza = { ready: false, frame: 0, error: null as string | null, stats: {} as Record<string, unknown> };
(globalThis as { __zorza?: typeof zorza }).__zorza = zorza;
try {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter');
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', event => { zorza.error = (event as GPUUncapturedErrorEvent).error.message; });
  zorza.stats.adapter = `${adapter.info.vendor} ${adapter.info.architecture}`;
  zorza.stats.setup = { width: WIDTH, height: HEIGHT, reference: REFERENCE, counts: COUNTS, bounces: 3 };
  const meshes = new Map<string, ClusterLodMesh>(), results: object[] = [];
  for (const spec of CASES) {
    let mesh = meshes.get(spec.mesh);
    if (!mesh) meshes.set(spec.mesh, mesh = DENSE[spec.mesh]());
    results.push(await scene(device, spec, mesh));
    zorza.stats.scenes = results;
    document.getElementById('report')!.textContent = JSON.stringify(results, null, 1);
  }
} catch (error) {
  zorza.error = error instanceof Error ? error.stack ?? error.message : String(error);
}
zorza.ready = true;
const tick = (): void => { zorza.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
