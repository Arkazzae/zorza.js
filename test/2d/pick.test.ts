// Hit testing in a 2D scene that declares picking: scene.pick, pickAll and pickRect against a brute-force scan of
// every sprite on random scenes that keep changing (moves, rotations, pivots, layers, visibility, removal and slot
// reuse, lines mixed in), hit masks, validation, and nothing for a scene that does not declare it. The allocation
// probe (pick-alloc-probe.ts) runs in processes of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, type Scene2D, type Texture2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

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

async function engine(picking = true) {
  const { gl } = createFakeGl();
  const { canvas } = new FakeCanvas(gl, 320, 200);
  return createEngine2D(canvas, { backend: 'webgl2', picking });
}

/** What the test knows of a sprite, to place its quad as the scene does: Float32 storage of writeSprite's values. */
interface Model {
  sprite: Sprite2D | null; x: number; y: number; width: number; height: number; angle: number; pivotX: number; pivotY: number;
  layer: number; serial: number; visible: boolean; pickable: boolean; texture: Texture2D;
  region: [number, number, number, number];
}

function quad(m: Model): number[] {
  const c = Math.cos(m.angle), s = Math.sin(m.angle);
  const xx = c * m.width, xy = s * m.width, yx = -s * m.height, yy = c * m.height;
  return [m.x - m.pivotX * xx - m.pivotY * yx, m.y - m.pivotX * xy - m.pivotY * yy, xx, xy, yx, yy].map(Math.fround);
}

type Masks = Map<Texture2D, { width: number; height: number; alpha: Uint8Array; threshold: number }>;

function contains(m: Model, x: number, y: number, masks: Masks): boolean {
  const [ox, oy, ax, ay, bx, by] = quad(m);
  const det = ax * by - ay * bx;
  const u = ((x - ox) * by - (y - oy) * bx) / det, v = (ax * (y - oy) - ay * (x - ox)) / det;
  if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return false;
  const mask = masks.get(m.texture);
  if (!mask) return true;
  const [rx, ry, rw, rh] = m.region.map(Math.fround);
  const tx = Math.min(mask.width - 1, Math.max(0, Math.floor((rx + u * rw) * mask.width)));
  const ty = Math.min(mask.height - 1, Math.max(0, Math.floor((ry + v * rh) * mask.height)));
  return mask.alpha[(ty * mask.width + tx) * 4 + 3] > mask.threshold;
}

