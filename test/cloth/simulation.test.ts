import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Cloth, ClothDef } from '../../src/cloth/cloth.ts';
import { type Fabric, fabrics } from '../../src/cloth/fabric.ts';
import { createClothWorld } from '../../src/cloth/simulation.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { crossings } from './crossings.ts';

const g = 9.81, airDensity = 1.2;
/** Cotton without any loss and with no air around it. */
const bare: Fabric = { ...fabrics.cotton, drag: 0, skim: 0, carried: 0, inner: 0, damping: 0, bend: 1e-9 };
function view(fovY = 1) {
  const camera = createCamera({ position: [0, 0.5, 0], target: [0, 0.5, -1], fovY });
  updateCamera(camera, 1.6);
  return camera;
}

const sheet = (more: Partial<ClothDef> = {}): ClothDef => ({ columns: 9, rows: 25, width: 0.4, height: 1, fabric: fabrics.cotton, ...more });
const run = (world: ReturnType<typeof createClothWorld>, seconds: number, before?: (t: number) => void): void => {
  for (let i = 0; i < Math.round(seconds * 60); i++) { before?.(i / 60); world.step(1 / 60); }
};
/** Longest thread against its length in the shape that went in: 1 as it was made. */
function stretch({ fine: { positions: p, rest: q, columns, count } }: Cloth): number {
  const far = (a: Float64Array, i: number, j: number): number => Math.hypot(a[i * 3] - a[j * 3], a[i * 3 + 1] - a[j * 3 + 1], a[i * 3 + 2] - a[j * 3 + 2]);
  let most = 0;
  for (let i = 0; i < count; i++) {
    if (i % columns > 0) most = Math.max(most, far(p, i, i - 1) / far(q, i, i - 1));
    if (i >= columns) most = Math.max(most, far(p, i, i - columns) / far(q, i, i - columns));
  }
  return most;
}
const digest = (cloth: Cloth): string => createHash('sha256').update(new Uint8Array(cloth.fine.positions.buffer)).digest('hex').slice(0, 16);

test('a free sheet swings with the period of a hanging chain', () => {
  // The slowest swing of a chain of length L: ω = 1.2024 √(g/L), half the first zero of the Bessel function J₀.
  const period = 2 * Math.PI / (1.2024 * Math.sqrt(g / 1)), world = createClothWorld({ substeps: 24 }), cloth = world.add(sheet({ fabric: bare, clearance: 0 }));
  const p = cloth.fine.positions, low = (24 * 9 + 4) * 3;
  // Set out in the shape of that swing, J₀(2.4048 √(way from the free end)), 6 cm wide.
  for (let i = 9; i < cloth.fine.count; i++) { const x = 2.4048 * Math.sqrt(1 - Math.floor(i / 9) / 24), q = x * x / 4; p[i * 3 + 2] += 0.06 * (1 - q + q * q / 4 - q ** 3 / 36 + q ** 4 / 576 - q ** 5 / 14400); }
  const crossings: number[] = [];
  let last = p[low + 2];
  run(world, 6, (t) => { const z = p[low + 2]; if (last > 0 && z <= 0) crossings.push(t - z / (z - last) / 60); last = z; });
  const measured = (crossings.at(-1)! - crossings[0]) / (crossings.length - 1);
  assert.ok(crossings.length >= 3 && Math.abs(measured / period - 1) < 0.03, `${measured} s for ${period} s`);
});

test('in a steady wind it leans as far as its weight allows', () => {
  // Along a straight sheet that leans by a: ½ ρ c v² cos² a = m g sin a.
  for (const [fabric, speed] of [[fabrics.voile, 0.7], [fabrics.cotton, 1.2], [fabrics.drape, 1.2]] as const) {
    const world = createClothWorld(), cloth = world.add(sheet({ fabric: { ...fabric, skim: 0 }, clearance: 0 })), force = 0.5 * airDensity * fabric.drag * speed * speed / (fabric.density * g);
    cloth.gust = 0; cloth.wind.set([0, 0, speed]);
    run(world, 25);
    const sin = (Math.sqrt(1 + 4 * force * force) - 1) / (2 * force), p = cloth.fine.positions, low = (24 * 9 + 4) * 3;
    assert.ok(Math.abs(p[low + 2] - sin) < 0.03, `${p[low + 2]} m out for ${sin}`);
  }
});

