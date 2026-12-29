// Whole-frame GPU time and render-target bytes at 1920 x 1080 (?cost=1) with no screen-space effect, ambient occlusion
// at full and half resolution, reflections, and both, at tier low and tier high: the median of the engine's own GPU
// timer over a second of frames. The floor is a mirror across the lower half of the view, so the reflection trace runs
// over a large part of the frame. A figure for one machine and one scene, not a benchmark.
// node tools/build.ts && node tools/shot.ts --page examples/screen-effects-check/index.html --url-params "cost=1"
import { createEngine, lookAt, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import { fail } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';

/** Frames a run draws at least, and how many of the first it leaves out. */
const FRAMES = 90, SETTLE = 30;

const VARIANTS: readonly (readonly [string, () => ScreenPassDesc[]])[] = [
  ['none', () => []],
  ['occlusion', () => ambientOcclusion({ radius: 0.6 })],
  ['occlusion half', () => ambientOcclusion({ radius: 0.6, resolution: 0.5 })],
  ['reflections', () => screenReflections()],
  ['both', () => [...ambientOcclusion({ radius: 0.6 }), ...screenReflections()]],
];

export async function measureCost(content: SceneContent): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const tier of ['low', 'high'] as const) {
    // The first run warms the card up and is not reported.
    for (const [name, screen] of [['warm-up', VARIANTS[4][1]], ...VARIANTS] as const) {
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px';
      canvas.width = 1920; canvas.height = 1080;
      document.body.append(canvas);
      const engine = await createEngine(canvas, { tier, onError: fail });
      const passes = screen();
      const scene = await engine.createScene(content, passes.length === 0 ? {} : { screen: passes });
      const camera = engine.createCamera({ position: [0, 2.2, 4.2], target: [0, 0.4, -0.5] });
      lookAt(camera, 0, 2.2, 4.2, 0, 0.4, -0.5);
      const times: number[] = [];
      let seen = 0;
      const windows: Span[] = [], count = span(windows);
      for (let i = 0, long = false; i < FRAMES || !long; i++) {
        await new Promise(requestAnimationFrame);
        engine.frame(scene, camera, performance.now());
        const sample = engine.stats.gpuSampleFrame ?? 0;
        if (i < SETTLE) continue;
        long = count() >= ROW_MS;
        if (sample !== seen) { seen = sample; times.push(engine.stats.gpuMs.total); }
      }
      times.sort((a, b) => a - b);
      if (name !== 'warm-up') {
        out[`${tier} ${name}`] = {
          gpuMs: times.length === 0 ? null : Number(times[times.length >> 1].toFixed(3)),
          windows,
          targetMB: Number((engine.stats.targetBytes / 2 ** 20).toFixed(2)),
          size: `${canvas.width}x${canvas.height}`, msaa: engine.stats.msaa, samples: times.length,
        };
      }
      scene.destroy();
      engine.destroy();
      canvas.remove();
    }
  }
  return out;
}