/** Segment-intersection and containment tests, written independently of the index's separating axes. */
function overlapsRect(m: Model, x0: number, y0: number, x1: number, y1: number): boolean {
  const [ox, oy, ax, ay, bx, by] = quad(m);
  const corners = [[ox, oy], [ox + ax, oy + ay], [ox + ax + bx, oy + ay + by], [ox + bx, oy + by]];
  if (corners.some(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) return true;
  const det = ax * by - ay * bx;
  const inside = (x: number, y: number): boolean => {
    const u = ((x - ox) * by - (y - oy) * bx) / det, v = (ax * (y - oy) - ay * (x - ox)) / det;
    return u >= 0 && u <= 1 && v >= 0 && v <= 1;
  };
  if (inside(x0, y0) || inside(x1, y0) || inside(x0, y1) || inside(x1, y1)) return true;
  const rect = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const cross = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  for (let i = 0; i < 4; i++) {
    const [p1x, p1y] = corners[i], [p2x, p2y] = corners[(i + 1) % 4];
    for (let j = 0; j < 4; j++) {
      const [q1x, q1y] = rect[j], [q2x, q2y] = rect[(j + 1) % 4];
      const d1 = cross(q1x, q1y, q2x, q2y, p1x, p1y), d2 = cross(q1x, q1y, q2x, q2y, p2x, p2y);
      const d3 = cross(p1x, p1y, p2x, p2y, q1x, q1y), d4 = cross(p1x, p1y, p2x, p2y, q2x, q2y);
      if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
    }
  }
  return false;
}

/** Compares the first `count` objects of a pick output with the expected sprites by identity. */
function sameSprites(out: readonly (Sprite2D | null)[], count: number, expected: readonly Sprite2D[], message: string): void {
  assert.equal(count, expected.length, message);
  for (let i = 0; i < count; i++) assert.ok(out[i] === expected[i], `${message}: hit ${i}`);
}

/** Painter order, topmost first: higher layer, then later creation. */
function topmostFirst(models: Iterable<Model>): Model[] {
  return [...models].sort((a, b) => b.layer - a.layer || b.serial - a.serial);
}

test('pick, pickAll and pickRect agree with a brute-force scan as random scenes change', async () => {
  const next = random(2027);
  const e = await engine();
  const capacity = 700;
  const scene = e.createScene({ picking: true, spriteCapacity: capacity, lineCapacity: 40 });
  await scene.ready;
  const textures = [0, 1, 2].map(() => e.createTexture({ width: 8, height: 8 }));
  const live = new Map<Sprite2D, Model>();
  let serial = 0;
  const masks: Masks = new Map();
  const place = (m: Model): void => {
    m.x = (next() - 0.5) * 900; m.y = (next() - 0.5) * 600;
    m.angle = next() < 0.2 ? 0 : (next() - 0.5) * 12;
  };
  const add = (): void => {
    const m: Model = {
      sprite: null, x: 0, y: 0, width: 1 + next() * 80, height: 1 + next() * 80, angle: 0,
      pivotX: next() < 0.3 ? 0 : next(), pivotY: next() < 0.3 ? 1 : next(), layer: Math.floor(next() * 5) - 2, serial: ++serial,
      visible: true, pickable: true, texture: textures[Math.floor(next() * 3)], region: [0, 0, 1, 1],
    };
    place(m);
    const rx = Math.floor(next() * 4), ry = Math.floor(next() * 4);
    m.region = [rx / 8, ry / 8, 4 / 8, 4 / 8];
    const sprite = scene.addSprite({ texture: m.texture, region: { x: rx, y: ry, width: 4, height: 4 }, x: m.x, y: m.y, width: m.width,
      height: m.height, rotation: m.angle, anchorX: m.pivotX, anchorY: m.pivotY, layer: m.layer });
    m.sprite = sprite;
    live.set(sprite, m);
  };
  for (let i = 0; i < 500; i++) add();
  for (let i = 0; i < 30; i++) {
    scene.addLine({ x0: (next() - 0.5) * 900, y0: (next() - 0.5) * 600, x1: (next() - 0.5) * 900, y1: (next() - 0.5) * 600, width: 30, layer: 3 });
  }
  const alpha = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) alpha[i * 4 + 3] = ((i % 8) + Math.floor(i / 8)) % 3 === 0 ? 0 : 40 + i;
  const index = (scene as DrawScene).pickIndex!;

  const all = Array<Sprite2D | null>(capacity).fill(null), expected: Sprite2D[] = [];
  const check = (round: number): void => {
    assert.ok(index.check().valid, `round ${round}: tree links, boxes and heights`);
    const pickable = [...live.values()].filter(m => m.visible && m.pickable);
    const ordered = topmostFirst(pickable);
    for (let k = 0; k < 400; k++) {
      // Points near sprite corners as well as anywhere, so edges and overlaps are exercised.
      let x = (next() - 0.5) * 1000, y = (next() - 0.5) * 700;
      if (k % 4 === 0 && ordered.length) {
        const [ox, oy] = quad(ordered[Math.floor(next() * ordered.length)]);
        x = ox + (next() - 0.5) * 4; y = oy + (next() - 0.5) * 4;
      }
      expected.length = 0;
      for (const m of ordered) if (contains(m, x, y, masks)) expected.push(m.sprite!);
      assert.ok(scene.pick(x, y) === (expected[0] ?? null), `round ${round}: pick at ${x}, ${y}`);
      const count = scene.pickAll(x, y, all);
      sameSprites(all, count, expected, `round ${round}: pickAll at ${x}, ${y}`);
    }
    for (let k = 0; k < 60; k++) {
      const x0 = (next() - 0.5) * 1000, y0 = (next() - 0.5) * 700;
      const x1 = x0 + next() * (k % 3 ? 60 : 400), y1 = y0 + next() * (k % 3 ? 60 : 300);
      const want = ordered.filter(m => overlapsRect(m, x0, y0, x1, y1)).map(m => m.sprite!);
      const count = scene.pickRect(x0, y0, x1, y1, all);
      sameSprites(all, count, want, `round ${round}: pickRect ${x0}, ${y0}, ${x1}, ${y1}`);
    }
  };

  check(0);
  const pose = (m: Model): void => { const s = m.sprite!; s.x = m.x; s.y = m.y; s.rotation = m.angle; };
  for (let round = 1; round <= 8; round++) {
    const models = [...live.values()];
    for (let i = 0; i < 120; i++) {
      const m = models[Math.floor(next() * models.length)];
      if (!live.has(m.sprite!)) continue;
      const s = m.sprite!;
      const action = Math.floor(next() * 9);
      if (action === 0) { place(m); pose(m); }
      else if (action === 1) {
        m.width = 1 + next() * 120; m.height = 1 + next() * 20; place(m);
        pose(m); s.width = m.width; s.height = m.height;
      } else if (action === 2) { m.x += (next() - 0.5) * 3; m.y += (next() - 0.5) * 3; pose(m); }
      else if (action === 3) { m.layer = Math.floor(next() * 5) - 2; s.layer = m.layer; }
      else if (action === 4) { m.visible = !m.visible; s.visible = m.visible; }
      else if (action === 5) { m.pickable = !m.pickable; s.pickable = m.pickable; }
      else if (action === 6) { s.remove(); live.delete(s); add(); }
      else if (action === 7) { const t = m.texture; if (masks.has(t)) { masks.delete(t); scene.setHitMask(t, null); } else { masks.set(t, { width: 8, height: 8, alpha, threshold: 30 }); scene.setHitMask(t, alpha, 30); } }
      else { place(m); pose(m); }
    }
    // A bulk y-up move of 64 sprites, written field by field (what setSpritePosesYUp did) and placed by the next pick.
    const batch = [...live.values()].slice(0, 64);
    for (const m of batch) {
      const px = (next() - 0.5) * 30, py = (next() - 0.5) * 20, pa = (next() - 0.5) * 6;
      const s = m.sprite!;
      s.x = m.x = px * 30 + 5; s.y = m.y = -7 - py * 30; s.rotation = m.angle = -pa;
    }
    check(round);
  }
  e.destroy();
});

