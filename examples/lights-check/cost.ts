// GPU time of a floor that fills 1920 × 1080 under sixteen lights of each kind (?cost=1): the mean of the engine's own
// GPU timer. A preliminary figure for one machine, not a benchmark.

import { areaLight, iesLight, parseIes, projectorLight } from '../../src/lights/index.ts';
import { createEngine } from '../../src/engine.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { BACKEND, floorContent } from './common.ts';

const PROFILE = parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 5 1 2 0 0 0\n1 1 10\n0 20 45 90\n0 90 180 270 360\n100 90 40 0\n100 80 30 0\n100 70 20 0\n100 80 30 0\n100 90 40 0');
const PICTURE = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).map((_, i) => (i * 37) % 256) };
const COUNT = 16, FRAMES = 600;

type Make = (position: [number, number, number]) => LightDesc;
const COMMON = { direction: [0, -1, 0] as const, range: 4, intensity: 0.4 };
const point: Make = position => ({ kind: 'point', position, range: 4, intensity: 0.4 });
const spot: Make = position => ({ kind: 'spot', position, ...COMMON, innerAngle: 1.3, outerAngle: 1.4 });
const area: Make = position => areaLight({ position, ...COMMON, width: 0.5, height: 0.3 });
const ies: Make = position => iesLight(PROFILE, { position, ...COMMON });
const projector: Make = position => projectorLight(PICTURE, { position, ...COMMON, outerAngle: 1.4 });

function scene(make: (i: number) => Make): LightDesc[] {
  return Array.from({ length: COUNT }, (_, i) => make(i)([(i % 4 - 1.5) * 0.9, 1, (Math.floor(i / 4) - 1.5) * 0.9]));
}

export async function measureCost(): Promise<Record<string, unknown>> {
  const cases: [string, LightDesc[]][] = [
    ['warm-up', scene(() => point)], ['point', scene(() => point)], ['spot', scene(() => spot)], ['area', scene(() => area)], ['ies', scene(() => ies)],
    ['projector', scene(() => projector)], ['mixed', scene(i => [area, ies, projector, point][i % 4])],
  ];
  const out: Record<string, unknown> = { backend: BACKEND };
  for (const [name, lights] of cases) for (const culling of ['flat', 'clustered'] as const) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px';
    document.body.append(canvas);
    const engine = await createEngine(canvas, { tier: 'medium', maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
    const made = await engine.createScene(floorContent(lights), { mergeStatics: false, lightCulling: culling });
    const camera = engine.createCamera({ projection: 'orthographic', height: 3, up: [0, 0, -1] });
    lookAt(camera, 0, 5, 0, 0, 0, 0);
    for (let i = 0; i < FRAMES; i++) {
      await new Promise(requestAnimationFrame);
      engine.frame(made, camera, performance.now());
    }
    if (name !== 'warm-up') out[`${name} ${culling}`] = { gpuMsMean: Number(engine.stats.gpuMsMean.toFixed(3)), size: `${canvas.width}x${canvas.height}` };
    made.destroy();
    engine.destroy();
    canvas.remove();
  }
  return out;
}
