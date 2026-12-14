// Independent controls for §4 of the 0.7.1 plan. No external assets or changes to renderer defaults.
// node tools/build.ts && node tools/gpu-pass.ts --only weather-check --frames 3
import { createEngine } from '../../src/engine.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { fronts } from './fronts.ts';
import { mist } from './mist.ts';
import { reflections } from './reflections.ts';
import { atmosphere } from './atmosphere.ts';
import { silhouettes } from './silhouette.ts';
import { W, H, type Capture } from './shared.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

// Keep target byte counts independent of retained render targets from an earlier scene.
async function run(label: string, test: typeof mist, transparent = false): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend, transparent });
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  let clock = 0, errors = 0, late = 0;
  const capture: Capture = (name, scene, camera, views) => {
    const start = performance.now();
    if (views) engine.frameViews(scene, views, clock += 17);
    else engine.frame(scene, camera, clock += 17);
    const pixels = readCanvas(canvas);
    const elapsed = performance.now() - start;
    const s = engine.stats;
    errors += s.gpuErrors; late += s.lateCompiles;
    if (name) {
      const row = harness.stats[name] ??= { format: s.colorFormat, draws: s.drawCalls, targets: s.targetBytes, textures: s.textureBytes,
        frameAndReadbackMs: [] as number[] };
      (row as { frameAndReadbackMs: number[] }).frameAndReadbackMs.push(elapsed);
    }
    return pixels;
  };
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const group = document.createElement('section');
    document.body.append(group);
    await test(engine, capture, (title, pixels) => {
      const panel = document.createElement('figure'), image = document.createElement('canvas');
      image.width = W; image.height = H;
      image.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), W, H), 0, 0);
      const caption = document.createElement('figcaption');
      caption.textContent = title;
      panel.append(image, caption); group.append(panel);
    });
    check(label + ' backend and pipelines', engine.backend === backend && errors === 0 && late === 0, { backend, errors, late });
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  await run('mist', mist);
  await run('reflection', reflections);
  // Compare RGB on matched half-float targets. Requesting alpha on WebGPU selects RGBA16F.
  // The sky fully covers the canvas. ?compact=1 reproduces the default RGB11/11/10 precision loss.
  await run('atmosphere', atmosphere, !params.has('compact'));
  await run('fronts', fronts, true);
  await silhouettes(backend);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
