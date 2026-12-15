import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createDiffuseGi, createWorkerDiffuseGi, createWorkerDynamicDiffuseGi,
  type DiffuseGiGrid, type DiffuseGiOptions, type DiffuseGiVec3 } from '../../src/gi/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const width = 256, height = 160, gap = 8, labelHeight = 24;
const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const parts = [
  { geometry: box(5, 0.1, 4), position: [0, -0.05, 0], albedo: [0.64, 0.64, 0.64] },
  { geometry: box(0.1, 2.7, 4), position: [-2.4, 1.3, 0], albedo: [0.7, 0.2, 0.1] },
  { geometry: box(5, 2.7, 0.1), position: [0, 1.3, -1.9], albedo: [0.55, 0.55, 0.55] },
  { geometry: box(0.65, 0.8, 0.75), position: [0.55, 0.4, -0.35], albedo: [0.5, 0.5, 0.5] },
] as const;
const options: DiffuseGiOptions = {
  bounds: { min: [-2.34, 0.04, -1.84], max: [2.4, 2.55, 1.9] }, size: [8, 4, 6],
  maxRayDistance: 12, raysPerProbe: 48, bounces: 1, sky: [0.27, 0.12, 0.05], lights: [],
  meshes: parts.map(({ geometry, position, albedo }) => ({ positions: geometry.positions, indices: geometry.indices, position, albedo })),
};
const coolSky: DiffuseGiVec3 = [0.05, 0.13, 0.32];
const content: SceneContent = {
  meshes: parts.map(({ geometry }, material) => buildMesh({ ...geometry, name: `part-${material}`, material })),
  materials: parts.map(({ albedo }) => ({ baseColorFactor: [...albedo, 1], metallicFactor: 0, roughnessFactor: 0.9 })),
  statics: parts.map(({ position }, mesh) => ({ mesh, position })),
  lights: [],
};

async function run(): Promise<void> {
  const sheet = document.createElement('canvas');
  sheet.width = 3 * width + 2 * gap;
  sheet.height = 2 * (height + labelHeight) + gap;
  document.body.append(sheet);
  const labels = sheet.getContext('2d')!;
  labels.fillStyle = '#14171b';
  labels.fillRect(0, 0, sheet.width, sheet.height);
  labels.fillStyle = '#e6eaee';
  labels.font = '14px system-ui';
  function show(panel: number, label: string, pixels: Uint8ClampedArray): void {
    const x = panel % 3 * (width + gap), y = Math.floor(panel / 3) * (height + labelHeight + gap);
    labels.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), x, y);
    labels.fillText(label, x, y + height + 17);
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.renderScale = 1;
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [2.7, 1.9, 3.8], target: [-0.55, 0.65, -0.65],
    projection: 'orthographic', height: 3.15 });
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;

  const cpu = createDiffuseGi(options);
  const grid = cpu.bake();
  const threads: { worker: Worker; replies: number }[] = [], failureLog: string[] = [];
  const producers: { dispose(): void }[] = [];
  let gpuErrors = 0, lateCompiles = 0;
  function workers(): Worker[] {
    return Array.from({ length: 2 }, () => {
      const worker = new Worker(new URL('../../src/gi/worker.ts', import.meta.url), { type: 'module' });
      const thread = { worker, replies: 0 };
      threads.push(thread);
      worker.addEventListener('message', () => { thread.replies++; });
      return worker;
    });
  }
  const workerOptions = {
    onWorkerError(index: number, error: Error): void { failureLog.push(`worker ${index}: ${error.message}`); },
  };
  try {
    const scene = await engine.createScene(content, { ambient: { intensity: 0 }, irradianceGrid: grid });
    try {
      scene.envIntensity = 0;
      check('the requested backend uses the grid', engine.backend === backend && scene.irradianceGridCaps?.supported === true,
        { selected: engine.backend, caps: JSON.stringify(scene.irradianceGridCaps) });
      if (!scene.irradianceGridCaps?.supported) return;
      function draw(): Promise<Uint8ClampedArray> {
        return new Promise((resolve, reject) => requestAnimationFrame(now => {
          try {
            engine.frame(scene, camera, now);
            gpuErrors += engine.stats.gpuErrors;
            lateCompiles += engine.stats.lateCompiles;
            resolve(readCanvas(canvas));
          } catch (error) {
            reject(error);
          }
        }));
      }
      function upload(field: DiffuseGiGrid): void {
        scene.updateIrradianceGrid({ irradiance: field.irradiance, visibility: field.visibility, offsets: field.offsets });
      }
      await draw();
      const warmCpu = await draw();
      upload({ ...grid, irradiance: new Float32Array(grid.irradiance.length) });
      const dark = await draw();
      show(0, 'No diffuse GI', dark);
      show(1, 'Initial · synchronous', warmCpu);
      const warm = diffImages(dark, warmCpu, width, 8);
      check('diffuse GI changes the rendered room', warm.pixels > 1_000, warm);

      const staticGi = createWorkerDiffuseGi(options, workers(), workerOptions);
      producers.push(staticGi);
      upload(await staticGi.bake());
      const warmWorkers = await draw();
      show(2, 'Initial · workers', warmWorkers);
      compare('initial bake matches the synchronous image', warmCpu, warmWorkers);

      const dynamic = createWorkerDynamicDiffuseGi({ ...options, stale: 'dark' }, workers(), workerOptions);
      producers.push(dynamic);
      upload(await dynamic.bake());
      dynamic.setSky([0.38, 0.02, 0.16]);
      dynamic.update(24);
      // The new sky arrives while the previous solve is outstanding.
      dynamic.setSky(coolSky);
      await dynamic.settle();
      const changes = dynamic.update(0);
      const ranged = { firstProbe: 0, probeCount: 0, irradiance: dynamic.grid.irradiance,
        visibility: dynamic.grid.visibility, offsets: dynamic.grid.offsets };
      for (let i = 0; i < changes.rangeCount; i++) {
        ranged.firstProbe = changes.starts[i];
        ranged.probeCount = changes.counts[i];
        scene.updateIrradianceGrid(ranged);
      }
      const coolWorkers = await draw();
      cpu.setSky(coolSky);
      upload(cpu.bake());
      const coolCpu = await draw();
      show(4, 'Relit · synchronous', coolCpu);
      show(5, 'Relit · workers', coolWorkers);
      const relit = diffImages(warmCpu, coolWorkers, width, 8);
      check('completed ranges relight the room', changes.rangeCount > 0 && relit.pixels > 1_000,
        { ranges: changes.rangeCount, changed: changes.changed, ...relit });
      compare('settled relight matches the synchronous image', coolCpu, coolWorkers);
      check('dedicated workers returned results without falling back',
        threads.every(thread => thread.replies > 0) && failureLog.length === 0,
        { threads: threads.length, replies: threads.map(thread => thread.replies).join(', '), failures: failureLog.join(' | ') });
      check('no GPU errors or late compiles', gpuErrors === 0 && lateCompiles === 0, { gpuErrors, lateCompiles });
    } finally {
      scene.destroy();
    }
  } finally {
    for (const producer of producers) producer.dispose();
    for (const { worker } of threads) worker.terminate();
    engine.destroy();
    finishChecks();
  }
}

function compare(label: string, cpu: Uint8ClampedArray, workers: Uint8ClampedArray): void {
  const diff = diffImages(cpu, workers, width);
  const exact = cpu.every((value, i) => value === workers[i]);
  check(label, exact, diff);
}

run().then(() => {
  function tick(): void {
    harness.frame++;
    requestAnimationFrame(tick);
  }
  tick();
}).catch(error => fail(String(error?.stack ?? error)));
