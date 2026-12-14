// Hit testing in a 2D scene that declares picking: scene.pick, pickAll and pickRect against a brute-force scan of
// every sprite on random scenes that keep changing (moves, rotations, pivots, layers, visibility, removal and slot
// reuse, lines mixed in), hit masks, validation, and nothing for a scene that does not declare it. The allocation
// probe (pick-alloc-probe.ts) runs in processes of its own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEngine2D, type Scene2D, type Texture2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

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
  handle: number; x: number; y: number; width: number; height: number; angle: number; pivotX: number; pivotY: number;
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
  const live = new Map<number, Model>();
  let serial = 0;
  const masks: Masks = new Map();
  const place = (m: Model): void => {
    m.x = (next() - 0.5) * 900; m.y = (next() - 0.5) * 600;
    m.angle = next() < 0.2 ? 0 : (next() - 0.5) * 12;
  };
  const add = (): void => {
    const m: Model = {
      handle: 0, x: 0, y: 0, width: 1 + next() * 80, height: 1 + next() * 80, angle: 0,
      pivotX: next() < 0.3 ? 0 : next(), pivotY: next() < 0.3 ? 1 : next(), layer: Math.floor(next() * 5) - 2, serial: ++serial,
      visible: true, pickable: true, texture: textures[Math.floor(next() * 3)], region: [0, 0, 1, 1],
    };
    place(m);
    const rx = Math.floor(next() * 4), ry = Math.floor(next() * 4);
    m.region = [rx / 8, ry / 8, 4 / 8, 4 / 8];
    m.handle = scene.addSprite({ texture: m.texture, region: { x: rx, y: ry, width: 4, height: 4 }, x: m.x, y: m.y, width: m.width,
      height: m.height, angle: m.angle, pivotX: m.pivotX, pivotY: m.pivotY, layer: m.layer });
    live.set(m.handle, m);
  };
  for (let i = 0; i < 500; i++) add();
  for (let i = 0; i < 30; i++) {
    scene.addLine({ x0: (next() - 0.5) * 900, y0: (next() - 0.5) * 600, x1: (next() - 0.5) * 900, y1: (next() - 0.5) * 600, width: 30, layer: 3 });
  }
  const alpha = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) alpha[i * 4 + 3] = ((i % 8) + Math.floor(i / 8)) % 3 === 0 ? 0 : 40 + i;
  const index = (scene as DrawScene).pickIndex!;

  const all = new Uint32Array(capacity), expected: number[] = [];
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
      for (const m of ordered) if (contains(m, x, y, masks)) expected.push(m.handle);
      assert.equal(scene.pick(x, y), expected[0] ?? 0, `round ${round}: pick at ${x}, ${y}`);
      const count = scene.pickAll(x, y, all);
      assert.deepEqual(Array.from(all.subarray(0, count)), expected, `round ${round}: pickAll at ${x}, ${y}`);
    }
    for (let k = 0; k < 60; k++) {
      const x0 = (next() - 0.5) * 1000, y0 = (next() - 0.5) * 700;
      const x1 = x0 + next() * (k % 3 ? 60 : 400), y1 = y0 + next() * (k % 3 ? 60 : 300);
      const want = ordered.filter(m => overlapsRect(m, x0, y0, x1, y1)).map(m => m.handle);
      const count = scene.pickRect(x0, y0, x1, y1, all);
      assert.deepEqual(Array.from(all.subarray(0, count)), want, `round ${round}: pickRect ${x0}, ${y0}, ${x1}, ${y1}`);
    }
  };

  check(0);
  const poses = new Float64Array(3 * 64), handles = new Uint32Array(64);
  for (let round = 1; round <= 8; round++) {
    const models = [...live.values()];
    for (let i = 0; i < 120; i++) {
      const m = models[Math.floor(next() * models.length)];
      if (!live.has(m.handle)) continue;
      const action = Math.floor(next() * 9);
      if (action === 0) { place(m); scene.setSpritePose(m.handle, m.x, m.y, m.angle); }
      else if (action === 1) {
        m.width = 1 + next() * 120; m.height = 1 + next() * 20; place(m);
        scene.setSpriteTransform(m.handle, m.x, m.y, m.width, m.height, m.angle);
      } else if (action === 2) { m.x += (next() - 0.5) * 3; m.y += (next() - 0.5) * 3; scene.setSpritePose(m.handle, m.x, m.y, m.angle); }
      else if (action === 3) { m.layer = Math.floor(next() * 5) - 2; scene.setLayer(m.handle, m.layer); }
      else if (action === 4) { m.visible = !m.visible; scene.setVisible(m.handle, m.visible); }
      else if (action === 5) { m.pickable = !m.pickable; scene.setPickable(m.handle, m.pickable); }
      else if (action === 6) { scene.remove(m.handle); live.delete(m.handle); add(); }
      else if (action === 7) { const t = m.texture; if (masks.has(t)) { masks.delete(t); scene.setHitMask(t, null); } else { masks.set(t, { width: 8, height: 8, alpha, threshold: 30 }); scene.setHitMask(t, alpha, 30); } }
      else { place(m); scene.setSpritePose(m.handle, m.x, m.y, m.angle); }
    }
    // A bulk move through the y-up path, which writes quads without setSpritePose.
    const batch = [...live.values()].slice(0, 64);
    batch.forEach((m, i) => {
      handles[i] = m.handle;
      poses[i * 3] = (next() - 0.5) * 30; poses[i * 3 + 1] = (next() - 0.5) * 20; poses[i * 3 + 2] = (next() - 0.5) * 6;
      m.x = poses[i * 3] * 30 + 5; m.y = -7 - poses[i * 3 + 1] * 30; m.angle = -poses[i * 3 + 2];
    });
    scene.setSpritePosesYUp(handles, poses, batch.length, 30, 5, -7);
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
  assert.equal(scene.pick(50, 50), top, 'no mask: the quad decides');
  scene.setHitMask(glyph, pixels);
  assert.equal(scene.pick(50, 50), below, 'texel (0, 0) is transparent');
  assert.equal(scene.pick(150, 50), top, 'texel (1, 0) has alpha 100');
  assert.equal(scene.pick(350, 50), below, 'texel (3, 0) is transparent');
  assert.equal(scene.pick(350, 150), top);
  scene.setHitMask(glyph, pixels, 100);
  assert.equal(scene.pick(150, 50), below, 'alpha 100 is not above the threshold 100');
  // A region of the right half, mirrored by a half turn about the sprite's centre.
  scene.setSpriteRegion(top, 2, 0, 2, 2);
  scene.setSpriteTransform(top, 0, 0, 200, 200, 0);
  assert.equal(scene.pick(150, 50), below, 'texel (3, 0) through the region');
  assert.equal(scene.pick(50, 50), top, 'texel (2, 0)');
  scene.setSpritePose(top, 200, 200, Math.PI);
  assert.equal(scene.pick(50, 150), below, 'texel (3, 0) after a half turn');
  assert.equal(scene.pick(150, 150), top, 'texel (2, 0) after a half turn');
  scene.setHitMask(glyph, null);
  assert.equal(scene.pick(50, 150), top, 'mask cleared');
  const all = new Uint32Array(1);
  assert.equal(scene.pickAll(50, 150, all), 1, 'pickAll writes up to the length of its output');
  assert.equal(all[0], top);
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
  assert.throws(() => plain.pickAll(0, 0, new Uint32Array(1)), /picking was not declared/);
  assert.throws(() => plain.pickRect(0, 0, 1, 1, new Uint32Array(1)), /picking was not declared/);
  assert.throws(() => e.createScene({ picking: 1 as unknown as boolean }), /picking must be a boolean/);
  const scene: Scene2D = e.createScene({ picking: true });
  const texture = e.createTexture({ width: 1, height: 1 });
  const sprite = scene.addSprite({ texture, width: 10, height: 10 });
  const line = scene.addLine({ x0: 0, y0: 5, x1: 10, y1: 5, width: 10, layer: 2 });
  assert.equal(scene.pick(5, 5), sprite, 'lines are not picked');
  assert.throws(() => scene.setPickable(line, false), /expected a sprite handle/);
  assert.throws(() => scene.setPickable(sprite, 0 as unknown as boolean), /expected a boolean/);
  for (const [x, y] of [[Number.NaN, 0], [0, Infinity]]) assert.throws(() => scene.pick(x, y), /finite point/);
  assert.throws(() => scene.pickRect(1, 0, 0, 1, new Uint32Array(1)), /finite rectangle/);
  assert.throws(() => scene.pickRect(0, 0, Number.NaN, 1, new Uint32Array(1)), /finite rectangle/);
  assert.equal(scene.pick(10, 5), 0, 'the right edge is outside');
  assert.equal(scene.pick(0, 0), sprite, 'the top-left corner is inside');
  scene.setPickable(sprite, false);
  assert.equal(scene.pick(5, 5), 0);
  scene.setPickable(sprite, true);
  assert.equal(scene.pick(5, 5), sprite);
  scene.remove(sprite);
  assert.equal(scene.pick(5, 5), 0);
  assert.throws(() => scene.setPickable(sprite, true), /stale or invalid/);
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

test('picking and keeping the index current have no sampled steady-state allocations', () => {
  const script = fileURLToPath(new URL('./pick-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  for (const extra of [[], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0']]) {
    const run = spawnSync(process.execPath, [...flags, ...extra, script], { encoding: 'utf8', timeout: 300_000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${extra.join(' ') || 'default flags'}: ${run.stderr || run.signal || 'pick allocation probe failed'}`);
  }
});
