import { createEngine2D, type BackendPreference, type Color2D } from '../../src/2d/index.ts';
import { boxShape2D, World2D } from '../../src/physics2d/index.ts';

const canvas = document.querySelector('canvas')!;
const harness = { frame: 0, ready: false, error: null as string | null, stats: {}, backend: null as { selected: string } | null };
Object.assign(globalThis, { __zorza: harness });

const WIDTH = 224, HEIGHT = 112;
const white: Color2D = [1, 1, 1, 1];

function srgb(linear: number): number {
  const x = Math.min(1, linear);
  return Math.round(255 * (x < 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055));
}

async function main(): Promise<void> {
  const backend = (new URLSearchParams(location.search).get('backend') ?? 'auto') as BackendPreference;
  const engine = await createEngine2D(canvas, { backend, renderTargets: true, onError: message => { harness.error = message; } });
  harness.backend = { selected: engine.backend };
  engine.resize(WIDTH, HEIGHT, 1);
  const scene = engine.createScene({
    spriteCapacity: 8, lineCapacity: 1, blendModes: ['add', 'multiply'], emission: true,
    shapeBatches: [{ capacity: 16, crisp: true }, { capacity: 1, layer: 1, crisp: true }],
  });
  await scene.ready;
  const camera = engine.createCamera({ x: WIDTH / 2, y: HEIGHT / 2 });
  const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const add = (x: number, tint: Color2D, blend: 'alpha' | 'add' | 'multiply' = 'alpha', emission = 0) =>
    scene.addSprite({ texture, x, y: 8, width: 24, height: 24, tint, blend, emission });

  add(8, [1, 0, 0, 0.5]);
  const spark = add(8, [0, 1, 0, 0.25], 'add');
  add(8, [0, 0, 1, 0.5]);
  add(40, [0.5, 0.4, 0.3, 1]);
  add(40, [0.2, 1, 0.4, 0.5], 'multiply');
  add(72, [0.25, 0.15, 0.4, 1], 'alpha', 2);
  add(104, [0.7, 0.1, 0.3, 1]);
  add(104, [0.7, 0.1, 0.3, 0.5], 'add', 1);
  scene.addLine({ x0: 138, y0: 20, x1: 161, y1: 20, width: 5, emission: 1, color: [0.25, 0.25, 0.25, 1] });

  const [shapes, top] = scene.shapeBatches;
  const green = { width: 5, cap: 'round', color: [0, 1, 0, 1] } as const;
  const blue = { width: 5, cap: 'square', color: [0, 0, 1, 1] } as const;
  const red = { width: 5, cap: 'butt', color: [1, 0, 0, 1] } as const;
  shapes.pushSegment(20.5, 44.5, 36.5, 44.5, red);
  shapes.pushSegment(20.5, 54.5, 36.5, 54.5, blue);
  shapes.pushSegment(20.5, 64.5, 36.5, 64.5, green);
  shapes.pushSegment(20.5, 72.5, 36.5, 72.5, { width: 1, color: white });
  shapes.pushSegment(20.5, 78.5, 36.5, 78.5, { width: 'hairline', color: white });
  shapes.pushArrow(48.5, 58.5, 75.5, 58.5, { width: 3, color: white }, 10);
  shapes.pushCircle(98.5, 58.5, 9);
  shapes.pushRing(123.5, 58.5, 9, { width: 2 });
  shapes.pushRect(149.5, 49.5, 19, 18, { width: 2 });
  shapes.pushCircle(16.5, 20.5, 6);
  top.pushCircle(20.5, 20.5, 2, { color: [1, 1, 0, 1] });
  top.pushCircle(36.5, 20.5, 2);

  const world = new World2D({ maxBodies: 1, maxColliders: 1, maxContacts: 1 });
  const body = world.createBody({ type: 'static', position: [189.5, -59.5] });
  world.createCollider(body, { shape: boxShape2D(14, 12) });
  const lines = new Float32Array(16);
  shapes.pushSegments(lines, world.writeDebugLines(lines), { width: 1 }, true);

  const check: { passed: string[]; counts?: unknown } = { passed: [] };
  const out = new Uint8Array(WIDTH * HEIGHT * 4);
  function probe(name: string, x: number, y: number, r: number, g: number, b: number): void {
    const at = (y * WIDTH + x) * 4;
    if (Math.abs(out[at] - srgb(r)) > 2 || Math.abs(out[at + 1] - srgb(g)) > 2 || Math.abs(out[at + 2] - srgb(b)) > 2) {
      throw new Error(`${name} read ${out[at]},${out[at + 1]},${out[at + 2]} expected ${srgb(r)},${srgb(g)},${srgb(b)}`);
    }
    check.passed.push(name);
  }
  engine.render(scene, camera);
  if (engine.stats.droppedShapes !== 1 || engine.stats.lateCompiles !== 0 || !engine.stats.instanceUploadBytes) {
    throw new Error('shape counters, pipeline lifetime or instance uploads differ');
  }
  check.counts = { drawCalls: engine.stats.drawCalls, droppedShapes: engine.stats.droppedShapes,
    firstUpload: engine.stats.instanceUploadBytes };
  await engine.capture(scene, camera, { width: WIDTH, height: HEIGHT, out });
  probe('alpha–add–alpha painter order', 10, 10, 0.25, 0.125, 0.5);
  probe('alpha-weighted multiply', 46, 16, 0.3, 0.4, 0.21);
  probe('emission and white clamp', 78, 16, 0.75, 0.45, 1);
  probe('additive emission on a bright floor', 110, 16, 1, 0.2, 0.6);
  probe('retained line emission', 145, 20, 0.5, 0.5, 0.5);
  probe('higher shape layer over retained items', 20, 20, 1, 1, 0);
  probe('butt cap stays within its endpoint', 19, 44, 0, 0, 0);
  probe('square cap extends beyond its endpoint', 19, 56, 0, 0, 1);
  probe('round cap cuts the square corner', 18, 66, 0, 0, 0);
  probe('round cap covers its center', 18, 64, 0, 1, 0);
  probe('one-world-unit segment', 23, 72, 1, 1, 1);
  probe('physical hairline', 23, 78, 1, 1, 1);
  probe('physical hairline does not cover adjacent rows', 23, 79, 0, 0, 0);
  probe('arrow head', 70, 60, 1, 1, 1);
  probe('filled circle', 98, 58, 1, 1, 1);
  probe('ring stroke', 123, 49, 1, 1, 1);
  probe('ring interior is clear', 123, 58, 0, 0, 0);
  probe('rectangle stroke', 158, 49, 1, 1, 1);
  probe('unmodified physics debug buffer', 189, 53, 1, 1, 1);
  scene.setVisible(spark, false);
  await engine.capture(scene, camera, { width: WIDTH, height: HEIGHT, out });
  probe('hidden retained item is absent', 10, 10, 0.25, 0, 0.5);
  scene.setVisible(spark, true);
  await engine.capture(scene, camera, { width: WIDTH, height: HEIGHT, out });
  probe('visibility preserves retained order', 10, 10, 0.25, 0.125, 0.5);

  engine.render(scene, camera);
  if (engine.stats.instanceUploadBytes !== 0 || engine.stats.gpuErrors) throw new Error('warm render reupload or GPU error');
  harness.stats = check;
  harness.ready = true;
  function tick(): void {
    engine.render(scene, camera);
    harness.frame = engine.stats.frame;
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
