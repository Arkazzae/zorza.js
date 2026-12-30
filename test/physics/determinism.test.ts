import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { World, H, S, rng, axisAngle, discStack, table, slot } from './helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PHYSICS = resolve(HERE, '../../src/physics');

/** A mixed scene: every convex shape, a disc stack, a kinematic platform. */
function scene(seed: number, opts = {}): World {
  const w = new World({ maxBodies: 512, ...opts });
  table(w, 0.05);
  w._createBody({ type: 'static', shape: S.halfSpace(0, 1, 0, -0.5) });
  const r = rng(seed);
  const hull = S.convexHull([0.1, 0, 0, -0.1, 0, 0, 0, 0.12, 0, 0, -0.08, 0, 0, 0, 0.1, 0, 0.05, -0.1, 0.07, 0.07, 0.07]);
  const shapes = [S.sphereShape(0.05), S.boxShape(0.12, 0.08, 0.1), S.capsuleShape(0.03, 0.1), S.cylinderShape(0.05, 0.06), hull, S.boxShape(0.1, 0.1, 0.1, 0.01)];
  for (let i = 0; i < 40; i++) {
    w._createBody({
      shape: shapes[i % shapes.length],
      position: [(r() - 0.5) * 0.6, 0.2 + i * 0.06, (r() - 0.5) * 0.6],
      quaternion: axisAngle(0.6, 0.48, 0.64, r() * 6),
      velocity: [(r() - 0.5), 0, (r() - 0.5)],
      angularVelocity: [r() * 4 - 2, r() * 4 - 2, r() * 4 - 2],
      friction: 0.3 + 0.5 * r(), restitution: 0.3 * r(),
    });
  }
  discStack(w, 8, 0.6, 0.6);
  const k = w._createBody({ type: 'kinematic', shape: S.boxShape(0.4, 0.04, 0.4), position: [-0.6, 0.1, -0.6] });
  H(w).setAngularVelocity(k, 0, 1, 0);
  return w;
}

test('two worlds with the same inputs hash equally at every step', () => {
  const a = scene(7), b = scene(7);
  for (let i = 0; i < 300; i++) {
    a.step(1 / 60); b.step(1 / 60);
    assert.equal(a.hash(), b.hash(), `step ${i}`);
  }
  // A different input diverges.
  const c = scene(8);
  c.step(1 / 60);
  assert.notEqual(a.hash(), c.hash());
});

test('irregular frame times give the same result as the same fixed steps', () => {
  const a = scene(3), b = scene(3);
  for (let i = 0; i < 120; i++) a.step(1 / 60);
  // 1/30 then 1/60 pairs, accumulating the same 120 fixed steps.
  let t = 0;
  while (b.stepCount < 120) { b.step(t % 2 === 0 ? 1 / 30 + 1e-9 : 1e-9); t++; }
  assert.equal(b.stepCount, 120);
  assert.equal(a.hash(), b.hash());
});

test('snapshot, step, restore, step gives the same hashes', () => {
  const w = scene(11);
  for (let i = 0; i < 90; i++) w.step(1 / 60);
  const snap = w.snapshot();
  const first: number[] = [];
  for (let i = 0; i < 200; i++) { w.step(1 / 60); first.push(w.hash()); }
  w.restore(snap);
  for (let i = 0; i < 200; i++) { w.step(1 / 60); assert.equal(w.hash(), first[i], `step ${i} after restore`); }
});

test('a snapshot taken while discs pour onto a pile restores bit for bit', () => {
  // Thin discs landing on each other while more are created: warm-start
  // impulses by feature id, restitution's approach speeds, overlap being
  // pushed out and the sleep timers it holds, new bodies after the restore.
  const w = new World();
  table(w);
  const disc = S.cylinderShape(0.0195, 0.0033);
  const pour = (i: number): void => {
    if (i % 6 !== 0 || i >= 60) return;
    const r = rng(100 + i);
    for (let k = 0; k < 8; k++) {
      w._createBody({ shape: disc, mass: 0.0115, friction: 0.5, restitution: 0.2, position: [(r() - 0.5) * 0.06, 0.1 + r() * 0.05, (r() - 0.5) * 0.06], quaternion: axisAngle(r() - 0.5, r() - 0.5, r() - 0.5, r() * 6), velocity: [0, -1, 0] });
    }
  };
  for (let i = 0; i < 30; i++) { pour(i); w.step(1 / 60); }
  const snap = w.snapshot();
  const first: number[] = [];
  for (let i = 30; i < 240; i++) { pour(i); w.step(1 / 60); first.push(w.hash()); }
  w.restore(snap);
  for (let i = 30; i < 240; i++) { pour(i); w.step(1 / 60); assert.equal(w.hash(), first[i - 30], `step ${i} after restore`); }
});

