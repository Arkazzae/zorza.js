// Sprite, line, group, block and text objects never write through a stale reference, and compute the same quad bits as
// 0.7.2's handle calls (reproduced here from 7a3bb715's #placePose and sprite-tools' group, since the scene no longer
// has them). Each safety check here was taken out of the source once, and the test that covers it failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DrawScene, QUAD_FLOATS, type TextureRecord } from '../../src/2d/scene.ts';
import { attachPicking } from '../../src/2d/pick-index.ts';
import { addMany2D } from '../../src/2d/many.ts';
import { createMemory } from '../../src/gpu/resources.ts';

const record = (width: number, height: number): TextureRecord => ({ width, height, users: 0 });
const bunny = { width: 26, height: 37 }, gun = { width: 8, height: 30 };

function makeScene(capacity = 64, picking = false, lines = 0): DrawScene {
  const lookup = new Map([[bunny, record(26, 37)], [gun, record(8, 30)]]);
  const scene = new DrawScene<TextureRecord, unknown>(createMemory(), null, [0, 0, 0, 1], capacity, lines, lookup, record(1, 1), () => {});
  if (picking) attachPicking(scene);
  return scene;
}

function quad(scene: DrawScene, slot: number): number[] {
  scene.prepare(-1e9, -1e9, 1e9, 1e9);
  return Array.from(new Uint32Array(scene.records.buffer, slot * QUAD_FLOATS * 4, QUAD_FLOATS)).slice(0, 6);
}

/** Today's #placePose (7a3bb715, scene.ts), operation for operation, as float32 bits. */
function todayPose(x: number, y: number, angle: number, width: number, height: number, px: number, py: number): number[] {
  const c = Math.cos(angle), s = Math.sin(angle);
  const xx = c * width, xy = s * width, yx = -s * height, yy = c * height;
  return Array.from(new Uint32Array(new Float32Array([x - px * xx - py * yx, y - px * xy - py * yy, xx, xy, yx, yy]).buffer));
}

/** Today's sprite-tools group (7a3bb715) placing one member, without a clip. */
function todayGroup(gx: number, gy: number, ga: number, gs: number, x: number, y: number, a: number, w: number, h: number, px: number, py: number): number[] {
  const cos = Math.cos(ga) * gs, sin = Math.sin(ga) * gs;
  const X = gx + x * cos - y * sin, Y = gy + x * sin + y * cos;
  const c = Math.cos(a + ga) * gs, s = Math.sin(a + ga) * gs;
  const xx = c * w, xy = s * w, yx = -s * h, yy = c * h;
  return Array.from(new Uint32Array(new Float32Array([X + (0 - px) * xx + (0 - py) * yx, Y + (0 - px) * xy + (0 - py) * yy, xx, xy, yx, yy]).buffer));
}

test('a removed sprite refuses writes', () => {
  const scene = makeScene();
  const sprite = scene.addSprite({ texture: bunny, x: 10, y: 20 });
  sprite.remove();
  assert.equal(sprite.alive, false);
  assert.throws(() => { sprite.x = 5; }, /item was removed/);
  assert.throws(() => sprite.rotation, /item was removed/);
  assert.throws(() => { sprite.tint = '#ff0000'; }, /item was removed/);
});

test('a destroyed scene refuses writes', () => {
  const scene = makeScene(64, false, 2);
  const sprite = scene.addSprite({ texture: bunny });
  const line = scene.addLine({ x0: 0, y0: 0, x1: 5, y1: 5 });
  const many = addMany2D(scene, gun, 4);
  scene.destroy();
  assert.throws(() => { sprite.y = 5; }, /scene was destroyed/);
  assert.throws(() => line.set(1, 1, 2, 2), /scene was destroyed/);
  assert.throws(() => many.changed(), /scene was destroyed/);
});