test('a sheet with wide cells still balances wind against weight and keeps its length', () => {
  const width = 2, height = 2.8, columns = 11, rows = 15, speed = 1.2;
  const fabric = { ...fabrics.cotton, skim: 0 }, world = createClothWorld({ wind: [0, 0, speed] });
  const cloth = world.add({ columns, rows, width, height, fabric });
  cloth.gust = 0;
  let most = 0;
  run(world, 25, () => { most = Math.max(most, stretch(cloth)); });
  const force = 0.5 * airDensity * fabric.drag * speed * speed / (fabric.density * g);
  const sin = (Math.sqrt(1 + 4 * force * force) - 1) / (2 * force);
  const out = cloth.shown[((rows - 1) * columns + 5) * 3 + 2] / height;
  assert.ok(Math.abs(out - sin) < 0.03, `lean ${out}, expected ${sin}`);
  assert.ok(most < 1.03, `stretch ${most}`);
  assert.equal(crossings(cloth.fine), 0);
});

test('a wide net saves sweeps in free flight and takes them back near a fold, another sheet or a body', () => {
  for (const obstacle of ['none', 'fold', 'sheet', 'body'] as const) {
    const world = createClothWorld(), shape = sheet({ width: 1.6, height: 2, columns: 9, rows: 11 });
    const cloth = world.add(shape), net = cloth.fine, pull = net.pull;
    if (obstacle === 'sheet') world.add({ ...shape, position: [0, 0, 0.1] });
    // The first step is short. The next one spans two ticks.
    world.step(1 / 60);
    if (obstacle === 'fold') {
      const p = net.positions, last = p.length - 3;
      p[last] = p[last - 6]; p[last + 2] += 0.04;
    }
    let sweeps = 0;
    net.pull = (pace, up) => { sweeps++; pull.call(net, pace, up); };
    world.step(1 / 60);
    assert.equal(cloth.span, 2);
    assert.equal(sweeps, obstacle === 'fold' || obstacle === 'sheet' ? 6 : 3, obstacle);
    if (obstacle === 'body') {
      world.addCapsule([0, -1, 0], [0, -1.5, 0], 0.2);
      sweeps = 0;
      world.step(1 / 60);
      assert.equal(cloth.span, 1);
      assert.equal(sweeps, world.substeps);
    }
  }
});

test('it hangs without stretching, loses its motion and falls asleep', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ fabric: fabrics.drape }));
  for (let i = 9; i < cloth.fine.count; i++) cloth.fine.velocity[i * 3 + 2] = 1.5;
  let least = Infinity;
  for (let k = 0; k < 6; k++) {
    run(world, 5);
    let energy = 0;
    for (let i = 0; i < cloth.fine.count; i++) { const v = cloth.fine.velocity, p = cloth.fine.positions; energy += (v[i * 3] ** 2 + v[i * 3 + 1] ** 2 + v[i * 3 + 2] ** 2) / 2 + g * p[i * 3 + 1]; }
    assert.ok(energy <= least + 1e-3 * cloth.fine.count, `energy goes down: ${least} to ${energy}`);
    least = Math.min(least, energy);
  }
  assert.ok(stretch(cloth) < 1.02, `${stretch(cloth)}`);
  assert.equal(cloth.poseChanged, false);
});

test('a runner goes through it, and it neither tears nor lets the body show', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ columns: 33, rows: 49, width: 1.2, height: 2, position: [0, 2.1, 0], fabric: fabrics.cotton }));
  const body = world.addCapsule([0, 0.3, -3], [0, 1.4, -3], 0.24, { wake: true });
  let most = 0, inside = 0, z = -3;
  run(world, 5, (t) => {
    const p = cloth.shown;
    for (let i = 0; i < p.length; i += 3) if (Math.hypot(p[i], p[i + 2] - z) < 0.2 && p[i + 1] > 0.3 && p[i + 1] < 1.4) inside++;
    z = Math.min(3, -3 + Math.max(0, t - 0.5) * 3.8);
    body.set(0, 0.3, z, 0, 1.4, z);
    most = Math.max(most, stretch(cloth));
  });
  assert.ok(most < 1.3, `stretch ${most}`);
  assert.equal(inside, 0, 'points are drawn 4 cm inside of the body');
  run(world, 20);
  assert.ok(stretch(cloth) < 1.03, `${stretch(cloth)} when it is over`);
});

