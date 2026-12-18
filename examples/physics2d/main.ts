import { createEngine2D, type BackendPreference, type Color2D, type Sprite2D } from '../../src/2d/index.ts';
import { type Body2D, SENSOR_ENTER_2D, World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import { replayPhysics2D } from './fixtures.ts';
import { measurePhysics2D } from './workloads.ts';

const canvas = document.querySelector('canvas')!;
const status = document.querySelector('#events')!;
const error = document.querySelector('#error')!;
const harness = { frame: 0, ready: false, error: null as string | null, stats: {}, backend: null as { selected: string } | null };
Object.assign(globalThis, { __zorza: harness });

function report(message: string): void {
  harness.error = message;
  error.textContent = message;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const replay = params.has('replay') ? replayPhysics2D() : null;
  const timing = params.has('bench') ? measurePhysics2D() : null;
  // backend=auto|webgpu|webgl2 (default auto): the same replay on either renderer.
  const engine = await createEngine2D(canvas, { onError: report, backend: (params.get('backend') ?? 'auto') as BackendPreference });
  harness.backend = { selected: engine.backend };
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 32, clearColor: [0.013, 0.022, 0.03] });
  const camera = engine.createCamera({ x: 0, y: -3.2, zoom: 70 });
  const world = new World2D({ maxBodies: 32, maxColliders: 32, maxContacts: 128 });
  const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const pixels = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const i = (y * 32 + x) * 4, u = x + 0.5 - 16, v = y + 0.5 - 16;
      pixels[i] = 255; pixels[i + 1] = 255; pixels[i + 2] = 255; pixels[i + 3] = u * u + v * v <= 256 ? 255 : 0;
    }
  }
  const disc = engine.createTexture({ width: 32, height: 32, data: pixels });
  // Parallel arrays: one writePoses, then one loop of field writes places every sprite each frame.
  const bodies: number[] = [], sprites: Sprite2D[] = [];
  function box(
    x: number, y: number, w: number, h: number, [r, g, b, alpha]: Color2D,
    type: 'static' | 'kinematic' | 'dynamic', sensor = false, angle = 0,
  ): Body2D {
    const body = world.createBody({ type, x, y, rotation: angle, shape: boxShape2D(w, h), sensor, friction: 0.9 });
    sprites.push(scene.addSprite({ texture: white, width: w, height: h, anchor: 0.5, tint: [r, g, b], alpha, layer: sensor ? -1 : 0 }));
    bodies.push(body.id);
    return body;
  }
  box(0, -0.25, 12, 0.5, [0.11, 0.22, 0.29, 1], 'static');
  for (let i = 0; i < 12; i++) {
    box(-2.8 + 0.003 * (i % 2), 0.255 + i * 0.505, 0.5, 0.5,
      i % 2 === 0 ? [0.83, 0.41, 0.21, 1] : [0.69, 0.28, 0.13, 1], 'dynamic');
  }
  const platform = box(0.8, 0.65, 1.4, 0.22, [0.18, 0.55, 0.65, 1], 'kinematic');
  box(0.8, 1.0, 0.46, 0.46, [0.88, 0.68, 0.28, 1], 'dynamic');
  box(3.62, 2.4, 0.65, 3.2, [0.24, 0.63, 0.42, 0.48], 'static', true);
  box(4.55, 2.4, 0.01, 3.2, [0.65, 0.74, 0.77, 1], 'static');
  const ball = world.createBody({ x: 2.4, y: 2.35, ccd: true, gravityScale: 0, shape: circleShape2D(0.07), friction: 0.2 });
  sprites.push(scene.addSprite({ texture: disc, width: 0.14, height: 0.14, tint: [0.93, 0.98, 0.33], anchor: 0.5 }));
  bodies.push(ball.id);
  const bodyHandles = Uint32Array.from(bodies);

  function launch(): void {
    ball.setPose(2.2, 2.35, 0);
    ball.velocity.set(100, 0);
    ball.angularVelocity = 0;
    status.textContent = 'Projectile in motion';
  }
  document.querySelector('#launch')!.addEventListener('click', launch);
  document.querySelector('#reset')!.addEventListener('click', () => location.reload());
  function resize(): void {
    engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
    const zoom = Math.min(canvas.clientWidth / 13, canvas.clientHeight / 7.3);
    if (zoom > 0) camera.setView(0, -3.2, zoom);
  }
  resize();
  addEventListener('resize', resize);

  let previous = -1, hits = 0, enters = 0;
  const poses = new Float64Array(bodyHandles.length * 3);
  const stats = { replay, timing, hits: 0, sensorEnters: 0, physicsTicks: 0, lateCompiles: 0, gpuErrors: 0 };
  harness.stats = stats;
  function frame(now: number): void {
    if (harness.error) return;
    try {
      platform.velocity.set(world.stepCount % 90 < 45 ? 0.65 : -0.65, 0);
      if (previous < 0) launch();
      world.step(previous < 0 ? 1 / 60 : Math.min(0.1, (now - previous) / 1000));
      previous = now;
      for (let i = 0; i < world.events.count; i++) {
        if (world.events.type[i] === SENSOR_ENTER_2D) enters++;
      }
      if (world.stats.ccdHits > 0) {
        hits += world.stats.ccdHits;
        status.textContent = 'Continuous collision caught the projectile';
      }
      // The camera's zoom does the scaling, so one world unit is one metre here; Y and the rotation flip from Y-up.
      world.writePoses(bodyHandles, poses);
      for (let i = 0; i < sprites.length; i++) {
        const sprite = sprites[i];
        sprite.x = poses[i * 3]; sprite.y = -poses[i * 3 + 1]; sprite.rotation = -poses[i * 3 + 2];
      }
      engine.render(scene, camera);
      harness.frame = engine.stats.frame;
      harness.ready = harness.frame >= 6;
      stats.hits = hits; stats.sensorEnters = enters; stats.physicsTicks = world.stepCount;
      stats.lateCompiles = engine.stats.lateCompiles; stats.gpuErrors = engine.stats.gpuErrors;
      requestAnimationFrame(frame);
    } catch (problem) {
      report(problem instanceof Error ? problem.message : String(problem));
    }
  }
  requestAnimationFrame(frame);
}

void main().catch(problem => report(problem instanceof Error ? problem.message : String(problem)));