test('a hit mask lets a point over a transparent texel through to the sprite below', async () => {
  const e = await engine();
  const scene = e.createScene({ picking: true });
  // 4 × 2 texels: the left column and the top-right texel are transparent.
  const pixels = new Uint8Array(4 * 2 * 4).fill(255);
  for (const texel of [0, 4, 3]) pixels[texel * 4 + 3] = 0;
  pixels[1 * 4 + 3] = 100;
  const glyph = e.createTexture({ width: 4, height: 2, data: pixels });
  const floor = e.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const below = scene.addSprite({ texture: floor, x: 0, y: 0, width: 400, height: 200 });
  const top = scene.addSprite({ texture: glyph, x: 0, y: 0, width: 400, height: 200 });
  assert.ok(scene.pick(50, 50) === top, 'no mask: the quad decides');
  scene.setHitMask(glyph, pixels);
  assert.ok(scene.pick(50, 50) === below, 'texel (0, 0) is transparent');
  assert.ok(scene.pick(150, 50) === top, 'texel (1, 0) has alpha 100');
  assert.ok(scene.pick(350, 50) === below, 'texel (3, 0) is transparent');
  assert.ok(scene.pick(350, 150) === top);
  scene.setHitMask(glyph, pixels, 100);
  assert.ok(scene.pick(150, 50) === below, 'alpha 100 is not above the threshold 100');
  // A region of the right half, mirrored by a half turn about the sprite's centre.
  top.region = { x: 2, y: 0, width: 2, height: 2 };
  top.x = 0; top.y = 0; top.width = 200; top.height = 200; top.rotation = 0;
  assert.ok(scene.pick(150, 50) === below, 'texel (3, 0) through the region');
  assert.ok(scene.pick(50, 50) === top, 'texel (2, 0)');
  top.x = 200; top.y = 200; top.rotation = Math.PI;
  assert.ok(scene.pick(50, 150) === below, 'texel (3, 0) after a half turn');
  assert.ok(scene.pick(150, 150) === top, 'texel (2, 0) after a half turn');
  scene.setHitMask(glyph, null);
  assert.ok(scene.pick(50, 150) === top, 'mask cleared');
  const all = Array<Sprite2D | null>(1).fill(null);
  assert.equal(scene.pickAll(50, 150, all), 1, 'pickAll writes up to the length of its output');
  assert.ok(all[0] === top);
  assert.throws(() => scene.setHitMask(glyph, new Uint8Array(31)), /RGBA8 bytes covering the texture/);
  assert.throws(() => scene.setHitMask(glyph, pixels, 255), /alpha threshold/);
  assert.throws(() => scene.setHitMask(glyph, pixels, 0.5), /alpha threshold/);
  assert.throws(() => scene.setHitMask({ width: 4, height: 2 }, pixels), /destroyed or belongs to another engine/);
  e.destroy();
});