test('a reused slot does not reach the new owner', () => {
  const scene = makeScene();
  scene.addSprite({ texture: gun });
  const old = scene.addSprite({ texture: bunny, x: 1 });
  const slot = old.slot;
  old.remove();
  const owner = scene.addSprite({ texture: gun, x: 300, y: 40 });
  // The pool hands back the last freed slot first.
  assert.equal(owner.slot, slot);
  const before = quad(scene, slot);
  assert.throws(() => { old.x = 5; }, /item was removed/);
  old.remove();
  assert.equal(owner.alive, true);
  assert.deepEqual(quad(scene, slot), before);
});

test('a slot taken thousands of times still refuses its first object', () => {
  // Handles of 65,536 slots repeated after 8,191 reuses of a slot; the creation serial never repeats.
  const scene = makeScene(65_536);
  const old = scene.addSprite({ texture: bunny, x: 1 });
  const slot = old.slot;
  old.remove();
  let owner = scene.addSprite({ texture: gun });
  for (let i = 0; i < 8_200; i++) {
    owner.remove();
    owner = scene.addSprite({ texture: gun });
  }
  assert.equal(owner.slot, slot);
  owner.x = 77;
  assert.throws(() => { old.x = 5; }, /item was removed/);
  assert.equal(owner.x, 77);
  assert.equal(old.alive, false);
});

test('a stale line cannot change the sprite that took its slot', () => {
  // With no handles, the only other writers are objects; a stale one of another kind fails like any other.
  const scene = makeScene(8, false, 8);
  const line = scene.addLine({ x0: 0, y0: 0, x1: 10, y1: 0, width: 2 });
  const slot = line.slot;
  line.remove();
  const sprite = scene.addSprite({ texture: bunny, x: 4, y: 5 });
  assert.equal(sprite.slot, slot);
  const before = quad(scene, slot);
  assert.throws(() => line.set(1, 1, 9, 9), /item was removed/);
  assert.throws(() => { line.width = 9; }, /item was removed/);
  assert.throws(() => { line.layer = 3; }, /item was removed/);
  assert.deepEqual(quad(scene, slot), before);
  assert.equal(sprite.layer, 0);
});

test('children are removed with their group', () => {
  const scene = makeScene();
  const tank = scene.addGroup(), turret = tank.addGroup();
  const hull = tank.addSprite({ texture: bunny }), gunSprite = turret.addSprite({ texture: gun, anchor: 0.5 });
  tank.remove();
  for (const sprite of [hull, gunSprite]) {
    assert.equal(sprite.alive, false);
    assert.throws(() => { sprite.x = 1; }, /item was removed/);
  }
  assert.throws(() => { turret.rotation = 1; }, /group was removed/);
  // Member after the group: nothing left to free.
  hull.remove();
  gunSprite.remove();
  assert.equal(scene.addSprite({ texture: bunny }).alive, true);
});

test('a member removed before its group leaves the group and its slot', () => {
  const scene = makeScene();
  const tank = scene.addGroup();
  const hull = tank.addSprite({ texture: bunny, x: 3 });
  const keep = tank.addSprite({ texture: gun, x: 9 });
  hull.remove();
  // The next sprite takes the freed slot; moving the group must not move it.
  const stranger = scene.addSprite({ texture: gun, x: 500, y: 500 });
  assert.equal(stranger.slot, hull.slot);
  const before = quad(scene, stranger.slot);
  tank.x = 40;
  tank.rotation = 1;
  assert.deepEqual(quad(scene, stranger.slot), before);
  assert.ok(tank.sprites.length === 1 && tank.sprites[0] === keep, `the group holds ${tank.sprites.length} sprites, not only the kept one`);
  tank.remove();
  assert.equal(stranger.alive, true);
  assert.equal(keep.alive, false);
});

test('picking sees the written pose before any render', () => {
  const scene = makeScene(64, true);
  const sprite = scene.addSprite({ texture: bunny, anchor: 0.5 });
  sprite.x = 400;
  sprite.y = 300;
  assert.ok(scene.pick(400, 300) === sprite, 'pick(400, 300) is not the sprite'); // never print object graphs
  assert.ok(scene.pick(0, 0) === null, 'pick(0, 0) is not null');
  const tank = scene.addGroup();
  const member = tank.addSprite({ texture: gun, anchor: 0.5 });
  tank.x = -200;
  assert.ok(scene.pick(-200, 0) === member, 'pick(-200, 0) is not the member');
});