test('the pleats of a curtain do not get into each other when someone walks through', () => {
  // 1.8 m of voile in seven round pleats on 0.8 m of rail.
  const columns = 45, rows = 49, points = new Float64Array(columns * rows * 3), curve = Array.from({ length: 2001 }, (_, i) => [i / 2000 * 0.8 - 0.4, 0.075 * Math.sin(i / 2000 * 14 * Math.PI)] as const);
  const way = [0];
  for (let i = 1; i < curve.length; i++) way.push(way[i - 1] + Math.hypot(curve[i][0] - curve[i - 1][0], curve[i][1] - curve[i - 1][1]));
  for (let c = 0; c < columns; c++) {
    const [x, z] = curve[way.findIndex((w) => w >= way.at(-1)! * c / (columns - 1) - 1e-9)];
    for (let r = 0; r < rows; r++) points.set([x, -2 * r / (rows - 1), z], (r * columns + c) * 3);
  }
  const world = createClothWorld(), cloth = world.add({ columns, rows, points, fabric: fabrics.voile, position: [0, 2.1, 0] }), body = world.addCapsule([0.1, 0.25, -2], [0.1, 1.25, -2], 0.24, { wake: true });
  cloth.wind.set([0.05, 0, 0.3]); cloth.eddies = 0.15;
  let sum = 0, pictures = 0;
  run(world, 5, (t) => {
    const z = Math.min(2, -2 + Math.max(0, t - 0.5) * 2.3);
    body.set(0.1, 0.25, z, 0.1, 1.25, z);
    if (Math.round(t * 60) % 10 === 0) { sum += crossings(cloth.fine); pictures++; }
  });
  assert.ok(sum / pictures < 1, `${sum} threads through the cloth in ${pictures} pictures`);
  assert.equal(crossings(cloth.fine), 0, 'threads still go through the cloth when it is over');
});

test('it lies on a cone as closely as on a ball', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ columns: 21, rows: 25, width: 0.8, position: [0, 1, 0] }));
  const cone = world.addCapsule([-0.2, 0.5, -1], [0.2, 0.6, -0.75], 0.2, { tip: 0.05 }), p = cloth.fine.positions;
  run(world, 4, (t) => { const z = Math.min(1.1, t) - 1; cone.set(-0.2, 0.5, z, 0.2, 0.6, z + 0.25); });
  // A cone is all the balls between its two ends. The nearest one says how far a point is from it.
  let least = Infinity;
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k <= 200; k++) { const t = k / 200; least = Math.min(least, Math.hypot(p[i] + 0.2 - 0.4 * t, p[i + 1] - 0.5 - 0.1 * t, p[i + 2] - 0.1 - 0.25 * t) - 0.2 + 0.15 * t); }
  assert.ok(Math.abs(least - cloth.thickness) < 0.002, `${least} m from it`);
  assert.throws(() => world.addCapsule([0, 0, 0], [0, 1, 0], 0.1, { tip: 0.2 }), /cloth: a capsule/);
});

test('nothing passes a wall, and a cloth keeps to its side of another', () => {
  const world = createClothWorld({ floor: 0 }), a = world.add(sheet({ position: [0, 1, 0] })), b = world.add(sheet({ position: [0, 1, 0.06] }));
  a.gust = 0; a.wind.set([0, 0, 2]);
  run(world, 6);
  const p = a.fine.positions, q = b.fine.positions;
  // The wind only reaches the one behind. It leans on the other and carries it along.
  assert.ok(q[(24 * 9 + 4) * 3 + 2] > 0.12, `${q[(24 * 9 + 4) * 3 + 2]}`);
  let through = 0;
  for (let i = 9; i < a.fine.count; i++) if (p[i * 3 + 2] > q[i * 3 + 2] + 0.01) through++;
  assert.ok(through <= 6, `${through} of 216 points are through`);
  for (let i = 1; i < p.length; i += 3) assert.ok(p[i] >= 0 && q[i] >= 0);
});

test('the same input gives the same motion, in frames of any length', () => {
  const scene = (frames: number, fps: number): string => {
    const world = createClothWorld({ seed: 3 }), cloth = world.add(sheet({ fabric: fabrics.voile }));
    cloth.wind.set([0.2, 0, 0.8]); cloth.eddies = 0.3;
    for (let i = 0; i < frames; i++) world.step(1 / fps);
    return digest(cloth);
  };
  const once = scene(600, 60);
  assert.equal(scene(600, 60), once);
  assert.equal(scene(200, 20), once, 'at 20 pictures a second');
  assert.equal(scene(1200, 120), once, 'at 120');
});

