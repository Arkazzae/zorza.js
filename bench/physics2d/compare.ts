import { physicsScenes2D, type WorkScene2D } from '../../examples/physics2d/workload-scenes.ts';
import { rapier2D, zorza2D, type BenchEngine2D, type BenchWorld2D, type RapierOptions2D } from './adapter.ts';

const WARM_TICKS = 180, SAMPLES = 48, TICKS_PER_SAMPLE = 8;
const MAX_OVERLAP = 0.005;
const CONTROL_PAIRS = 5;

interface ComparisonOptions2D { scene?: string; pileGate?: boolean }

interface Quality2D {
  ok: boolean;
  peakOverlap?: number;
  peakWallError?: number;
  escapeCount?: number;
  sensorMismatches?: number;
  sleepFailures?: number;
  topDrift?: number;
  topHeight?: number;
  dropped: number;
}

interface Timing2D { meanMs: number; medianMs: number; p95Ms: number }

function advance(scene: WorkScene2D, world: BenchWorld2D, tick: number): void {
  scene.input?.(tick, world);
  world.step();
}

/** SAT on two nominal 0.5 m squares. Used for quality checks outside the timer. */
function depth(a: Float64Array, b: Float64Array): number {
  const ac = Math.cos(a[2]), as = Math.sin(a[2]), bc = Math.cos(b[2]), bs = Math.sin(b[2]);
  const x = b[0] - a[0], y = b[1] - a[1];
  const radius = 0.25 * (1 + Math.abs(ac * bc + as * bs) + Math.abs(ac * bs - as * bc));
  const separation = Math.max(Math.abs(ac * x + as * y), Math.abs(-as * x + ac * y), Math.abs(bc * x + bs * y), Math.abs(-bs * x + bc * y));
  return Math.max(0, radius - separation);
}

function quality(scene: WorkScene2D, engine: BenchEngine2D, timed = false): Quality2D {
  const world = engine.create(scene, !timed);
  try {
    if (scene.name === 'sparse' || scene.name === 'shared-x') {
      const count = scene.bodies.length, width = scene.name === 'shared-x' ? 1 : 16;
      let sensorMismatches = 0, prior = 0;
      for (let tick = 0; tick < count + width; tick++) {
        advance(scene, world, tick);
        const current = Number(tick % count + width < count);
        if (world.enters !== current || world.exits !== prior) sensorMismatches++;
        prior = current;
      }
      return { ok: sensorMismatches === 0 && world.dropped === 0, sensorMismatches, dropped: world.dropped };
    }

    if (scene.name === 'ccd') {
      const lanes = scene.bodies.length / 2, pose = new Float64Array(3);
      let peakWallError = 0;
      for (let tick = 0; tick < 120; tick++) {
        advance(scene, world, tick);
        const lane = tick % lanes, wall = scene.bodies[lane * 2], angle = wall.angle ?? 0;
        world.pose(lane * 2 + 1, pose);
        const distance = Math.cos(angle) * (pose[0] - wall.x) + Math.sin(angle) * (pose[1] - wall.y);
        peakWallError = Math.max(peakWallError, Math.abs(distance + 0.055));
      }
      return { ok: peakWallError <= MAX_OVERLAP && world.dropped === 0, peakWallError, dropped: world.dropped };
    }

    const poses = scene.bodies.map(() => new Float64Array(3));
    const stack = scene.name === 'stack';
    let peakOverlap = 0, escapeCount = 0, sleepFailures = 0;
    const ticks = timed ? WARM_TICKS + SAMPLES * TICKS_PER_SAMPLE : 420;
    for (let tick = 0; tick < ticks; tick++) {
      advance(scene, world, tick);
      // The stack starts almost settled. The piled boxes land first, then
      // their residual overlap is measured over the same settled window.
      for (let i = 1; i < poses.length; i++) {
        const p = poses[i];
        world.pose(i, p);
        if (tick >= 299 && stack && !world.sleeping(i)) sleepFailures++;
        if (Math.abs(p[0]) > 10 || p[1] < -0.5 || !Number.isFinite(p[0] + p[1] + p[2])) escapeCount++;
        if (!stack && tick < 299) continue;
        peakOverlap = Math.max(peakOverlap, 0.25 * (Math.abs(Math.cos(p[2])) + Math.abs(Math.sin(p[2]))) - p[1]);
        for (let j = 1; j < i; j++) peakOverlap = Math.max(peakOverlap, depth(p, poses[j]));
      }
    }
    const top = poses[poses.length - 1], topDrift = Math.abs(top[0]), topHeight = top[1];
    return {
      ok: peakOverlap <= MAX_OVERLAP && escapeCount === 0 && sleepFailures === 0 && world.dropped === 0 &&
        (!stack || (topHeight >= 5.7 && topDrift <= 0.25)),
      peakOverlap, escapeCount, sleepFailures, topDrift, topHeight, dropped: world.dropped,
    };
  } finally { world.dispose(); }
}