test('unparented sprites keep both signs of zero rotation across pose writes', () => {
  const scene = makeScene();
  const sprite = scene.addSprite({ texture: gun, anchor: 0.25, scale: 1.5 });
  for (const angle of [0, -0, 0.5, -0, 0]) {
    sprite.rotation = angle;
    assert.deepEqual(quad(scene, sprite.slot), todayPose(0, 0, angle, 12, 45, 0.25, 0.25));
  }
  sprite.rotation = NaN;
  assert.throws(() => scene.flushObjects(), /outside the drawable range/);
});

test('a rejected final pose still uploads earlier writes at unchanged camera bounds', () => {
  const scene = makeScene(2, true);
  const good = scene.addSprite({ texture: gun });
  const bad = scene.addSprite({ texture: gun, x: 80 });
  const prepare = () => scene.prepare(0, 0, 100, 100);
  assert.ok(prepare());
  assert.equal(prepare(), false);
  good.x = 40;
  bad.x = Infinity;
  assert.throws(prepare, /outside the drawable range/);
  assert.ok(scene.pick(41, 1) === good);
  assert.ok(prepare());
  assert.equal(scene.upload[0], 40);
  assert.equal(prepare(), false);
});

test('a pose that cannot be placed leaves the writes after it marked for the next flush', () => {
  const scene = makeScene();
  const bad = scene.addSprite({ texture: bunny }), good = scene.addSprite({ texture: gun });
  scene.flushObjects();
  bad.x = Infinity;
  good.x = 50;
  assert.throws(() => scene.flushObjects(), /outside the drawable range/);
  bad.x = 0;
  scene.flushObjects();
  assert.deepEqual(quad(scene, good.slot), todayPose(50, 0, 0, 8, 30, 0, 0));
});

test('a sprite block preserves its initial pose, scale and tint through partial edits', () => {
  const scene = makeScene();
  const options = { x: 7, y: -3, rotation: 0.6, scale: 1.5, anchor: 0.25, tint: 0xff0000, alpha: 0.5 };
  const block = addMany2D(scene, gun, 2, options);
  assert.deepEqual([...block.poses], [7, -3, 0.6, 7, -3, 0.6]);
  const initial = todayPose(7, -3, 0.6, 12, 45, 0.25, 0.25);
  assert.deepEqual(quad(scene, 0), initial);
  block.poses[3] = 9;
  block.changed(1, 1);
  assert.deepEqual(quad(scene, 0), initial);
  assert.deepEqual(quad(scene, 1), todayPose(9, -3, 0.6, 12, 45, 0.25, 0.25));
  assert.deepEqual([...scene.records.slice(10, 14)], [1, 0, 0, 0.5]);
  assert.throws(() => addMany2D(scene, gun, 1, { scale: 0 }), /positive scale/);
});

test('a failed block edit still uploads the valid prefix beside an ordinary sprite', () => {
  const scene = makeScene();
  const sprite = scene.addSprite({ texture: bunny, x: 1 });
  const block = addMany2D(scene, gun, 2);
  const prepare = () => scene.prepare(0, 0, 100, 100);
  prepare();
  block.poses[0] = 15;
  block.poses[3] = Infinity;
  assert.throws(() => block.changed(), /finite poses/);
  assert.equal(scene.records[QUAD_FLOATS], 15);
  assert.ok(prepare(), 'a quad changed before the invalid pose');
  assert.equal(scene.upload[QUAD_FLOATS], 15);
  assert.equal(scene.upload[0], sprite.x);
  block.poses[3] = 33;
  block.changed(1, 1);
  prepare();
  assert.equal(scene.upload[2 * QUAD_FLOATS], 33);
});