test('a capped step drops a whole extra tick before an update with no elapsed time', () => {
  for (const timestep of [1 / 64, 1 / 60]) {
    const world = createClothWorld({ timestep });
    const body = world.addCapsule([0, 0, 0], [0, 0, 0], 0.1);
    assert.equal(world.step(5 * timestep), 4);
    assert.equal(world.step(0), 0);
    assert.equal(world.step(timestep / 2), 0);
    assert.equal(world.step(timestep / 2), 1);
    assert.ok(body.now.every(Number.isFinite));
  }
});

test('a pause, a teleport and a body that lands in it do no harm', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ columns: 17, rows: 25, width: 0.8, position: [0, 1.5, 0] })), body = world.addCapsule([0, 0, -9], [0, 1.4, -9], 0.24);
  run(world, 1);
  assert.equal(world.step(30), 4, 'what a pause is short of is dropped');
  body.set(0, 0, 0.05, 0, 1.4, 0.05);
  run(world, 1);
  assert.ok(stretch(cloth) < 1.35, `${stretch(cloth)} with a body inside`);
  body.teleport(0, 0, 40);
  run(world, 12);
  assert.ok(stretch(cloth) < 1.03, `${stretch(cloth)} after it has gone`);
  assert.throws(() => body.set(Number.NaN, 0, 0), /cloth/);
});

test('a change of net does not show', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ columns: 17, rows: 25, width: 0.8, fabric: fabrics.voile }));
  cloth.wind.set([0, 0, 0.7]);
  const before = new Float64Array(cloth.shown.length);
  let usual = 0;
  const step = (): number => {
    before.set(cloth.shown); world.step(1 / 60);
    let most = 0;
    for (let i = 0; i < before.length; i++) most = Math.max(most, Math.abs(before[i] - cloth.shown[i]));
    return most;
  };
  for (let i = 0; i < 300; i++) usual = Math.max(usual, step());
  for (const level of ['coarse', 'fine', 'still', 'fine', 'coarse'] as const) {
    cloth.setDetail(level);
    for (let i = 0; i < 90; i++) { const most = step(); assert.ok(most < usual * 1.5 + 0.004, `${level}: ${most} m in a picture, ${usual} before`); }
  }
});

test('cloth that no body is near takes every second step, and neither its swing nor the change shows', () => {
  const make = (alternate: boolean): { world: ReturnType<typeof createClothWorld>; cloth: Cloth } => {
    const world = createClothWorld({ alternate, seed: 5 }), cloth = world.add(sheet({ columns: 17, rows: 25, width: 0.8, fabric: fabrics.voile }));
    cloth.wind.set([0, 0, 0.7]);
    return { world, cloth };
  };
  const both = make(true), every = make(false), low = (24 * 17 + 8) * 3 + 2, body = both.world.addCapsule([5, -0.5, 0.3], [5, -0.5, 0.3], 0.2), was = both.cloth.shown.slice();
  let usual = 0, off = 0, far = 0;
  const spans = new Set<number>();
  for (let i = 0; i < 1200; i++) {
    // From the tenth second on a body comes near and goes again, six times, without touching.
    const near = i >= 600 && i % 100 < 50;
    body.teleport(near ? 0.8 : 5, -0.5, 0.3);
    both.world.step(1 / 60); every.world.step(1 / 60);
    let most = 0;
    for (let k = 0; k < was.length; k++) most = Math.max(most, Math.abs(was[k] - both.cloth.shown[k]));
    was.set(both.cloth.shown);
    if (i >= 60 && i < 600) usual = Math.max(usual, most);
    if (i >= 600) { assert.ok(most < usual * 1.2, `${most} m in picture ${i}, ${usual} before`); spans.add(both.cloth.span); assert.equal(both.cloth.sinceTouch, Infinity); }
    if (i < 600) { off = Math.max(off, Math.abs(both.cloth.shown[low] - every.cloth.shown[low])); far = Math.max(far, Math.abs(every.cloth.shown[low])); }
  }
  assert.deepEqual([...spans].sort(), [1, 2]);
  assert.ok(far > 0.05 && off < 0.15 * far, `its hem is up to ${off} m from where it would be, and ${far} m out`);
});

