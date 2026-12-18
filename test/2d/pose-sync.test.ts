// Placing sprites from y-up poses (zorzajs/physics2d's convention: +Y up, counterclockwise angles). The y-up setters
// are gone in 0.8.0: a game writes s.x = x * k + ox; s.y = oy - y * k; s.rotation = -a, and the next render or pick
// places the quads. These cases prove those writes give the bits the setters before 0.8.0 wrote, the same bits whether
// sprites are placed together or one at a time, that bad values fail where they are now checked, and that the writes
// allocate nothing (pose-sync-alloc-probe.ts, in processes of its own).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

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

/** Two scenes with the same sprites: sizes, anchors, regions and layers drawn from `next`. */
function twins(count: number, next: () => number) {
  const a = fixture(), b = fixture();
  const spritesA: Sprite2D[] = [], spritesB: Sprite2D[] = [];
  for (let i = 0; i < count; i++) {
    const options = {
      width: 0.25 + next() * 40, height: 0.25 + next() * 40, anchorX: [0, 0.5, 1, next()][i & 3], anchorY: [0, 1, 0.5, next()][i & 3],
      layer: i % 3, region: { x: i % 4, y: 0, width: 4, height: 4 },
    };
    spritesA.push(a.scene.addSprite({ texture: a.texture, ...options }));
    spritesB.push(b.scene.addSprite({ texture: b.texture, ...options }));
  }
  return { a: a.scene, b: b.scene, spritesA, spritesB };
}

/** The y-up pose write a game makes for sprite i of `p`. */
function writeYUp(s: Sprite2D, p: Float64Array, i: number, k: number, ox: number, oy: number): void {
  s.x = p[i * 3] * k + ox; s.y = oy - p[i * 3 + 1] * k; s.rotation = -p[i * 3 + 2];
}

/** Each sprite's placed quad (corner and axes) as raw bits, read by slot after the scene places its marked sprites. */
function placedBits(scene: DrawScene, sprites: readonly Sprite2D[]): Uint32Array {
  scene.flushObjects();
  const out = new Float32Array(sprites.length * 6), records = scene.records;
  for (let i = 0; i < sprites.length; i++) {
    for (let j = 0; j < 6; j++) out[i * 6 + j] = records[sprites[i].slot * QUAD_FLOATS + j];
  }
  return new Uint32Array(out.buffer);
}

/**
 * The bits setSpritePose and setSpritePosesYUp wrote before 0.8.0 (#placePose), computed here: the screen position
 * (x, y) and angle given, and the sprite's anchor and size, Float32 storage of that double arithmetic.
 */