test('empty or hidden block writes leave the visible upload alone until the prefix grows', () => {
  const scene = makeScene();
  const block = addMany2D(scene, gun, 2);
  block.count = 1;
  const prepare = () => scene.prepare(0, 0, 100, 100);
  prepare();
  block.changed(0, 0);
  assert.equal(prepare(), false);
  block.poses[3] = 25;
  block.changed(1, 1);
  assert.equal(prepare(), false);
  block.count = 2;
  assert.ok(prepare());
  assert.equal(scene.upload[QUAD_FLOATS], 25);
  assert.equal(scene.visible, 2);
});

test('a hidden tail survives texture and layer changes beside its block', () => {
  const scene = makeScene(3);
  const block = addMany2D(scene, gun, 2, { x: 5 });
  const prepare = () => scene.prepare(0, 0, 100, 100);
  block.count = 1;
  prepare();
  const sprite = scene.addSprite({ texture: gun, x: 40 });
  prepare();
  block.poses[3] = 25;
  block.changed(1, 1);
  assert.equal(prepare(), false);
  sprite.texture = bunny;
  assert.ok(prepare());
  assert.equal(scene.batchCount, 2);
  assert.equal(scene.batchTexture[1], scene.textureOf(sprite.slot));
  sprite.layer = -1;
  assert.ok(prepare());
  assert.equal(scene.visible, 2);
  assert.equal(scene.upload[0], 40);
  assert.equal(scene.upload[QUAD_FLOATS], 5);
  block.count = 2;
  assert.ok(prepare());
  assert.equal(scene.visible, 3);
  assert.equal(scene.upload[2 * QUAD_FLOATS], 25);
  assert.equal(scene.batchTexture[0], scene.textureOf(sprite.slot));
  assert.equal(scene.batchStart[1], 1);
  sprite.remove();
  assert.ok(prepare());
  assert.equal(scene.batchCount, 1);
  assert.equal(scene.upload[QUAD_FLOATS], 25);
});

test('a sprite block created hidden can show its entire prefix', () => {
  const scene = makeScene();
  const block = addMany2D(scene, gun, 2, { visible: false });
  assert.equal(block.count, 0);
  block.count = 2;
  scene.prepare(-100, -100, 100, 100);
  assert.equal(scene.visible, 2);
});

test('a sprite block refuses writes after removal and outside its range', () => {
  const scene = makeScene();
  const many = addMany2D(scene, gun, 8);
  assert.throws(() => many.changed(4, 5), /outside the block/);
  assert.throws(() => { many.count = 9; }, /capacity/);
  many.remove();
  assert.throws(() => many.changed(), /block was removed/);
});

test("objects write the same quad bits as 0.7.2's calls", () => {
  const objects = makeScene();
  const poses = [[12.5, -3.25, 0.3], [400.1, 220.7, -2.9], [-1e4, 3e4, 17]];
  const sprites = poses.map((_, i) => objects.addSprite({ texture: i % 2 ? gun : bunny, anchorX: 0.5, anchorY: 0.25 }));
  poses.forEach(([x, y, a], i) => { sprites[i].x = x; sprites[i].y = y; sprites[i].rotation = a; });
  poses.forEach(([x, y, a], i) => {
    const t = i % 2 ? gun : bunny;
    assert.deepEqual(quad(objects, sprites[i].slot), todayPose(x, y, a, t.width, t.height, 0.5, 0.25));
  });
  // A block against the same poses.
  const block = makeScene(), many = addMany2D(block, bunny, 3, { anchorX: 0.5, anchorY: 0.25 });
  poses.forEach(([x, y, a], i) => many.poses.set([x, y, a], i * 3));
  many.changed();
  poses.forEach(([x, y, a], i) => assert.deepEqual(quad(block, i), todayPose(x, y, a, 26, 37, 0.5, 0.25)));
  // One group level against today's group.
  const fresh = makeScene(), group = fresh.addGroup();
  const member = group.addSprite({ texture: gun, x: 5, y: -7, rotation: 0.4, anchor: 0.5 });
  group.x = 30; group.y = 40; group.rotation = 1.1; group.scale = 2;
  assert.deepEqual(quad(fresh, member.slot), todayGroup(30, 40, 1.1, 2, 5, -7, 0.4, 8, 30, 0.5, 0.5));
});

