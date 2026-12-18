// Keeps the same workload running after readiness so tools/shot.ts can warm it and sample the JS heap.
import { makeAllocationScene } from './scene.ts';

const status = { ready: false, frame: 0, backend: { selected: 'webgl2' }, gpuErrors: 0, lateCompiles: 0, error: '' };
(globalThis as typeof globalThis & { __zorza: typeof status }).__zorza = status;

try {
  const query = new URLSearchParams(location.search);
  const { engine, frame, frameViews } = await makeAllocationScene(document.querySelector('canvas')!, query.has('poses'));
  const draw = query.has('views') ? frameViews : frame;
  const tick = () => {
    try {
      draw(status.frame);
      const stats = engine.stats;
      status.gpuErrors = stats.gpuErrors;
      status.lateCompiles = stats.lateCompiles;
      if (stats.drawCalls === 0 || stats.shadowDraws === 0 || stats.gpuErrors !== 0 || stats.lateCompiles !== 0) {
        throw new Error('allocation fixture needs steady scene and shadow draws with zero GPU errors and late compiles');
      }
      status.frame++;
      status.ready = true;
      requestAnimationFrame(tick);
    } catch (error) {
      status.error = String(error);
    }
  };
  requestAnimationFrame(tick);
} catch (error) {
  status.error = String(error);
}