test('picking validates its inputs and its declarations, and other scenes have no index', async () => {
  const e = await engine();
  const plain = e.createScene();
  assert.equal((plain as DrawScene).pickIndex, null, 'a scene that does not declare picking builds no index');
  assert.throws(() => plain.pick(0, 0), /picking was not declared/);
  assert.throws(() => plain.pickAll(0, 0, [null]), /picking was not declared/);
  assert.throws(() => plain.pickRect(0, 0, 1, 1, [null]), /picking was not declared/);
  assert.throws(() => e.createScene({ picking: 1 as unknown as boolean }), /picking must be a boolean/);
  const scene: Scene2D = e.createScene({ picking: true });
  const texture = e.createTexture({ width: 1, height: 1 });
  const sprite = scene.addSprite({ texture, width: 10, height: 10 });
  const line = scene.addLine({ x0: 0, y0: 5, x1: 10, y1: 5, width: 10, layer: 2 });
  assert.ok(scene.pick(5, 5) === sprite, 'lines are not picked');
  // A line has no pickable field: the type refuses it, and nothing at run time provides one.
  // @ts-expect-error a line is never picked
  void line.pickable;
  assert.ok(!('pickable' in line));
  assert.throws(() => { sprite.pickable = 0 as unknown as boolean; }, /expected a boolean/);
  for (const [x, y] of [[Number.NaN, 0], [0, Infinity]]) assert.throws(() => scene.pick(x, y), /finite point/);
  assert.throws(() => scene.pickRect(1, 0, 0, 1, [null]), /finite rectangle/);
  assert.throws(() => scene.pickRect(0, 0, Number.NaN, 1, [null]), /finite rectangle/);
  assert.ok(scene.pick(10, 5) === null, 'the right edge is outside');
  assert.ok(scene.pick(0, 0) === sprite, 'the top-left corner is inside');
  sprite.pickable = false;
  assert.ok(scene.pick(5, 5) === null);
  sprite.pickable = true;
  assert.ok(scene.pick(5, 5) === sprite);
  sprite.remove();
  assert.ok(scene.pick(5, 5) === null);
  assert.throws(() => { sprite.pickable = true; }, /removed/);
  scene.destroy();
  assert.throws(() => scene.pick(5, 5), /destroyed/);
  e.destroy();

  const without = await engine(false);
  assert.throws(() => without.createScene({ picking: true }), /picking was not declared at engine creation/);
  without.destroy();
  const { gl } = createFakeGl();
  await assert.rejects(createEngine2D(new FakeCanvas(gl, 4, 4).canvas, { backend: 'webgl2', picking: 'yes' as unknown as boolean }),
    /picking must be a boolean/);
});

test('the pick index stays shallow over 20,000 sprites added in rows', async () => {
  const e = await engine();
  const count = 20_000;
  const scene = e.createScene({ picking: true, spriteCapacity: count, lineCapacity: 0 });
  const texture = e.createTexture({ width: 1, height: 1 });
  for (let i = 0; i < count; i++) scene.addSprite({ texture, x: (i % 200) * 5, y: Math.floor(i / 200) * 5, width: 4, height: 4 });
  const { height, leaves, valid } = (scene as DrawScene).pickIndex!.check();
  assert.ok(valid);
  assert.equal(leaves, count);
  assert.ok(height <= 2 * Math.ceil(Math.log2(count)), `height ${height}`);
  e.destroy();
});

test('picking and keeping the index current have no sampled steady-state allocations', async () => {
  await checkAllocationProbe(new URL('./pick-alloc-probe.ts', import.meta.url));
});