test('moving an ancestor and a sprite places the sprite once and preserves unrelated edits', () => {
  const scene = makeScene(4, true);
  const root = scene.addGroup(), child = root.addGroup();
  const member = child.addSprite({ texture: gun, anchor: 0.5 });
  const loose = scene.addSprite({ texture: bunny, anchor: 0.5 });
  scene.flushObjects();
  const host = scene.objects, quad = host.quad;
  let calls = 0;
  host.quad = (slot, pick) => {
    if (slot === member.slot) calls++;
    quad.call(host, slot, pick);
  };
  member.x = 10;
  root.x = 100;
  loose.x = 200;
  assert.ok(scene.pick(110, 0) === member);
  assert.ok(scene.pick(200, 0) === loose);
  assert.equal(calls, 1);
  member.x = 20;
  assert.ok(scene.pick(120, 0) === member);
  assert.equal(calls, 2);
});

test('a member keeps its own pose while its group moves', () => {
  const scene = makeScene();
  const tank = scene.addGroup();
  const turret = tank.addSprite({ texture: gun, anchor: 0.5, rotation: 0.75 });
  tank.x = 100;
  tank.rotation = 0.5;
  assert.equal(turret.rotation, 0.75);
  turret.rotation += 0.25;
  assert.equal(turret.rotation, 1);
  const q = new Float32Array(scene.records.buffer, turret.slot * QUAD_FLOATS * 4, 6);
  scene.prepare(-1e9, -1e9, 1e9, 1e9);
  // World angle 1.5: the width axis points along it.
  assert.ok(Math.abs(Math.atan2(q[3], q[2]) - 1.5) < 1e-6);
});

test('item fields read back what was written', () => {
  const scene = makeScene(8, false, 4);
  const sprite = scene.addSprite({ texture: bunny, tint: '#ff8000', alpha: 0.5, layer: 2 });
  assert.equal(sprite.tint, 0xff8000);
  assert.equal(sprite.alpha, 0.5);
  assert.equal(sprite.layer, 2);
  sprite.visible = false;
  assert.equal(sprite.visible, false);
  sprite.width = 52;
  assert.equal(sprite.width, 52);
  const line = scene.addLine({ x0: 0, y0: 0, x1: 3, y1: 4, width: 2, tint: 0x00ff00 });
  line.set(1, 2, 3, 4);
  assert.deepEqual([line.x0, line.y0, line.x1, line.y1, line.width, line.tint], [1, 2, 3, 4, 2, 0x00ff00]);
  assert.throws(() => { sprite.tint = '#12345 '; }, /tint/);
});

test('a text object reads its label, and refuses writes once removed or its scene destroyed', async () => {
  const { textEngine, fakeRasterizer } = await import('./text-fixtures.ts');
  const rig = await textEngine('webgl2');
  const font = rig.engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = rig.engine.createScene({ spriteCapacity: 0, lineCapacity: 0, textCapacity: 4 });
  const score = scene.addText({ font, text: 'Punkty 0', size: 24, x: 5, tint: '#ffffff' });
  score.text = 'Punkty 10';
  score.alpha = 0.5;
  score.rotation = 0.25;
  assert.equal(score.text, 'Punkty 10');
  assert.equal(score.alpha, 0.5);
  assert.equal(score.x, 5);
  assert.equal(score.tint, 0xffffff);
  score.remove();
  assert.throws(() => { score.text = 'x'; }, /item was removed/);
  const other = scene.addText({ font, text: 'b' });
  rig.engine.destroy();
  assert.throws(() => { other.x = 1; }, /scene was destroyed/);
  rig.destroy();
});