function referenceBits(sprites: readonly Sprite2D[], pose: (i: number) => readonly [x: number, y: number, angle: number]): Uint32Array {
  const out = new Float32Array(sprites.length * 6);
  for (let i = 0; i < sprites.length; i++) {
    const s = sprites[i], [x, y, angle] = pose(i);
    const px = s.anchorX, py = s.anchorY, width = s.width, height = s.height;
    const c = Math.cos(angle), sn = Math.sin(angle);
    const xx = c * width, xy = sn * width, yx = -sn * height, yy = c * height;
    out.set([x - px * xx - py * yx, y - px * xy - py * yy, xx, xy, yx, yy], i * 6);
  }
  return new Uint32Array(out.buffer);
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

test('y-up writes at the origin give the bits of the negation the guide recommends, placed together or one by one', () => {
  const next = random(11), count = 300;
  for (const scale of [1, 32, 0.37, 100]) {
    const { a, b, spritesA, spritesB } = twins(count, next);
    const p = poses(count, next);
    // At the origin a game negates by hand: oy - y * k with oy = 0 would turn a -0 from y * k into +0.
    for (let i = 0; i < count; i++) {
      const s = spritesA[i];
      s.x = p[i * 3] * scale; s.y = -p[i * 3 + 1] * scale; s.rotation = -p[i * 3 + 2];
    }
    for (let i = 0; i < count; i++) {
      const s = spritesB[i];
      s.x = p[i * 3] * scale; s.y = -p[i * 3 + 1] * scale; s.rotation = -p[i * 3 + 2];
      b.flushObjects();
    }
    assert.deepEqual(placedBits(a, spritesA),
      referenceBits(spritesA, i => [p[i * 3] * scale + -0, -0 - p[i * 3 + 1] * scale, -p[i * 3 + 2]]), `scale ${scale}: reference`);
    assert.deepEqual(bits(a, count), bits(b, count), `scale ${scale}`);
  }
});

test('y-up writes about an origin give the bits of the manual expression with that origin', () => {
  const next = random(12), count = 300;
  for (const [scale, originX, originY] of [[32, 400, 300], [1, -12.5, 7.25], [0.5, 1e-3, -640]]) {
    const { a, b, spritesA, spritesB } = twins(count, next);
    const p = poses(count, next);
    for (let i = 0; i < count; i++) writeYUp(spritesA[i], p, i, scale, originX, originY);
    for (let i = 0; i < count; i++) {
      const s = spritesB[i];
      s.x = originX + p[i * 3] * scale; s.y = originY - p[i * 3 + 1] * scale; s.rotation = -p[i * 3 + 2];
    }
    assert.deepEqual(placedBits(a, spritesA),
      referenceBits(spritesA, i => [p[i * 3] * scale + originX, originY - p[i * 3 + 1] * scale, -p[i * 3 + 2]]),
      `scale ${scale} origin ${originX}, ${originY}: reference`);
    assert.deepEqual(bits(a, count), bits(b, count), `scale ${scale} origin ${originX}, ${originY}`);
  }
});

test('one sprite placed at a time gets the bits of all placed together, and both keep the sprite size and anchor', () => {
  const next = random(13), count = 64;
  const { a, b, spritesA, spritesB } = twins(count, next);
  const p = poses(count, next);
  for (let i = 0; i < count; i++) writeYUp(spritesA[i], p, i, 16, 3, -5);
  for (let i = 0; i < count; i++) {
    writeYUp(spritesB[i], p, i, 16, 3, -5);
    b.flushObjects();
  }
  assert.deepEqual(bits(a, count), bits(b, count));

  // A quarter turn counterclockwise in y-up turns the sprite's width axis to point up the screen: -Y in the renderer.
  const { scene, texture } = fixture();
  const sprite = scene.addSprite({ texture, width: 10, height: 4, anchor: 0.5 });
  sprite.x = 1 * 10 + 100; sprite.y = 50 - 2 * 10; sprite.rotation = -(Math.PI / 2);
  scene.prepare(-1e3, -1e3, 1e3, 1e3);
  const [x, y, xx, xy, yx, yy] = scene.upload;
  assert.ok(Math.abs(xx) < 1e-6 && Math.abs(yy) < 1e-6);
  assert.deepEqual([x, y, xy, yx], [108, 35, -10, 4]);
  // Angle 0, scale 1 and origin 0: the rotation written is -0.
  const angle = 0;
  sprite.x = 1 * 1 + 0; sprite.y = 0 - 2 * 1; sprite.rotation = -angle;
  scene.prepare(-1e3, -1e3, 1e3, 1e3);
  assert.deepEqual(Array.from(scene.upload.subarray(0, 6)), [-4, -4, 10, -0, 0, 4]);
});

test('y-up pose writes fail on a bad scale at the write, on a bad position or rotation at the next placing, and on dead sprites', () => {
  const { scene, texture } = fixture();
  const sprites = [scene.addSprite({ texture }), scene.addSprite({ texture })];
  const line = scene.addLine({ x0: 0, y0: 0, x1: 1, y1: 1 });
  const p = new Float64Array([1, 2, 0.5, 3, 4, -0.5]);
  // The pose count and the bulk call's scale and origin are gone with setSpritePosesYUp; a sprite's own scale is
  // checked where it is written.
  for (const scale of [0, -1, Number.NaN, 1e39]) {
    assert.throws(() => { sprites[0].scale = scale; }, /positive finite scale/);
    assert.equal(sprites[0].scale, 1);
  }
  // A line has no pose fields: the type refuses them, and nothing at run time provides them.
  // @ts-expect-error a line is placed by its ends
  void line.rotation;
  assert.ok(!('x' in line) && !('y' in line) && !('rotation' in line));
  /** A bad value fails when the scene places it; a good value written over it then places. */
  const failsAtPlacing = (write: (s: Sprite2D) => void, message: string): void => {
    write(sprites[1]);
    assert.throws(() => scene.flushObjects(), /outside the drawable range/, message);
    writeYUp(sprites[1], p, 1, 1, 0, 0);
    scene.flushObjects();
  };
  for (const bad of [Number.NaN, Infinity, 1e39]) {
    failsAtPlacing(s => writeYUp(s, new Float64Array([bad, 0, 0]), 0, 1, 0, 0), `x ${bad}`);
    failsAtPlacing(s => writeYUp(s, new Float64Array([0, bad, 0]), 0, 1, 0, 0), `y ${bad}`);
    failsAtPlacing(s => writeYUp(s, new Float64Array([0, 0, bad === 1e39 ? Number.NaN : bad]), 0, 1, 0, 0), `angle ${bad}`);
    // An origin that is not finite reaches the position the same way.
    failsAtPlacing(s => writeYUp(s, p, 0, 1, bad, 0), `origin x ${bad}`);
    failsAtPlacing(s => writeYUp(s, p, 0, 1, 0, bad), `origin y ${bad}`);
    // So does a y-up factor that is not finite or leaves single precision.
    failsAtPlacing(s => writeYUp(s, p, 0, bad, 0, 0), `factor ${bad}`);
  }
  // 1e30 scaled by 1e9 leaves single precision: the scaled value is what is checked, at render as well.
  writeYUp(sprites[0], new Float64Array([1e30, 0, 0]), 0, 1e9, 0, 0);
  assert.throws(() => scene.prepare(-1, -1, 1, 1), /outside the drawable range/);
  writeYUp(sprites[0], p, 0, 1, 0, 0);
  scene.prepare(-1, -1, 1, 1);
  // A removed sprite's writes fail; the other sprite and a new sprite on the freed slot still work.
  sprites[1].remove();
  assert.throws(() => writeYUp(sprites[1], p, 1, 1, 0, 0), /removed/);
  writeYUp(sprites[0], p, 0, 1, 0, 0);
  const reused = scene.addSprite({ texture });
  assert.ok(reused !== sprites[1]);
  assert.equal(reused.slot, sprites[1].slot);
  writeYUp(reused, p, 1, 1, 0, 0);
  scene.flushObjects();
  assert.equal(reused.x, 3);
  scene.destroy();
  assert.throws(() => writeYUp(sprites[0], p, 0, 1, 0, 0), /destroyed/);
});

test('y-up pose writes mark the scene for preparation and redraw the moved sprites', () => {
  const { scene, texture } = fixture();
  const sprites = [scene.addSprite({ texture }), scene.addSprite({ texture })];
  assert.equal(scene.prepare(0, 0, 100, 100), true);
  assert.equal(scene.prepare(0, 0, 100, 100), false);
  const p = new Float64Array([1, -2, 0, 3, -4, 0]);
  for (let i = 0; i < 2; i++) writeYUp(sprites[i], p, i, 2, 0, 0);
  assert.equal(scene.prepare(0, 0, 100, 100), true);
  assert.deepEqual([scene.upload[0], scene.upload[1], scene.upload[QUAD_FLOATS], scene.upload[QUAD_FLOATS + 1]], [2, 4, 6, 8]);
});

test('placing sprites from y-up poses allocates nothing, early or settled', async () => {
  const outputs = await checkAllocationProbe(new URL('./pose-sync-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"y-up pose writes, 1,000 sprites","sampledBytes":0,/);
    assert.match(output, /"name":"y-up pose write, one sprite, early frames","sampledBytes":0,/);
    assert.match(output, /"name":"y-up pose write, one sprite","sampledBytes":0,/);
  }
});

test('follow converts y-up poses for sprites and groups and releases a removed body', () => {
  const { scene, texture } = fixture();
  const sprite = scene.addSprite({ texture }), group = scene.addGroup();
  const body = {
    alive: true, id: 1,
    world: {
      writePose(_id: number, out: Float64Array) { out.set([2, 3, 0.5]); return out; },
      _drawPose(_id: number, out: Float64Array) { out.set([1, 2, 0.25]); },
    },
  };
  sprite.follow(body, { originX: 20, originY: 40, pixelsPerMeter: 10 });
  const invalid = { ...body, world: { writePose(): never { throw new Error('invalid pose'); } } };
  assert.throws(() => sprite.follow(invalid, { interpolate: false }), /invalid pose/);
  group.follow(body, { interpolate: false });
  scene.flushObjects();
  assert.deepEqual([sprite.x, sprite.y, sprite.rotation], [30, 20, -0.25]);
  assert.deepEqual([group.x, group.y, group.rotation], [2, -3, -0.5]);
  assert.throws(() => { sprite.x = 0; }, /follow\(null\)/);
  assert.throws(() => { group.rotation = 0; }, /follow\(null\)/);
  group.follow(null);
  group.x = 8;
  body.alive = false;
  scene.flushObjects();
  assert.equal(sprite.x, 30);
  sprite.x = 42;
  assert.equal(group.x, 8);
});

test('drawing interpolates the last two fixed ticks without changing simulation poses', async () => {
  const { World2D } = await import('../../src/physics2d/world.ts');
  const world = new World2D({ timestep: 0.125, gravity: [0, -8] });
  const body = world.createBody();
  const id = typeof body === 'number' ? body : (body as { id: number }).id;
  const pose = new Float64Array(3);
  world._drawPose(id, pose);
  world.step(0.3125);
  world._drawPose(id, pose);
  assert.equal(pose[1], -0.25);
  world.writePose(id, pose);
  assert.equal(pose[1], -0.375);
  world.stepFixed();
  world._drawPose(id, pose);
  assert.equal(pose[1], -0.75);
});

test('teleporting a followed body resets only its own interpolation history', async () => {
  const { World2D } = await import('../../src/physics2d/world.ts');
  const world = new World2D({ timestep: 0.125, gravity: [0, -8] });
  const body = world.createBody(), other = world.createBody();
  const { scene, texture } = fixture();
  const sprite = scene.addSprite({ texture }), group = scene.addGroup();
  sprite.follow(body);
  group.follow(other);
  world.step(0.3125);
  body.setPose(8, 4, 0.5);
  scene.flushObjects();
  assert.deepEqual([sprite.x, sprite.y, sprite.rotation], [8, -4, -0.5]);
  assert.equal(group.y, 0.25);
});