test('cloths that hang together take the same of two steps, and the others share them out', () => {
  const world = createClothWorld(), at = (x: number): Cloth => world.add(sheet({ position: [x, 0, 0] }));
  assert.deepEqual([at(0), at(2), at(0.45), at(4), at(6), at(8)].map(({ turn }) => turn), [0, 1, 0, 1, 0, 1]);
});

test('every cloth in reach keeps moving, and the largest in the view get the fine net as long as the points last', () => {
  const world = createClothWorld({ points: 550 }), at = (x: number, z: number): Cloth => world.add(sheet({ columns: 17, rows: 25, width: 0.8, position: [x, 1, z] }));
  const near = at(0, -2), beside = at(1.5, -2.6), far = at(0, -9), behind = at(0, 4), lost = at(0, -60), held = at(0, -61);
  held.setDetail('fine');
  const camera = view();
  const levels = (points: number, view: Parameters<typeof world.look>[0] = camera): string => {
    world.budget.points = points;
    world.look(view);
    return [near, beside, far, behind, lost, held].map(({ detail }) => detail).join(' ');
  };
  // A coarse net has 117 points, a fine one 425, and half of that counts while nothing touches them. Four cloths are large
  // enough to move, 234 points. Each fine net takes 154 more.
  assert.equal(levels(550), 'fine fine coarse coarse still fine');
  assert.equal(levels(400), 'fine coarse coarse coarse still fine');
  assert.equal(levels(300), 'coarse coarse coarse coarse still fine');
  assert.equal(levels(100), 'coarse still still still still fine', 'the largest is the last to stop');
  // Another camera looks the other way: what is large for one of them counts.
  assert.equal(levels(Infinity), 'fine fine coarse coarse still fine');
  assert.equal(levels(Infinity, [camera, { ...camera, target: [0, 0.5, 1] }]), 'fine fine coarse fine still fine');
  // A longer lens brings the far one near.
  levels(Infinity, view(0.25));
  assert.equal(far.detail, 'fine');
  held.setDetail('auto');
  levels(Infinity);
  assert.equal(held.detail, 'still');
  // Touched ones keep their layers apart, and only the fine net can: 425 points each, whatever is left for the rest.
  beside.sinceTouch = 0;
  assert.equal(levels(300), 'still fine still still still still', 'the one that is touched, at any price');
  assert.equal(levels(800), 'fine fine coarse coarse still still');
  near.sinceTouch = 0;
  assert.equal(levels(700), 'fine coarse coarse coarse still still', 'the second waits its turn');
  assert.equal(levels(1000), 'fine fine coarse coarse still still');
});

test('cloth is drawn where a view sees it, and out of view only for its shadow', () => {
  const world = createClothWorld(), at = (z: number, x = 0): Cloth => world.add(sheet({ columns: 17, rows: 25, width: 0.8, position: [x, 1, z] }));
  // In the order of the lists below.
  at(-2); at(-9);
  const shade = at(4), behind = at(4, 1);
  const ahead = view(), back = { ...ahead, target: [0, 0.5, 1] };
  shade.watched = true;
  for (const cloth of world.cloths) cloth.wind.set([0, 0, 0.6]);
  // Half a second at 240 pictures a second: 30 steps.
  const drawn = (view: typeof ahead | typeof back): number[] => {
    const times = world.cloths.map(() => 0);
    for (let i = 0; i < 120; i++) { world.look(view); world.step(1 / 240); world.cloths.forEach(({ posed }, c) => { if (posed) times[c]++; }); }
    return times;
  };
  drawn(ahead);
  assert.deepEqual(world.cloths.map(({ detail }) => detail), ['fine', 'coarse', 'coarse', 'coarse']);
  const [often, stepwise, seldom, never] = drawn(ahead);
  assert.deepEqual([often, stepwise, never], [120, 30, 0]);
  assert.ok(seldom >= 9 && seldom <= 11, `${seldom} times in half a second`);
  const was = behind.shown.slice();
  world.look(back); world.step(1 / 240);
  assert.ok(behind.poseChanged && behind.positions.some((x, i) => Math.abs(x - was[i]) > 0.01), 'whoever turns round sees it where it is by now');
});