test('a flipped one-texel region hits its own row at the top edge of a non-power-of-two atlas', () => {
  const scene = makeScene(1, true);
  const pixels = new Uint8Array(gun.width * gun.height * 4);
  pixels[3 * gun.width * 4 + 3] = 255;
  scene.setHitMask(gun, pixels);
  const sprite = scene.addSprite({ texture: gun, region: { x: 0, y: 3, width: 1, height: 1 } });
  assert.ok(scene.pick(0, 0) === sprite);
  sprite.flipY = true;
  assert.ok(scene.pick(0, 0) === sprite);
  assert.equal(scene.pick(0, 1), null);
});

test('a clipped fractional start keeps its position inside a texel for picking', () => {
  const scene = makeScene(1, true);
  const pixels = new Uint8Array(gun.width * gun.height * 4);
  pixels[3] = 255;
  scene.setHitMask(gun, pixels);
  const group = scene.addGroup();
  const sprite = group.addSprite({ texture: gun });
  group.clip = { x: 0.75, y: 0, width: 1, height: 1 };
  assert.ok(scene.pick(0.875, 0) === sprite);
  assert.equal(scene.pick(1.125, 0), null);
});

test('a flipped atlas region mirrors its hit mask without moving the anchor', () => {
  const scene = makeScene(2, true);
  const pixels = new Uint8Array(8 * 30 * 4);
  pixels[(3 * 8 + 4) * 4 + 3] = 255;
  scene.setHitMask(gun, pixels);
  const sprite = scene.addSprite({ texture: gun, region: { x: 2, y: 3, width: 3, height: 2 } });
  assert.ok(scene.pick(2, 0) === sprite);
  sprite.pickable = false;
  assert.ok(!sprite.pickable && scene.pick(2, 0) === null);
  sprite.pickable = true;
  assert.ok(sprite.pickable);
  const before = quad(scene, sprite.slot);
  sprite.flipX = true;
  assert.ok(scene.pick(0, 0) === sprite && scene.pick(2, 0) === null);
  sprite.flipY = true;
  assert.ok(scene.pick(0.5, 1.5) === sprite);
  assert.deepEqual(quad(scene, sprite.slot), before);
  sprite.region = { x: 2, y: 3, width: 3, height: 2 };
  assert.ok(sprite.flipX && sprite.flipY);
});

test('a block touching each viewport edge can lend its records without compacting', () => {
  const scene = makeScene(4);
  const block = addMany2D(scene, gun, 4, { anchor: 0.5 });
  block.poses.set([-4, 20, 0, 44, 20, 0, 20, -15, 0, 20, 55, 0]);
  block.changed();
  scene.prepare(0, 0, 40, 40);
  assert.equal(scene.visible, 4);
  assert.ok(scene.upload === scene.records);
  block.poses[0] = -4.125;
  block.changed(0, 1);
  scene.prepare(0, 0, 40, 40);
  assert.equal(scene.visible, 3);
  assert.ok(scene.upload !== scene.records);
  assert.equal(scene.upload[0], 40);
});

test('a dense crowd lends its records until clipping or another item requires compaction', () => {
  const scene = makeScene(4);
  const many = addMany2D(scene, gun, 2);
  many.poses.set([1, 2, 0, 12, 3, 0]);
  many.changed();
  scene.prepare(0, 0, 40, 40);
  assert.ok(scene.upload === scene.records);
  many.poses[0] = -20;
  many.changed(0, 1);
  scene.prepare(0, 0, 40, 40);
  assert.ok(scene.upload !== scene.records);
  assert.equal(scene.upload[0], 12);
  assert.equal(scene.visible, 1);
});

