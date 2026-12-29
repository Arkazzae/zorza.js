// GPU time of a floor that fills 1920 × 1080 (?cost=1) with no createDecals, and with 0, 8 and 256 decals on it: the mean
// of the engine's own GPU timer under a sun and eight point lights. A preliminary figure for one machine, not a benchmark.
// node tools/build.ts && node tools/shot.ts --page examples/decals-check/index.html --url-params "backend=webgpu&cost=1" --size 1920x1080 --frames 3 --timeout 300
import { createEngine, lookAt, type LightDesc, type SceneContent } from '../../src/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';

const FRAMES = 600;

const floor = buildMesh({ name: 'floor', positions: [-4, 0, 4, 4, 0, 4, 4, 0, -4, -4, 0, -4], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 });
const lights: LightDesc[] = [{ kind: 'directional', direction: [-0.4, -0.8, -0.3], intensity: 2 },
  ...Array.from({ length: 8 }, (_, i): LightDesc => ({ kind: 'point', position: [(i % 4 - 1.5) * 1.3, 0.8, (i < 4 ? -1 : 1) * 0.8], range: 3, intensity: 0.5 }))];
const content: SceneContent = { meshes: [floor], materials: [{ name: 'floor', color: [0.6, 0.6, 0.6], roughness: 0.6 }], textures: [], statics: [{ mesh: 0 }], lights };

export async function measureCost(backend: 'webgpu' | 'webgl2'): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { backend };
  // -1: a scene that never calls createDecals. The first run warms the card up and is not reported.
  for (const [name, count] of [['warm-up', 256], ['stock', -1], ['0', 0], ['8', 8], ['256', 256], ['stock again', -1]] as const) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px';
    document.body.append(canvas);
    const engine = await createEngine(canvas, { tier: 'medium', backend });
    const scene = await engine.createScene(content);
    if (count >= 0) {
      const decals = await createDecals(scene, { materials: [{ name: 'mark', color: [0.8, 0.2, 0.1, 0.7], roughness: 0.3 }] });
      // Over the whole view (5.33 m × 3 m): 8 boxes of 0.7 m, or 256 of 0.3 m in 16 rows of 16.
      const across = count === 8 ? 4 : 16, side = count === 8 ? 0.7 : 0.3;
      for (let i = 0; i < count; i++) {
        const x = (i % across + 0.5) / across * 5.33 - 2.665, z = (Math.floor(i / across) + 0.5) / Math.ceil(count / across) * 3 - 1.5;
        decals.add({ material: 'mark', position: [x, 0, z], normal: [0, 1, 0], size: [side, side, 0.3] });
      }
    }
    const camera = engine.createCamera({ projection: 'orthographic', height: 3, up: [0, 0, -1] });
    lookAt(camera, 0, 5, 0, 0, 0, 0);
    for (let i = 0; i < FRAMES; i++) {
      await new Promise(requestAnimationFrame);
      engine.frame(scene, camera, performance.now());
    }
    if (name !== 'warm-up') out[name] = { gpuMsMean: Number(engine.stats.gpuMsMean.toFixed(3)), size: `${canvas.width}x${canvas.height}` };
    scene.destroy();
    engine.destroy();
    canvas.remove();
  }
  return out;
}