test('restore undoes bodies created and destroyed after the snapshot', () => {
  const w = scene(5);
  for (let i = 0; i < 60; i++) w.step(1 / 60);
  const snap = w.snapshot(new Uint8Array(w.snapshotSize));
  const ref: number[] = [];
  for (let i = 0; i < 120; i++) { w.step(1 / 60); ref.push(w.hash()); }
  w.restore(snap);
  // Mutate: add bodies, delete some, then go back.
  const extra = w._createBody({ shape: S.sphereShape(0.04), position: [0, 1, 0] });
  H(w).destroyBody(w.bodies.handle[5]);
  H(w).destroyBody(w.bodies.handle[9]);
  for (let i = 0; i < 30; i++) w.step(1 / 60);
  H(w).destroyBody(extra);
  w.restore(snap);
  for (let i = 0; i < 120; i++) { w.step(1 / 60); assert.equal(w.hash(), ref[i], `step ${i}`); }
});

test('sleeping and waking survive a restore', () => {
  const w = new World();
  table(w);
  const discs = discStack(w, 5);
  for (let i = 0; i < 120; i++) w.step(1 / 60);
  assert.ok(discs.every(c => !H(w).isAwake(c)), 'stack asleep');
  const snap = w.snapshot();
  const ref: number[] = [];
  const ball = w._createBody({ shape: S.sphereShape(0.01), position: [0.005, 0.1, 0], density: 7800 });
  for (let i = 0; i < 90; i++) { w.step(1 / 60); ref.push(w.hash()); }
  assert.ok(discs.some(c => H(w).isAwake(c)) || w.bodies.sleepTime[slot(w, discs[0])] > 0, 'impact woke the stack');
  w.restore(snap);
  const ball2 = w._createBody({ shape: S.sphereShape(0.01), position: [0.005, 0.1, 0], density: 7800 });
  assert.equal(ball2, ball);
  for (let i = 0; i < 90; i++) { w.step(1 / 60); assert.equal(w.hash(), ref[i]); }
});

// ---- source scan ------------------------------------------------------------

/** Math members allowed on the step path: exact in IEEE 754 or correctly rounded (clz32: an integer result, as in tools/check-architecture.ts's MATH_ALLOWED; src/core/handle.ts's handleSplit uses it). */
const ALLOWED = new Set(['sqrt', 'abs', 'min', 'max', 'floor', 'ceil', 'trunc', 'round', 'sign', 'imul', 'clz32', 'fround', 'PI', 'SQRT1_2', 'SQRT2']);

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1').replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
}

function stepClosure(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(f, 'utf8');
    // Value imports only: `import type` is erased and never runs.
    for (const m of src.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'/gm)) stack.push(resolve(dirname(f), m[1]));
    for (const m of src.matchAll(/^\s*export\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'/gm)) stack.push(resolve(dirname(f), m[1]));
  }
  return [...seen];
}

test('the step path uses only + − × ÷ and Math.sqrt-class functions', () => {
  const files = stepClosure(join(PHYSICS, 'world.ts'));
  assert.ok(files.length >= 10, `closure ${files.length} files`);
  const bad: string[] = [];
  for (const f of files) {
    const src = stripComments(readFileSync(f, 'utf8'));
    for (const m of src.matchAll(/\bMath\.([A-Za-z0-9_]+)/g)) if (!ALLOWED.has(m[1])) bad.push(`${f.split('/').pop()}: Math.${m[1]}`);
    if (/\*\*/.test(src)) bad.push(`${f.split('/').pop()}: ** operator`);
    if (/\bMath\s*\[/.test(src)) bad.push(`${f.split('/').pop()}: computed Math access`);
  }
  assert.deepEqual(bad, []);
});

test('setup-only modules are not reachable from step()', () => {
  const files = stepClosure(join(PHYSICS, 'world.ts')).map(f => f.split('/').pop());
  for (const setupOnly of ['builders.ts', 'character.ts', 'debug-draw.ts', 'mesh-builder.ts']) assert.ok(!files.includes(setupOnly), `${setupOnly} is imported by the step path`);
});

test('a frame spanning three decimal ticks gives the same state as three frames', () => {
  for (const h of [0.01, 0.02]) {
    const one = new World({ timestep: h }), three = new World({ timestep: h });
    for (const w of [one, three]) w.createBody({ shape: S.sphereShape(1) });
    one.step(3 * h);
    for (let i = 0; i < 3; i++) three.step(h);
    assert.equal(one.stepCount, 3);
    assert.equal(one.alpha, 0);
    assert.equal(one.hash(), three.hash());
    one.step(h * 0.999999);
    assert.equal(one.stepCount, 3);
  }
});