test('a rotating block and ordinary sprites upload identical words through clipping, hiding and edits', () => {
  const count = 137;
  const dense = makeScene(count), ordinary = makeScene(count);
  const options = { width: 18.625, height: 23.125, anchorX: 0.375, anchorY: 0.875, scale: 1.25,
    flipX: true, alpha: 0.625, tint: 0x79aabb };
  const block = addMany2D(dense, bunny, count, options);
  const sprites = Array.from({ length: count }, () => ordinary.addSprite({ texture: bunny, ...options }));
  function move(first: number, length: number, frame: number): void {
    for (let i = first; i < first + length; i++) {
      const sprite = sprites[i];
      sprite.x = block.poses[3 * i] = ((i * 43 + frame * 23) % 177) - 30.25;
      sprite.y = block.poses[3 * i + 1] = ((i * 61 + frame * 37) % 163) - 17.625;
      sprite.rotation = block.poses[3 * i + 2] = (i - 52) * 0.79 + frame * 0.7;
    }
    block.changed(first, length);
  }
  function compare(left: number, top: number, right: number, bottom: number): void {
    dense.prepare(left, top, right, bottom);
    ordinary.prepare(left, top, right, bottom);
    assert.equal(dense.visible, ordinary.visible);
    assert.equal(dense.uploadCount, ordinary.uploadCount);
    assert.equal(dense.batchCount, ordinary.batchCount);
    assert.equal(dense.quadBatches, ordinary.quadBatches);
    const words = dense.visible * QUAD_FLOATS;
    assert.deepEqual(new Uint32Array(dense.upload.buffer, dense.upload.byteOffset, words),
      new Uint32Array(ordinary.upload.buffer, ordinary.upload.byteOffset, words));
    assert.deepEqual(new Uint32Array(dense.records.buffer), new Uint32Array(ordinary.records.buffer));
  }
  move(0, count, 0);
  compare(-100, -100, 300, 300);
  compare(0, 0, 100, 100);
  assert.ok(dense.visible > 0 && dense.visible < count);
  move(0, count, 1);
  compare(0, 0, 100, 100);
  compare(400, 400, 500, 500);
  assert.equal(dense.visible, 0);
  assert.equal(dense.batchTexture[0], null);
  block.count = 93;
  for (let i = 93; i < count; i++) sprites[i].visible = false;
  move(85, 24, 2);
  compare(8, 8, 72, 72);
  block.count = count;
  for (let i = 93; i < count; i++) sprites[i].visible = true;
  compare(8, 8, 72, 72);
  compare(-100, -100, 300, 300);
  assert.ok(dense.upload === dense.records);
});

test('repeated directions, collisions and independent rotations preserve all quad bits through partial edits', () => {
  const count = 521;
  const scene = makeScene(count);
  const block = addMany2D(scene, gun, count, { anchorX: 0.375, anchorY: 0.25, scale: 1.25 });
  const poses = block.poses;
  function edit(first: number, length: number, angle: (i: number) => number): void {
    for (let i = first; i < first + length; i++) {
      poses[i * 3] = i / 3;
      poses[i * 3 + 1] = -i / 7;
      poses[i * 3 + 2] = angle(i);
    }
    block.changed(first, length);
    const words = new Uint32Array(scene.records.buffer);
    for (let i = 0; i < count; i++) {
      const expected = todayPose(poses[i * 3], poses[i * 3 + 1], poses[i * 3 + 2], 10, 37.5, 0.375, 0.25);
      assert.deepEqual([...words.subarray(i * QUAD_FLOATS, i * QUAD_FLOATS + 6)], expected);
    }
  }
  edit(0, count, i => (i % 17) / 11);
  edit(5, 447, i => (i % 23) / 10000);
  edit(0, count, i => (i - 90) * 1.013);
  edit(102, 3, i => i * 0.375);
  block.poses[0] = 2e38;
  block.poses[3] = Infinity;
  assert.throws(() => block.changed(), /finite poses/);
  assert.equal(scene.records[0], Math.fround(2e38));
});

