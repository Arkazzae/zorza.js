// Optional WebGPU diagnostic. Request the existing shared depth resolve via DoF and read only its own timestamps.
import { createEngine } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';

async function run() {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend: 'webgpu', onError: fail });
  try {
    harness.stats.backend = engine.backend;
    const mesh = buildMesh({ name: 'slope', positions: [-6, -2, 1, 6, -2, -2, 6, 2, -2, -6, 2, 1], indices: [0, 1, 2, 0, 2, 3] });
    const scene = await engine.createScene({ meshes: [mesh], materials: [{ name: 'wall', unlit: true }], statics: [{ mesh: 0 }] });
    const camera = engine.createCamera({ position: [0, 0, 4], target: [0, 0, 0] });
    engine.post.depthOfField = true;
    const results = [];
    for (const [width, height, scale] of [[1920, 804, 1], [3840, 1608, 1], [3840, 1608, 0.5]]) {
      engine.resize(width, height, 1);
      engine.post.renderScale = scale;
      const stats = engine.stats, samples = new Map<number, number>();
      const warm = stats.frame + 10;
      for (let i = 0; i < 100 && samples.size < 36; i++) {
        const now = await new Promise<number>(resolve => requestAnimationFrame(resolve));
        engine.frame(scene, camera, now);
        if (!stats.timestampQuery) break;
        const frame = stats.gpuSampleFrame ?? 0;
        if (frame > warm) samples.set(frame, stats.gpuMs.depth);
      }
      const { renderWidth, renderHeight, msaa, lateCompiles, gpuErrors } = stats;
      const times = [...samples.values()].sort((a, b) => a - b);
      const percentile = (q: number) => times[Math.ceil(q * times.length) - 1] ?? null;
      const pixels = renderWidth * renderHeight;
      check(`depth ${width} × ${height} scale ${scale}`, renderWidth === width * scale && renderHeight === height * scale
        && msaa === 4 && lateCompiles === 0 && gpuErrors === 0, { renderWidth, renderHeight, msaa, gpuErrors, lateCompiles });
      results.push({ width, height, renderWidth, renderHeight, msaa, timestampQuery: stats.timestampQuery,
        resolvedBytes: width * height * 4, resolveReadWriteBytes: pixels * 4 * (msaa + 1), oneOutputTapBytes: width * height * 4,
        medianMs: percentile(0.5), p95Ms: percentile(0.95), samples: [...samples] });
    }
    harness.stats.resolve = results;
  } finally { engine.destroy(); }
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