test('impulses skip paused sheets and reject invalid inputs before changing a velocity', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ position: [0, 1, 0] })), v = cloth.fine.velocity;
  const blast = (): void => world.blast(0, 0.5, 0.15, 0, 0, -1, 7, 0.4);
  const push = (): boolean => cloth.push(0, 0.5, 0, 0, 0, -1, 0.1);
  assert.throws(() => world.blast(0, 0.5, 0.15, 0, 0, -1, NaN, 0.4), EngineError);
  assert.throws(() => world.shoot(0, 0.5, 2, 0, 0, -1, NaN, 9, 0.09), EngineError);
  assert.throws(() => cloth.push(0, 0.5, 0, 0, 0, Infinity, 0.1), EngineError);
  world.shoot(0, 0.5, 2, 0, 0, -1, Infinity, 9, 0);
  assert.ok(v.every(n => n === 0));
  cloth.running = false;
  blast();
  assert.equal(push(), false);
  assert.ok(v.every(n => n === 0));
  cloth.running = true;
  blast();
  assert.ok(v.some(n => n < 0));
  assert.ok(v.every(Number.isFinite));
  assert.equal(push(), true);
});

test('a ray pushes the cloth where it goes through', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ columns: 17, rows: 25, width: 0.8, position: [0, 1, 0] })), v = cloth.fine.velocity;
  world.shoot(0, 0.5, 2, 0, 0, -1, 10, 9, 0.09);
  const speed = (row: number, column: number): number => v[(row * 17 + column) * 3 + 2];
  assert.ok(speed(12, 8) < -6 && Math.abs(speed(12, 0)) < 1e-9 && speed(2, 8) === 0, `${speed(12, 8)}`);
  run(world, 0.2);
  assert.ok(cloth.shown[(12 * 17 + 8) * 3 + 2] < -0.03);
  const other = createClothWorld(), behind = other.add(sheet({ position: [0, 1, 0] }));
  other.shoot(0, 0.5, 2, 0, 0, -1, 1.5, 9, 0.09);
  assert.ok(behind.fine.velocity.every((x) => x === 0), 'the ray ended before the sheet');
});

test('its joints count down the columns and take every made point to where it hangs', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ position: [3, 2, -1] })), { columns, rows, count, rest } = cloth.fine, joints = new Float32Array(12 * (count + 2)).fill(7);
  cloth.wind.set([0.5, 0, 2]);
  run(world, 1);
  cloth.write(joints, 12);
  for (let c = 0; c < columns; c++) for (let r = 0; r < rows; r++) {
    const m = 12 * (1 + c * rows + r), i = (r * columns + c) * 3;
    for (let k = 0; k < 3; k++) {
      const at = joints[m + k * 4] * rest[i] + joints[m + k * 4 + 1] * rest[i + 1] + joints[m + k * 4 + 2] * rest[i + 2] + joints[m + k * 4 + 3];
      assert.ok(Math.abs(at + cloth.position[k] - cloth.shown[i + k]) < 1e-5, `column ${c}, row ${r}: ${at}`);
    }
  }
  assert.deepEqual([...joints.subarray(0, 12), ...joints.subarray(-12)], new Array(24).fill(7));
});

test('of two cloths made through each other the lighter one is stuck, and a neighbour is not', () => {
  const world = createClothWorld(), across = [0, Math.SQRT1_2, 0, Math.SQRT1_2] as const;
  const voile = world.add(sheet({ fabric: fabrics.voile, quaternion: across, position: [0.02, 0, 0] })), drape = world.add(sheet({ fabric: fabrics.drape, position: [0, 0, 0.03] })), beside = world.add(sheet({ fabric: fabrics.voile, position: [0, 0, 1] }));
  assert.deepEqual([voile, drape, beside].map(({ initialOverlap }) => initialOverlap), [true, false, false]);
  world.look(view());
  world.step(1 / 60);
  world.remove(drape);
  world.remove(drape);
  assert.equal(world.cloths.length, 2);
  assert.equal(voile.initialOverlap, false);
  assert.equal(voile.fine.crossed.size, 0);
  assert.equal(voile.coarse?.crossed.size, 0);
});

