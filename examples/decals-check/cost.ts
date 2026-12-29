// GPU time of a floor that fills 1920 × 1080 (?cost=1) with no createDecals, and with 0, 8 and 256 decals on it: the mean
// of the engine's own GPU timer under a sun and eight point lights. Then as a game has them: 256 decals of 0.3 m spread
// over a 60 × 60 m floor seen from eye height, against the same floor without. Preliminary figures for one machine, not a
// benchmark.
// node tools/build.ts && node tools/shot.ts --page examples/decals-check/index.html --url-params "backend=webgpu&cost=1" --size 1920x1080 --frames 3 --timeout 300
import { createEngine, lookAt, type LightDesc, type SceneContent } from '../../src/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';

/** At least FRAMES, the last COUNTED of them or more counted. COUNTED is what the engine's mean covers. */
const FRAMES = 600, COUNTED = 240;

const floor = buildMesh({ name: 'floor', positions: [-4, 0, 4, 4, 0, 4, 4, 0, -4, -4, 0, -4], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 });
const lights: LightDesc[] = [{ kind: 'directional', direction: [-0.4, -0.8, -0.3], intensity: 2 },
  ...Array.from({ length: 8 }, (_, i): LightDesc => ({ kind: 'point', position: [(i % 4 - 1.5) * 1.3, 0.8, (i < 4 ? -1 : 1) * 0.8], range: 3, intensity: 0.5 }))];
const content: SceneContent = { meshes: [floor], materials: [{ name: 'floor', color: [0.6, 0.6, 0.6], roughness: 0.6 }], textures: [], statics: [{ mesh: 0 }], lights };

/** The floor of the second case: 60 × 60 m, its lamps spread over it. */
const field = buildMesh({ name: 'field', positions: [-30, 0, 30, 30, 0, 30, 30, 0, -30, -30, 0, -30], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 });
const spread: LightDesc[] = [lights[0],
  ...Array.from({ length: 8 }, (_, i): LightDesc => ({ kind: 'point', position: [(i % 4 - 1.5) * 12, 2, i < 4 ? -8 : 12], range: 10, intensity: 4 }))];

export async function measureCost(backend: 'webgpu' | 'webgl2'): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { backend };
  // -1: a scene that never calls createDecals. The first run warms the card up and is not reported.
  for (const [name, count, game] of [['warm-up', 256, false], ['stock', -1, false], ['0', 0, false], ['8', 8, false], ['256', 256, false],
    ['stock again', -1, false], ['field stock', -1, true], ['field 256', 256, true], ['field stock again', -1, true]] as const) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px';
    document.body.append(canvas);
    const engine = await createEngine(canvas, { tier: 'medium', backend });
    const scene = await engine.createScene(game ? { ...content, meshes: [field], lights: spread } : content);
    if (count >= 0) {
      const decals = await createDecals(scene, { materials: [{ name: 'mark', color: [0.8, 0.2, 0.1, 0.7], roughness: 0.3 }] });
      // Over the whole view (5.33 m × 3 m): 8 boxes of 0.7 m, or 256 of 0.3 m in 16 rows of 16.
      const across = count === 8 ? 4 : 16, side = count === 8 ? 0.7 : 0.3;
      for (let i = 0; i < count; i++) {
        if (game) {
          // A 16 × 16 grid, each mark moved within its cell and turned by a fixed sequence.
          const x = (i % 16 + 0.15 + 0.7 * (i * 0.618 % 1)) * 3.75 - 30, z = (Math.floor(i / 16) + 0.15 + 0.7 * (i * 0.755 % 1)) * 3.75 - 30;
          decals.add({ material: 'mark', position: [x, 0, z], normal: [0, 1, 0], angle: i * 2.4, size: [0.3, 0.3, 0.3] });
          continue;
        }
        const x = (i % across + 0.5) / across * 5.33 - 2.665, z = (Math.floor(i / across) + 0.5) / Math.ceil(count / across) * 3 - 1.5;
        decals.add({ material: 'mark', position: [x, 0, z], normal: [0, 1, 0], size: [side, side, 0.3] });
      }
    }
    const camera = game ? engine.createCamera() : engine.createCamera({ projection: 'orthographic', height: 3, up: [0, 0, -1] });
    // Eye height at one edge of the field, looking over all of it.
    if (game) lookAt(camera, 0, 1.7, 29, 0, 0, 14);
    else lookAt(camera, 0, 5, 0, 0, 0, 0);
    const windows: Span[] = [], stretch = span(windows), counted: number[] = [];
    let seen = 0;
    for (let i = 0, long = false; i < FRAMES || !long; i++) {
      await new Promise(requestAnimationFrame);
      engine.frame(scene, camera, performance.now());
      if (i < FRAMES - COUNTED) continue;
      long = stretch() >= ROW_MS;
      const { gpuSampleFrame, gpuMs } = engine.stats;
      if (gpuSampleFrame !== seen) { seen = gpuSampleFrame ?? 0; counted.push(gpuMs.total); }
    }
    // ms is the mean over the row's window, which holds more frames than the engine's mean where they are quick.
    const ms = counted.length === 0 ? null : Number((counted.reduce((a, b) => a + b, 0) / counted.length).toFixed(3));
    if (name !== 'warm-up') out[name] = { gpuMsMean: Number(engine.stats.gpuMsMean.toFixed(3)), ms, samples: counted.length, windows, size: `${canvas.width}x${canvas.height}` };
    scene.destroy();
    engine.destroy();
    canvas.remove();
  }
  return out;
}