test('a block keeps the visible prefix and the invalid record intact on placement overflow', () => {
  const scene = makeScene(2);
  const block = addMany2D(scene, gun, 2, { width: 1e38, height: 1 });
  scene.prepare(0, 0, 100, 100);
  const before = scene.records.slice(QUAD_FLOATS);
  block.poses[0] = 17;
  block.poses[3] = 3e38;
  assert.throws(() => block.changed(), /placed sprite lies outside the drawable range/);
  assert.ok(scene.prepare(0, 0, 100, 100));
  assert.equal(scene.upload[0], 17);
  assert.deepEqual(scene.records.slice(QUAD_FLOATS), before);
});

test('a nested group owns its lines and text through removal and slot reuse', async () => {
  const { textEngine, fakeRasterizer } = await import('./text-fixtures.ts');
  const rig = await textEngine('webgl2');
  const font = rig.engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = rig.engine.createScene();
  const root = scene.addGroup(), child = root.addGroup();
  const line = child.addLine({ x0: 0, y0: 0, x1: 1, y1: 1 });
  const label = child.addText({ text: 'a', font });
  root.visible = false;
  assert.ok(line.visible && label.visible);
  root.remove();
  root.remove();
  const replacement = scene.addText({ text: 'b', font });
  assert.throws(() => { label.text = 'c'; }, /removed/);
  assert.throws(() => { line.width = 3; }, /removed/);
  assert.equal(replacement.text, 'b');
  rig.destroy();
});

test('removing a dense block releases its gather entry before another draw and returns the scratch buffer', () => {
  const scene = makeScene(6);
  const scratch = scene.upload;
  const first = addMany2D(scene, gun, 2), last = addMany2D(scene, bunny, 2);
  scene.prepare(-100, -100, 100, 100);
  assert.ok(scene.upload === scene.records);
  const gather = scene.direct as unknown as { blocks: unknown[] };
  last.remove();
  assert.equal(gather.blocks.length, 1);
  assert.equal(gather.blocks[0], first);
  assert.ok(scene.upload === scratch);
  const replacement = addMany2D(scene, bunny, 2);
  scene.prepare(-100, -100, 100, 100);
  assert.ok(scene.upload === scene.records);
  first.remove();
  assert.equal(gather.blocks.length, 0);
  assert.equal(scene.direct, undefined);
  assert.ok(scene.upload === scratch);
  replacement.poses[0] = 15;
  replacement.changed();
  scene.prepare(-100, -100, 100, 100);
  assert.equal(scene.upload[0], 15);
  assert.equal(scene.records[2 * QUAD_FLOATS], 15);
});

test('adjacent blocks keep texture order through hidden runs, clipping, reuse and a layer change', () => {
  const s = makeScene(8);
  const a = addMany2D(s, gun, 2), b = addMany2D(s, bunny, 2), c = addMany2D(s, gun, 2);
  a.poses.set([1, 1, 0, 2, 1, 0]);
  b.poses.set([3, 1, 0, 4, 1, 0]);
  c.poses.set([5, 1, 0, 6, 1, 0]);
  a.changed(); b.changed(); c.changed();
  function verify(xs: number[], starts: number[]): void {
    s.prepare(0, 0, 40, 40);
    assert.deepEqual(Array.from({ length: s.visible }, (_, i) => s.upload[i * QUAD_FLOATS]), xs);
    assert.deepEqual(Array.from(s.batchStart.slice(0, s.batchCount)), starts);
  }
  verify([1, 2, 3, 4, 5, 6], [0, 2, 4]);
  assert.ok(s.upload === s.records);
  a.count = 1; b.count = 0;
  verify([1, 5, 6], [0]);
  assert.ok(s.upload !== s.records);
  b.count = 2; b.poses[0] = 100; b.changed(0, 1);
  verify([1, 4, 5, 6], [0, 1, 2]);
  b.remove();
  verify([1, 5, 6], [0]);
  s.addSprite({ texture: bunny, x: 7, layer: -1 });
  s.addSprite({ texture: bunny, x: 8, layer: -1 });
  verify([7, 8, 1, 5, 6], [0, 2]);
  assert.ok(s.upload !== s.records);
});
