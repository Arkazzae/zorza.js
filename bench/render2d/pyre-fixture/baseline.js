import { engine } from './baseline-backend.js';
import { loadScene } from './src/scenes.js';
import { World } from './src/world.js';
import { ZorzaView } from './src/zorza-view.js';

const harness = globalThis.__zorza = { frame: 0, ready: false, error: null, stats: null };
const width = 448, height = 252, warm = 24, frames = 72;

function summarize(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: values.length,
    mean: values.reduce((total, value) => total + value, 0) / values.length,
    median: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p99: sorted[Math.ceil(sorted.length * 0.99) - 1],
  };
}

async function main() {
  const world = new World(width, height);
  loadScene(world, 'section');
  const view = await ZorzaView.create(document.querySelector('canvas'), width, height);
  harness.backend = { selected: engine.backend };
  const draws = [], steps = [], intervals = [], gpu = [];
  let previous = 0, previousGpuFrame = 0, uploadBytes = 0;
  let initDrawMs;

  function frame(now) {
    const beforeStep = performance.now();
    world.step();
    const beforeDraw = performance.now();
    view.draw(world, 'matter');
    const afterDraw = performance.now();
    if (harness.frame === 0) initDrawMs = afterDraw - beforeDraw;
    if (harness.frame >= warm) {
      steps.push(beforeDraw - beforeStep);
      draws.push(afterDraw - beforeDraw);
      intervals.push(now - previous);
      uploadBytes += engine.stats.textureUploadBytes;
      if (engine.stats.gpuPassMs !== null && engine.stats.gpuSampleFrame !== previousGpuFrame) {
        gpu.push(engine.stats.gpuPassMs);
      }
    }
    previousGpuFrame = engine.stats.gpuSampleFrame;
    previous = now;
    harness.frame++;
    if (harness.frame < warm + frames) requestAnimationFrame(frame);
    else capture().catch(reportError);
  }

  async function capture() {
    // Same 3x Canvas2D composition and PNG encode as Pyre's screenshot button.
    const start = performance.now();
    const png = await new Promise(resolve => view.toCanvas(3).toBlob(resolve, 'image/png'));
    if (!png) throw new Error('Pyre PNG encode returned no image.');
    harness.stats = {
      fixture: 'section', width, height, warm, frames, captureMs: performance.now() - start, captureBytes: png.size,
      firstDrawMs: initDrawMs, steps: summarize(steps), draw: summarize(draws), intervals: summarize(intervals),
      gpuPassMs: summarize(gpu), uploadBytes, targetBytes: engine.stats.targetBytes,
      lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors,
    };
    harness.ready = true;
    function steady() { harness.frame++; requestAnimationFrame(steady); }
    requestAnimationFrame(steady);
  }

  requestAnimationFrame(frame);
}

function reportError(problem) {
  harness.error = problem instanceof Error ? problem.message : String(problem);
}
main().catch(reportError);
