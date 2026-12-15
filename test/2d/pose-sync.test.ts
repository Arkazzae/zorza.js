// Placing sprites from y-up poses (zorzajs/physics2d's convention: +Y up, counterclockwise angles) in one call:
// setSpritePosesYUp and setSpritePoseYUp write the same quad bits as the per-sprite loop with the negation done by
// hand, validate like setSpritePose, and allocate nothing (pose-sync-alloc-probe.ts, in processes of its own).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import { createMemory } from '../../src/gpu/resources.ts';

function fixture(capacity = 512) {
  const record = (): TextureRecord => ({ width: 8, height: 4, users: 0 });
  const texture = { width: 8, height: 4 };
  return { scene: new DrawScene<TextureRecord, unknown>(createMemory(), null, { r: 0, g: 0, b: 0, a: 1 }, capacity, 4,
    new Map([[texture, record()]]), record(), () => {}), texture };
}

// A deterministic generator, so a failure names a reproducible case.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two scenes with the same sprites: sizes, pivots, regions and layers drawn from `next`. */
function twins(count: number, next: () => number) {
  const a = fixture(), b = fixture();
  const handlesA = new Uint32Array(count), handlesB = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const options = {
      width: 0.25 + next() * 40, height: 0.25 + next() * 40, pivotX: [0, 0.5, 1, next()][i & 3], pivotY: [0, 1, 0.5, next()][i & 3],
      layer: i % 3, region: { x: i % 4, y: 0, width: 4, height: 4 },
    };
    handlesA[i] = a.scene.addSprite({ texture: a.texture, ...options });
    handlesB[i] = b.scene.addSprite({ texture: b.texture, ...options });
  }
  return { a: a.scene, b: b.scene, handlesA, handlesB };
}

/** The scene's prepared quads as raw bits, so a sign of zero or a last-place difference is a difference. */
function bits(scene: DrawScene, count: number): Uint32Array {
  scene.prepare(-1e9, -1e9, 1e9, 1e9);
  assert.equal(scene.visible, count);
  return new Uint32Array(scene.upload.buffer, 0, count * QUAD_FLOATS).slice();
}

function poses(count: number, next: () => number): Float64Array {
  const out = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const kind = i % 7;
    // Exact zeros of both signs, a quarter turn and plain values: where a sign of zero or the order of an addition
    // could differ from the manual expression.
    out[i * 3] = kind === 0 ? 0 : kind === 1 ? -0 : (next() - 0.5) * 300;
    out[i * 3 + 1] = kind === 0 ? -0 : kind === 1 ? 0 : (next() - 0.5) * 300;
    out[i * 3 + 2] = kind < 2 ? (kind ? -0 : 0) : kind === 2 ? Math.PI / 2 : (next() - 0.5) * 20;
  }
  return out;
}

test('setSpritePosesYUp at the origin writes the bits of the negation the guide used to recommend', () => {
  const next = random(11), count = 300;
  for (const scale of [1, 32, 0.37, 100]) {
    const { a, b, handlesA, handlesB } = twins(count, next);
    const p = poses(count, next);
    a.setSpritePosesYUp(handlesA, p, count, scale);
    for (let i = 0; i < count; i++) b.setSpritePose(handlesB[i], p[i * 3] * scale, -p[i * 3 + 1] * scale, -p[i * 3 + 2]);
    assert.deepEqual(bits(a, count), bits(b, count), `scale ${scale}`);
  }
});

test('setSpritePosesYUp about an origin writes the bits of the manual expression with that origin', () => {
  const next = random(12), count = 300;
  for (const [scale, originX, originY] of [[32, 400, 300], [1, -12.5, 7.25], [0.5, 1e-3, -640]]) {
    const { a, b, handlesA, handlesB } = twins(count, next);
    const p = poses(count, next);
    a.setSpritePosesYUp(handlesA, p, count, scale, originX, originY);
    for (let i = 0; i < count; i++) {
      b.setSpritePose(handlesB[i], originX + p[i * 3] * scale, originY - p[i * 3 + 1] * scale, -p[i * 3 + 2]);
    }
    assert.deepEqual(bits(a, count), bits(b, count), `scale ${scale} origin ${originX}, ${originY}`);
  }
});