test('a pleat that opened on the fine net does not throw the coarse one', () => {
  // A 3-4-5 triangle in each pleat: two 5 cm threads open to 10 cm but the coarse one spans 6 cm.
  const columns = 9, rows = 9, points = new Float64Array(columns * rows * 3);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    points.set([c * 0.03, -r * 0.05, (c % 2) * 0.04], (r * columns + c) * 3);
  }
  const world = createClothWorld({ gravity: [0, 0, 0] });
  const cloth = world.add({ columns, rows, points, fabric: fabrics.voile, pins: [] });
  const { fine, coarse } = cloth;
  assert.ok(coarse);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    fine.positions.set([c * 0.05, -r * 0.05, 0], (r * columns + c) * 3);
  }
  fine.stepStart.set(fine.positions);
  cloth.setDetail('coarse');
  const p = coarse.positions;
  for (let i = 0; i < coarse.count; i++) {
    if (i % coarse.columns === 0) continue;
    const o = 3 * i;
    assert.ok(Math.hypot(p[o] - p[o - 3], p[o + 1] - p[o - 2], p[o + 2] - p[o - 1]) < 0.06 * 1.05);
  }
  world.step(1 / 60);
  assert.ok(cloth.speed < 1, `speed after coarsening: ${cloth.speed} m/s`);
});

test('invalid world, fabric and shape data fail at load', () => {
  assert.throws(() => createClothWorld({ substeps: 2 ** 53 }), /substeps.*9007199254740992/);
  assert.throws(() => createClothWorld({ timestep: Number.MIN_VALUE }), /timestep.*5e-324/);
  for (const options of [{ timestep: Infinity }, { substeps: 3 }, { maxStepsPerCall: 1.5 }, { gravity: [0, 0] }, { points: -1 }, { floor: NaN }, { seed: NaN }]) {
    assert.throws(() => createClothWorld(options), EngineError);
  }
  const world = createClothWorld();
  for (const def of [
    { clearance: Infinity }, { thickness: -1 }, { maxStretch: 0.5 }, { pins: [-1] }, { position: [1, 2, NaN] },
    { quaternion: [0, 0, 0, 0] }, { drive: NaN }, { drive: [1] }, { columns: 1 }, { rows: 1.5 }, { width: 0 },
    { points: [0, 0, 0] }, { points: new Float64Array(9 * 25 * 3) },
  ]) assert.throws(() => world.add(sheet(def)), EngineError);
  for (const values of [{ density: 0 }, { warp: NaN }, { shear: -1 }, { bend: -1 }, { drag: Infinity }, { crease: 2 }, { buckle: 0 }]) {
    assert.throws(() => world.add(sheet({ fabric: { ...bare, ...values } })), EngineError);
  }
  assert.equal(world.cloths.length, 0);
  assert.throws(() => world.addCapsule([0, 0, 0], [1, 0, 0], 0.1, { friction: -1 }), EngineError);
});

test('removing a capsule twice leaves the other wake alone', () => {
  const world = createClothWorld(), origin = [0, 0, 0];
  const a = world.addCapsule(origin, origin, 0.2, { wake: true }), b = world.addCapsule(origin, origin, 0.2, { wake: true });
  world.removeCapsule(a);
  world.removeCapsule(a);
  assert.equal(world.air.wakes.length, 1);
  assert.ok(world.air.wakes[0] === b.wake);
  world.removeCapsule(b);
  assert.equal(world.air.wakes.length, 0);
});

test('a non-finite step resets both nets and the drawn pose, with one warning per cloth', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const world = createClothWorld({ alternate: false });
  const shape = { columns: 5, rows: 5, width: 1, height: 1, fabric: fabrics.cotton };
  const first = world.add(shape);
  const second = world.add({ ...shape, position: [5, 0, 0] });
  for (const cloth of [second, second, first]) {
    cloth.net!.velocity[cloth.net!.velocity.length - 1] = NaN;
    world.step(1 / 60);
    assert.ok(cloth.shown.every(Number.isFinite));
    assert.ok(cloth.bounds.every(Number.isFinite));
    assert.equal(cloth.speed, 0);
    for (const net of [cloth.fine, cloth.coarse!]) {
      assert.deepEqual(net.positions, net.home);
      assert.ok(net.velocity.every(v => v === 0));
    }
    cloth.setDetail('coarse');
  }
  assert.equal(warn.mock.calls.length, 2);
  assert.match(String(warn.mock.calls[0].arguments[0]), /cloth 1 .*non-finite/);
  assert.match(String(warn.mock.calls[1].arguments[0]), /cloth 0 .*non-finite/);
});
