// Syncing 5,000 physics bodies to sprites each frame: the per-sprite loop docs/guides/2d.md used to recommend
// (world.writePose, then scene.setSpritePose with Y and the angle negated by hand) against the two bulk calls
// (world.writePoses, then scene.setSpritePosesYUp). Pure JavaScript in Node: no GPU is involved in either path.
//
//   node bench/render2d/pose-sync.ts [--bodies 5000] [--frames 300] [--reps 9] [--check]
//
// Each repetition runs both variants on the same scene state, in an order that alternates between repetitions, and
// reports the mean per synced frame. Both write the same quad bits, which every repetition checks. --check runs
// three frames of each and verifies only that. Timings from a loaded machine are diagnostic.
import { arch, cpus, platform } from 'node:os';
import { parseArgs } from 'node:util';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';

const { values } = parseArgs({ options: {
  bodies: { type: 'string', default: '5000' }, frames: { type: 'string', default: '300' }, reps: { type: 'string', default: '9' },
  check: { type: 'boolean', default: false },
} });
const count = Number(values.bodies), frames = values.check ? 3 : Number(values.frames), reps = values.check ? 1 : Number(values.reps);
for (const [name, value] of [['bodies', count], ['frames', frames], ['reps', reps]] as const) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
}
const PIXELS_PER_METER = 32;

const world = new World2D({ maxBodies: count + 1, maxColliders: count + 1, maxContacts: count * 4, sleepDelay: 0 });
world.createCollider(world.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(400, 1) });
const bodies = new Uint32Array(count);
const box = boxShape2D(0.5, 0.5), ball = circleShape2D(0.25);
for (let i = 0; i < count; i++) {
  bodies[i] = world.createBody({ position: [(i % 200) * 0.6 - 60, 0.3 + Math.floor(i / 200) * 0.6], angle: i * 0.1 });
  world.createCollider(bodies[i], { shape: i % 2 ? box : ball });
}
for (let i = 0; i < 60; i++) world.stepFixed();

function scene(): { scene: DrawScene; sprites: Uint32Array } {
  const record = (): TextureRecord => ({ width: 1, height: 1, users: 0 });
  const texture = { width: 1, height: 1 };
  const drawn = new DrawScene<TextureRecord, unknown>(createMemory(), null, { r: 0, g: 0, b: 0, a: 1 }, count, 0, new Map([[texture, record()]]), record(), () => {});
  const sprites = new Uint32Array(count);
  for (let i = 0; i < count; i++) sprites[i] = drawn.addSprite({ texture, width: 16, height: 16, pivotX: 0.5, pivotY: 0.5 });
  return { scene: drawn, sprites };
}
const loop = scene(), bulk = scene();
const pose = new Float64Array(3), poses = new Float64Array(count * 3);

function syncLoop(): void {
  for (let i = 0; i < count; i++) {
    world.writePose(bodies[i], pose);
    loop.scene.setSpritePose(loop.sprites[i], pose[0] * PIXELS_PER_METER, -pose[1] * PIXELS_PER_METER, -pose[2]);
  }
}

function syncBulk(): void {
  world.writePoses(bodies, poses);
  bulk.scene.setSpritePosesYUp(bulk.sprites, poses, count, PIXELS_PER_METER);
}

function time(sync: () => void): number {
  const start = performance.now();
  for (let f = 0; f < frames; f++) sync();
  return (performance.now() - start) / frames;
}

function quadBits(drawn: DrawScene): Uint32Array {
  drawn.prepare(-1e9, -1e9, 1e9, 1e9);
  return new Uint32Array(drawn.upload.buffer, 0, count * QUAD_FLOATS).slice();
}

function checkParity(): void {
  const a = quadBits(loop.scene), b = quadBits(bulk.scene);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`quad word ${i} differs between the loop and the bulk call`);
}

// Warm both paths before the first measured repetition.
time(syncLoop); time(syncBulk);
const samples = { loop: [] as number[], bulk: [] as number[] };
for (let rep = 0; rep < reps; rep++) {
  // A step between repetitions moves the poses, so neither variant reads values the other left in a cache.
  world.stepFixed();
  if (rep % 2 === 0) { samples.loop.push(time(syncLoop)); samples.bulk.push(time(syncBulk)); }
  else { samples.bulk.push(time(syncBulk)); samples.loop.push(time(syncLoop)); }
  checkParity();
}
const median = (list: number[]): number => {
  const sorted = list.slice().sort((x, y) => x - y), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const report = {
  case: 'pose-sync', bodies: count, frames, reps, check: values.check, parity: 'identical quad bits',
  node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model,
  ...(values.check ? {} : {
    loopMedianMs: median(samples.loop), bulkMedianMs: median(samples.bulk),
    speedup: median(samples.loop) / median(samples.bulk), samples,
  }),
};
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