test('setSpritePoseYUp places one sprite as the bulk call does, and both keep the sprite size and pivot', () => {
  const next = random(13), count = 64;
  const { a, b, handlesA, handlesB } = twins(count, next);
  const p = poses(count, next);
  a.setSpritePosesYUp(handlesA, p, count, 16, 3, -5);
  for (let i = 0; i < count; i++) b.setSpritePoseYUp(handlesB[i], p[i * 3], p[i * 3 + 1], p[i * 3 + 2], 16, 3, -5);
  assert.deepEqual(bits(a, count), bits(b, count));

  // A quarter turn counterclockwise in y-up turns the sprite's width axis to point up the screen: -Y in the renderer.
  const { scene, texture } = fixture();
  const sprite = scene.addSprite({ texture, width: 10, height: 4, pivotX: 0.5, pivotY: 0.5 });
  scene.setSpritePoseYUp(sprite, 1, 2, Math.PI / 2, 10, 100, 50);
  scene.prepare(-1e3, -1e3, 1e3, 1e3);
  const [x, y, xx, xy, yx, yy] = scene.upload;
  assert.ok(Math.abs(xx) < 1e-6 && Math.abs(yy) < 1e-6);
  assert.deepEqual([x, y, xy, yx], [108, 35, -10, 4]);
  // Default angle, scale and origin.
  scene.setSpritePoseYUp(sprite, 1, 2);
  scene.prepare(-1e3, -1e3, 1e3, 1e3);
  assert.deepEqual(Array.from(scene.upload.subarray(0, 6)), [-4, -4, 10, -0, 0, 4]);
});

test('setSpritePosesYUp validates its count, scale, origin, handles and poses', () => {
  const { scene, texture } = fixture();
  const sprites = new Uint32Array([scene.addSprite({ texture }), scene.addSprite({ texture })]);
  const line = scene.addLine({ x0: 0, y0: 0, x1: 1, y1: 1 });
  const p = new Float64Array([1, 2, 0.5, 3, 4, -0.5]);
  assert.throws(() => scene.setSpritePosesYUp(sprites, p, 3), /pose count exceeds/);
  assert.throws(() => scene.setSpritePosesYUp(sprites, p.subarray(0, 5), 2), /pose count exceeds/);
  assert.throws(() => scene.setSpritePosesYUp(sprites, p, -1), /pose count exceeds/);
  assert.throws(() => scene.setSpritePosesYUp(sprites, p, 1.5), /pose count exceeds/);
  for (const [scale, ox, oy] of [[0, 0, 0], [-1, 0, 0], [Number.NaN, 0, 0], [1e39, 0, 0], [1, Infinity, 0], [1, 0, Number.NaN]]) {
    assert.throws(() => scene.setSpritePosesYUp(sprites, p, 2, scale, ox, oy), /finite positive scale/);
    assert.throws(() => scene.setSpritePoseYUp(sprites[0], 0, 0, 0, scale, ox, oy), /finite positive scale/);
  }
  assert.throws(() => scene.setSpritePosesYUp(new Uint32Array([sprites[0], line]), p, 2), /expected a sprite handle/);
  assert.throws(() => scene.setSpritePoseYUp(line, 0, 0), /expected a sprite handle/);
  for (const bad of [Number.NaN, Infinity, 1e39]) {
    assert.throws(() => scene.setSpritePosesYUp(sprites, new Float64Array([0, 0, 0, bad, 0, 0]), 2), /expected finite coordinates/);
    assert.throws(() => scene.setSpritePosesYUp(sprites, new Float64Array([0, 0, 0, 0, bad, 0]), 2), /expected finite coordinates/);
    assert.throws(() => scene.setSpritePosesYUp(sprites, new Float64Array([0, 0, 0, 0, 0, bad === 1e39 ? Number.NaN : bad]), 2),
      /expected finite coordinates/);
  }
  // 1e30 scaled by 1e9 leaves single precision: the scaled value is what is checked.
  assert.throws(() => scene.setSpritePoseYUp(sprites[0], 1e30, 0, 0, 1e9), /expected finite coordinates/);
  scene.setSpritePosesYUp(sprites, p, 0);
  scene.remove(sprites[1]);
  assert.throws(() => scene.setSpritePosesYUp(sprites, p, 2), /stale or invalid/);
  scene.setSpritePosesYUp(sprites, p, 1);
  scene.destroy();
  assert.throws(() => scene.setSpritePosesYUp(sprites, p, 1), /destroyed/);
});

test('setSpritePosesYUp marks the scene for preparation once and redraws the moved sprites', () => {
  const { scene, texture } = fixture();
  const sprites = new Uint32Array([scene.addSprite({ texture }), scene.addSprite({ texture })]);
  assert.equal(scene.prepare(0, 0, 100, 100), true);
  assert.equal(scene.prepare(0, 0, 100, 100), false);
  scene.setSpritePosesYUp(sprites, new Float64Array([1, -2, 0, 3, -4, 0]), 2, 2);
  assert.equal(scene.prepare(0, 0, 100, 100), true);
  assert.deepEqual([scene.upload[0], scene.upload[1], scene.upload[QUAD_FLOATS], scene.upload[QUAD_FLOATS + 1]], [2, 4, 6, 8]);
});

test('placing sprites from y-up poses has no sampled steady-state allocations', () => {
  const script = fileURLToPath(new URL('./pose-sync-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  for (const extra of [[], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0']]) {
    const run = spawnSync(process.execPath, [...flags, ...extra, script], { encoding: 'utf8', timeout: 120_000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${extra.join(' ') || 'default flags'}: ${run.stderr || run.signal || 'pose allocation probe failed'}`);
  }
});