function timing(scene: WorkScene2D, engine: BenchEngine2D): Timing2D {
  const world = engine.create(scene, false);
  try {
    const samples = new Float64Array(SAMPLES);
    for (let i = 0; i < WARM_TICKS; i++) advance(scene, world, i);
    let meanMs = 0;
    for (let i = 0; i < samples.length; i++) {
      const start = performance.now(), base = WARM_TICKS + i * TICKS_PER_SAMPLE;
      for (let j = 0; j < TICKS_PER_SAMPLE; j++) advance(scene, world, base + j);
      samples[i] = (performance.now() - start) / TICKS_PER_SAMPLE;
      meanMs += samples[i];
    }
    if (world.dropped) throw new Error(`${engine.id} dropped data during ${scene.name} (${world.dropped})`);
    samples.sort();
    return { meanMs: meanMs / samples.length, medianMs: samples[Math.ceil(samples.length / 2) - 1], p95Ms: samples[Math.ceil(samples.length * 0.95) - 1] };
  } finally { world.dispose(); }
}

export async function comparePhysics2D(
  reps: number, rapierOptions?: RapierOptions2D, zorzaIterations?: number, options: ComparisonOptions2D = {},
) {
  const engines = [zorza2D(zorzaIterations), await rapier2D(rapierOptions)];
  const scenes = physicsScenes2D().filter(scene => options.scene === undefined || scene.name === options.scene);
  if (!scenes.length) throw new Error(`Unknown 2D physics scene: ${options.scene}`);
  return {
    reps, warmTicks: WARM_TICKS, samples: SAMPLES, ticksPerSample: TICKS_PER_SAMPLE,
    scenes: scenes.map((scene, index) => {
      const needsControl = options.pileGate && scene.name === 'pile';
      const rows = engines.map(engine => ({
        engine: engine.id, version: engine.version, ...engine.settings(scene),
        quality: quality(scene, engine), timedQuality: scene.name === 'pile' ? quality(scene, engine, true) : undefined,
        timing: [] as Timing2D[],
      }));
      let control: { calibration: number[]; validation: number[] } | undefined;
      if (rows.every(row => row.quality.ok && (row.timedQuality?.ok ?? true))) {
        if (needsControl) {
          // Prime both implementations on the timed path before collecting A/A and A/B.
          for (const engine of engines) timing(scene, engine);
          const sampleControl = (): number[] => Array.from({ length: CONTROL_PAIRS }, () => {
            const first = timing(scene, engines[0]), second = timing(scene, engines[0]);
            return second.meanMs / first.meanMs;
          });
          control = { calibration: sampleControl(), validation: sampleControl() };
        }
        for (let rep = 0; rep < reps; rep++) {
          for (let e = 0; e < engines.length; e++) {
            const offset = (index + rep + e) % engines.length;
            rows[offset].timing.push(timing(scene, engines[offset]));
          }
        }
      }
      return { name: scene.name, rows, control };
    }),
  };
}
