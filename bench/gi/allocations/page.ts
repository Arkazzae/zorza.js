import { createEngine, type IrradianceGridUpdate, type SceneContent } from '../../../src/index.ts';
import { box, buildMesh } from '../../../src/asset/geometry.ts';
import { createDiffuseGi } from '../../../src/gi/index.ts';
import { fail, harness } from '../../../examples/lifecycle/harness.ts';

const args = new URLSearchParams(location.search);
const mode = args.get('mode') ?? 'update';
const solve = mode === 'producer' || mode === 'update';
const upload = mode === 'receiver' || mode === 'update';
const measure = args.get('measure') === 'exact';
const shot = globalThis as typeof globalThis & { __zorzaShot?: { started: boolean; stamps: Float64Array } };
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const canvas = document.querySelector('canvas')!;
const budget = 8, probeCount = 64;
const relay = box(0.25, 2, 4), receiver = box(4, 0.1, 4);
const light = { kind: 'point', position: [1, 1, 0], intensity: 30, range: 8 } as const;

async function main() {
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, timestamps: false, onError: fail });
  engine.post.directOutput = false;
  engine.post.renderScale = 1;
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [3, 5, 6], target: [0, 0, 0], near: 0.1, far: 20 });
  const sceneGeometry = [
    { ...relay, position: [-2, 0.95, 0], albedo: [0.85, 0.18, 0.08], emission: [0.35, 0.04, 0.015] },
    { ...receiver, position: [0, -0.05, 0], albedo: [0.65, 0.65, 0.65], emission: [0, 0, 0] },
  ] as const;
  const content: SceneContent = {
    meshes: sceneGeometry.map((mesh, i) => buildMesh({ ...mesh, name: i === 0 ? 'relay' : 'receiver' })),
    materials: sceneGeometry.map(({ albedo, emission }) => ({ baseColorFactor: [...albedo, 1], emissiveFactor: emission, metallicFactor: 0 })),
    statics: sceneGeometry.map(({ position }, index) => ({ mesh: index, position, materials: [index] })),
    lights: [light],
  };
  if (!['direct', 'steady', 'producer', 'receiver', 'update'].includes(mode)) throw new Error('Unknown allocation workload');
  const producer = mode === 'direct' ? null : createDiffuseGi({
    size: [4, 4, 4], bounds: { min: [-2.2, -0.2, -2.2], max: [2.2, 2, 2.2] }, maxRayDistance: 8,
    raysPerProbe: 64, meshes: sceneGeometry, lights: [light],
  });
  const scene = await engine.createScene(content, { ambient: { intensity: 0 }, irradianceGrid: producer?.bake() });
  scene.envIntensity = 0;
  const caps = scene.irradianceGridCaps;
  if (producer !== null && !caps?.supported) throw new Error('Grid unavailable in allocation fixture');
  const ranges: IrradianceGridUpdate[] = [];
  if (producer !== null) {
    for (let first = 0; first < probeCount; first += budget) {
      ranges.push({ firstProbe: first, irradiance: producer.grid.irradiance.subarray(first * 18, (first + budget) * 18),
        visibility: producer.grid.visibility.subarray(first * 12, (first + budget) * 12),
        offsets: producer.grid.offsets!.subarray(first * 3, (first + budget) * 3) });
    }
  }
  const updateResult = { start: 0, count: 0, complete: false, rays: 0 };
  const metrics = {
    mode, backend: engine.backend, caps, updatedProbes: 0, rays: 0, lateCompiles: 0, gpuErrors: 0,
    sampledFrames: 0, sampledProbes: 0, sampledRays: 0, sampledUploads: 0, sampledUploadBytes: 0,
  };
  harness.stats.giAllocations = metrics;
  function paint() {
    // The recorder is installed after warmup and before heap sampling starts.
    // Its stamp count includes the frame that seeds the interval series.
    const recorder = measure ? shot.__zorzaShot : undefined;
    if (recorder !== undefined && (!recorder.started || metrics.sampledFrames === recorder.stamps.length)) {
      requestAnimationFrame(paint);
      return;
    }
    let rangeIndex = upload ? harness.frame % ranges.length : 0;
    if (solve && producer !== null) {
      producer.setLight(0, light);
      const updated = producer.update(budget, updateResult);
      rangeIndex = updated.start / budget;
      const range = ranges[rangeIndex];
      if (!range || range.firstProbe !== updated.start || updated.count !== budget) {
        fail('GI producer returned an unexpected upload range');
        return;
      }
      metrics.updatedProbes += updated.count;
      metrics.rays += updated.rays;
      if (recorder !== undefined) {
        metrics.sampledProbes += updated.count;
        metrics.sampledRays += updated.rays;
      }
    }
    if (upload) {
      const bytesBefore = caps!.uploadBytes;
      scene.updateIrradianceGrid(ranges[rangeIndex]!);
      if (recorder !== undefined) {
        metrics.sampledUploads++;
        metrics.sampledUploadBytes += caps!.uploadBytes - bytesBefore;
      }
    }
    engine.frame(scene, camera, harness.frame * 16);
    harness.frame++;
    if (recorder !== undefined) metrics.sampledFrames++;
    metrics.lateCompiles = engine.stats.lateCompiles;
    metrics.gpuErrors = engine.stats.gpuErrors;
    requestAnimationFrame(paint);
  }
  harness.ready = true;
  requestAnimationFrame(paint);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
