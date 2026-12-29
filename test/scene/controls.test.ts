import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArcball, createFlight, createMapControls, type FlightGamepad } from '../../src/scene/controls.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { createCamera, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { FakeCanvas, FakeTarget } from './fake-canvas.ts';

const W = 800, H = 600;
const near = (a: number, b: number, eps: number, what: string): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} vs ${b}`);
const nearAll = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number, what: string): void => {
  for (let i = 0; i < b.length; i++) near(a[i], b[i], eps, `${what}[${i}]`);
};

// The expected values below come from the camera's own matrices, not from the controls' ray math.

/** Canvas pixel of a world point. */
function project(cam: Camera, p: ArrayLike<number>): [number, number] {
  updateCamera(cam, W / H);
  const m = cam.viewProj;
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [((x / w + 1) / 2) * W, ((1 - y / w) / 2) * H];
}

/** The point of the plane y = height seen at canvas pixel (px, py). */
function groundAt(cam: Camera, px: number, py: number, height = 0): number[] {
  updateCamera(cam, W / H);
  const m = cam.invViewProj, nx = (2 * px) / W - 1, ny = 1 - (2 * py) / H;
  const at = (z: number): number[] => {
    const w = m[3] * nx + m[7] * ny + m[11] * z + m[15];
    return [0, 1, 2].map(i => (m[i] * nx + m[4 + i] * ny + m[8 + i] * z + m[12 + i]) / w);
  };
  const a = at(1), b = at(0.5); // reverse-Z: 1 is the near plane
  const s = (height - a[1]) / (b[1] - a[1]);
  return a.map((v, i) => v + s * (b[i] - v));
}

const within = (cam: Camera, point: ArrayLike<number>, x: number, y: number, what: string, pixels = 1): void => {
  const [px, py] = project(cam, point);
  assert.ok(Math.hypot(px - x, py - y) <= pixels, `${what}: at (${px.toFixed(2)}, ${py.toFixed(2)}), wanted (${x}, ${y})`);
};

const cameraFor = (projection: 'perspective' | 'orthographic', safe = false): Camera => createCamera({
  projection, near: 0.5, far: 500, ...(safe ? { safeArea: { x: 0, y: 0, width: 500, height: 600 } } : {}),
});

// --- Map -----------------------------------------------------------------------------------------------

for (const projection of ['perspective', 'orthographic'] as const) {
  for (const safe of [false, true]) {
    test(`map: the grabbed ground point stays under the pointer (${projection}${safe ? ', safe area' : ''})`, () => {
      const camera = cameraFor(projection, safe);
      // The renderer's update, with the output size, is what places a safe area.
      updateCamera(camera, W, H);
      const canvas = new FakeCanvas();
      const map = createMapControls(camera, canvas.element, { yaw: 0.7, pitch: 0.6, distance: 25, target: [3, 9, -2], groundHeight: 1.5 });
      assert.equal(map.target[1], 1.5);
      const show = (p: ArrayLike<number>): [number, number] => { updateCamera(camera, W, H); const m = camera.viewProj;
        const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
        return [((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w + 1) * W / 2, (1 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) * H / 2]; };
      const grabbed = groundAt(camera, 250, 400, 1.5);
      if (safe) updateCamera(camera, W, H);
      // groundAt recentres the view; take the point from the safe-area projection.
      const g = safe ? unproject(camera, 250, 400, 1.5) : grabbed;
      canvas.pointer('pointerdown', 250, 400);
      for (const [x, y] of [[300, 380], [520, 250], [610, 470]]) {
        canvas.pointer('pointermove', x, y);
        const [px, py] = show(g);
        assert.ok(Math.hypot(px - x, py - y) <= 1, `at (${px}, ${py}), wanted (${x}, ${y})`);
        assert.equal(map.target[1], 1.5, 'the target stays on the ground');
      }
      canvas.pointer('pointerup', 610, 470);
      // The wheel zooms towards the pointer: the point there stays.
      const under = unproject(camera, 120, 500, 1.5);
      const before = map.distance;
      canvas.dispatch('wheel', { offsetX: 120, offsetY: 500, clientX: 120, clientY: 500, deltaY: -400, deltaMode: 0 });
      near(map.distance, before * Math.exp(-0.4), 1e-9, 'distance');
      const [px, py] = show(under);
      assert.ok(Math.hypot(px - 120, py - 500) <= 1, `zoom: at (${px}, ${py})`);
      map.remove();
    });
  }
}

/** groundAt for a camera that updateCamera was given the output size of (safe area included). */
function unproject(cam: Camera, px: number, py: number, height: number): number[] {
  updateCamera(cam, W, H);
  const m = cam.invViewProj, nx = (2 * px) / W - 1, ny = 1 - (2 * py) / H;
  const at = (z: number): number[] => {
    const w = m[3] * nx + m[7] * ny + m[11] * z + m[15];
    return [0, 1, 2].map(i => (m[i] * nx + m[4 + i] * ny + m[8 + i] * z + m[12 + i]) / w);
  };
  const a = at(1), b = at(0.5);
  const s = (height - a[1]) / (b[1] - a[1]);
  return a.map((v, i) => v + s * (b[i] - v));
}

test('map: with damping the drag, a wheel on top of it and the zoom pivot end where they ask', () => {
  const camera = createCamera();
  const canvas = new FakeCanvas();
  const map = createMapControls(camera, canvas.element, { distance: 30, damping: 0.1 });
  updateCamera(camera, W / H);
  const grabbed = groundAt(camera, 300, 350);
  canvas.drag(300, 350, 500, 420);
  for (let i = 0; i < 600; i++) map.update(1 / 60);
  within(camera, grabbed, 500, 420, 'drag');
  const under = groundAt(camera, 600, 200);
  const wheel = (): void => { canvas.dispatch('wheel', { offsetX: 600, offsetY: 200, deltaY: -200, deltaMode: 0 }); };
  wheel();
  map.update(1 / 60);
  within(camera, under, 600, 200, 'part way through a zoom');
  wheel(); // a second notch while the first is still easing
  for (let i = 0; i < 600; i++) map.update(1 / 60);
  within(camera, under, 600, 200, 'zoomed');
  near(map.distance, 30 * Math.exp(-0.4), 1e-4, 'distance');
});

const mapRun = (hz: number): number[] => {
  const canvas = new FakeCanvas();
  const map = createMapControls(createCamera(), canvas.element, { damping: 0.2, distance: 30, yaw: 0.3 });
  updateCamera(map.camera, W / H);
  canvas.drag(300, 300, 420, 380);
  canvas.dispatch('wheel', { offsetX: 650, offsetY: 150, deltaY: -300, deltaMode: 0 });
  canvas.drag(100, 100, 160, 130, { button: 2, pointerId: 2 });
  for (let i = 0; i < hz / 2; i++) map.update(1 / hz);
  return [...map.target, map.distance, map.yaw, map.pitch];
};

test('map: damping gives the same pose at 30 and 144 Hz', () => {
  nearAll(mapRun(30), mapRun(144), 1e-9, 'pose');
});

test('map: tilt and distance limits, target bounds, keys and the claim', () => {
  const canvas = new FakeCanvas();
  let claim = false;
  const map = createMapControls(createCamera(), canvas.element, {
    minPitch: 0.5, maxPitch: 1, minDistance: 5, maxDistance: 40, distance: 20, maxTarget: [1, 0, 1], minTarget: [-1, 0, -1],
    enableKeys: true, claimPointer: () => claim,
  });
  updateCamera(map.camera, W / H);
  canvas.drag(400, 100, 400, 5000, { button: 2 });
  assert.equal(map.pitch, 1);
  canvas.drag(400, 5000, 400, 100, { button: 2 });
  assert.equal(map.pitch, 0.5);
  for (let i = 0; i < 20; i++) canvas.dispatch('wheel', { offsetX: 400, offsetY: 300, deltaY: 1000, deltaMode: 0 });
  near(map.distance, 40, 1e-9, 'max');
  for (let i = 0; i < 20; i++) canvas.dispatch('wheel', { offsetX: 400, offsetY: 300, deltaY: -1000, deltaMode: 0 });
  near(map.distance, 5, 1e-9, 'min');
  canvas.drag(400, 300, 3000, 2000);
  for (const i of [0, 2]) assert.ok(Math.abs(map.target[i]) <= 1, 'bounds');
  map.target.set([0, 0, 0]);
  canvas.dispatch('keydown', { key: 'ArrowUp' });
  assert.ok(map.target[2] < 0 && map.target[0] === 0, 'up pans away from a camera at +Z');
  claim = true;
  const before = [...map.target, map.yaw, map.pitch];
  canvas.drag(400, 300, 600, 500);
  assert.deepEqual([...map.target, map.yaw, map.pitch], before);
  assert.equal(canvas.captured.size, 0);
});

test('map: two fingers pan, pinch and twist with the ground under them', () => {
  const camera = createCamera({ projection: 'orthographic', near: 0.5, far: 500 });
  const canvas = new FakeCanvas();
  const map = createMapControls(camera, canvas.element, { pitch: Math.PI / 2 - 1e-3, distance: 30 });
  updateCamera(camera, W / H);
  const a = groundAt(camera, 300, 300), b = groundAt(camera, 500, 300);
  const touch = (id: number): Record<string, unknown> => ({ pointerType: 'touch', pointerId: id });
  canvas.pointer('pointerdown', 300, 300, touch(1));
  canvas.pointer('pointerdown', 500, 300, touch(2));
  // A quarter turn clockwise about (400, 300), at twice the spread, then moved by (50, 20).
  for (let i = 1; i <= 30; i++) {
    const t = i / 30, angle = (t * Math.PI) / 2, r = 100 * (1 + t), cx = 400 + 50 * t, cy = 300 + 20 * t;
    canvas.pointer('pointermove', cx - r * Math.cos(angle), cy - r * Math.sin(angle), touch(1));
    canvas.pointer('pointermove', cx + r * Math.cos(angle), cy + r * Math.sin(angle), touch(2));
  }
  within(camera, a, 450, 120, 'first finger', 2);
  within(camera, b, 450, 520, 'second finger', 2);
  canvas.pointer('pointerup', 450, 120, touch(1));
  const c = groundAt(camera, 450, 520);
  canvas.pointer('pointermove', 420, 500, touch(2));
  within(camera, c, 420, 500, 'the remaining finger pans');
});

// --- Arcball -------------------------------------------------------------------------------------------

test('arcball: a drag turns by the angle on the sphere and passes the pole', () => {
  const canvas = new FakeCanvas();
  const ball = createArcball(createCamera(), canvas.element, { yaw: 0, pitch: 0, distance: 10 });
  nearAll(ball.camera.position, [0, 0, 10], 1e-6, 'start');
  // The sphere's radius is 300 px: 150 px right of the centre is asin(1/2) = 30° round it. The scene turns right.
  canvas.drag(400, 300, 550, 300);
  nearAll(ball.camera.position, [-5, 0, 10 * Math.cos(Math.PI / 6)], 1e-5, 'thirty degrees');
  const again = createArcball(createCamera(), canvas.element, { yaw: 0, pitch: 0, distance: 10 });
  // Three drags from −30° to +30°: half a turn over the top, where an orbit stops at the pole.
  ball.remove();
  for (let i = 0; i < 3; i++) canvas.drag(400, 150, 400, 450);
  nearAll(again.camera.position, [0, 0, -10], 1e-4, 'behind');
  nearAll(again.camera.up, [0, -1, 0], 1e-6, 'upside down');
  // Back to the start within one drag returns exactly.
  const q = [...again.orientation];
  canvas.pointer('pointerdown', 200, 200);
  canvas.pointer('pointermove', 700, 500);
  canvas.pointer('pointermove', 200, 200);
  canvas.pointer('pointerup', 200, 200);
  nearAll(again.orientation, q, 1e-12, 'no drift');
});

const arcRun = (hz: number): number[] => {
  const canvas = new FakeCanvas();
  const ball = createArcball(createCamera(), canvas.element, { damping: 0.2 });
  canvas.drag(300, 200, 520, 420);
  canvas.drag(500, 300, 560, 250, { button: 2 });
  canvas.dispatch('wheel', { offsetX: 0, offsetY: 0, deltaY: 300, deltaMode: 0 });
  for (let i = 0; i < hz / 2; i++) ball.update(1 / hz);
  return [...ball.orientation, ...ball.target, ball.distance];
};

test('arcball: damping gives the same pose at 30 and 144 Hz', () => {
  nearAll(arcRun(30), arcRun(144), 1e-9, 'pose');
});

test('arcball: pan and two fingers keep the scene under them', () => {
  const canvas = new FakeCanvas();
  const camera = createCamera();
  const ball = createArcball(camera, canvas.element, { yaw: 0, pitch: 0, distance: 10 });
  // At the target's depth a pixel is 2 · 10 · tan(fovY / 2) / 600 metres.
  const metre = 600 / (20 * Math.tan(camera.fovY / 2));
  canvas.drag(400, 300, 460, 340, { button: 2 });
  within(camera, [0, 0, 0], 460, 340, 'pan', 0.01);
  ball.target.set([0, 0, 0]); ball.update(0);
  const touch = (id: number): Record<string, unknown> => ({ pointerType: 'touch', pointerId: id });
  const point = [100 / metre, 0, 0];
  canvas.pointer('pointerdown', 300, 300, touch(1));
  canvas.pointer('pointerdown', 500, 300, touch(2));
  for (let i = 1; i <= 30; i++) {
    const angle = (i / 30) * (Math.PI / 2);
    canvas.pointer('pointermove', 400 - 100 * Math.cos(angle), 300 - 100 * Math.sin(angle), touch(1));
    canvas.pointer('pointermove', 400 + 100 * Math.cos(angle), 300 + 100 * Math.sin(angle), touch(2));
  }
  within(camera, point, 400, 400, 'twist', 0.01);
  // Away from the centre, a pinch keeps the point between the fingers there.
  ball.target.set([0, 0, 0]); ball.update(0);
  canvas.pointer('pointerup', 400, 200, touch(1));
  canvas.pointer('pointerup', 400, 400, touch(2));
  canvas.pointer('pointerdown', 550, 150, touch(3));
  canvas.pointer('pointerdown', 650, 150, touch(4));
  updateCamera(camera, W / H);
  const between = groundAtDepth(camera, 600, 150);
  canvas.pointer('pointermove', 500, 150, touch(3));
  canvas.pointer('pointermove', 700, 150, touch(4));
  within(camera, between, 600, 150, 'pinch', 0.01);
  ball.remove();
});

/** The point of the plane through the camera's target, square to the view, seen at canvas pixel (px, py). */
function groundAtDepth(cam: Camera, px: number, py: number): number[] {
  updateCamera(cam, W / H);
  const m = cam.invViewProj, nx = (2 * px) / W - 1, ny = 1 - (2 * py) / H;
  const w = m[3] * nx + m[7] * ny + m[11] + m[15];
  const nearPoint = [0, 1, 2].map(i => (m[i] * nx + m[4 + i] * ny + m[8 + i] + m[12 + i]) / w);
  const p = cam.position, t = cam.target, forward = [t[0] - p[0], t[1] - p[1], t[2] - p[2]];
  const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ray = nearPoint.map((v, i) => v - p[i]);
  const s = dot(forward, forward) / dot(ray, forward);
  return ray.map((v, i) => p[i] + s * v);
}

// --- Flight --------------------------------------------------------------------------------------------

const press = (target: FakeTarget, code: string, type = 'keydown'): void => { target.dispatch(type, { code }); };
const still = { gamepads: () => [] };

test('flight: it takes over the camera where it is, and keys move along the view', () => {
  const camera = createCamera({ position: [1, 2, 3], target: [-4, 2, 3] }); // looks along −X
  const canvas = new FakeCanvas();
  const flight = createFlight(camera, canvas.element, { ...still, moveSpeed: 5 });
  near(flight.yaw, Math.PI / 2, 1e-12, 'yaw');
  press(canvas, 'KeyW');
  assert.equal(flight.update(1), true);
  nearAll(camera.position, [-4, 2, 3], 1e-6, 'forward');
  press(canvas, 'KeyW', 'keyup');
  press(canvas, 'KeyD'); // right of −X is −Z
  flight.update(1);
  nearAll(camera.position, [-4, 2, -2], 1e-6, 'strafe');
  press(canvas, 'KeyD', 'keyup');
  press(canvas, 'Space'); press(canvas, 'ShiftLeft');
  flight.update(0.5);
  nearAll(camera.position, [-4, 12, -2], 1e-6, 'rise, boosted four times');
  canvas.dispatch('blur');
  assert.equal(flight.update(1), false, 'a lost focus releases the keys');
  nearAll(camera.target, [-5, 12, -2], 1e-6, 'one metre ahead');
});

test('flight: drag looks, upright keeps the horizon, free mode rolls', () => {
  const canvas = new FakeCanvas();
  const camera = createCamera({ position: [0, 0, 0], target: [0, 0, -1] });
  const flight = createFlight(camera, canvas.element, { ...still, lookSpeed: 0.01, rollSpeed: Math.PI / 2 });
  canvas.drag(400, 300, 400 + 50, 300);
  flight.update(0);
  near(flight.yaw, -0.5, 1e-9, 'a drag to the right looks right');
  assert.ok(camera.target[0] > 0);
  canvas.drag(400, 300, 400, -5000);
  near(flight.pitch, Math.PI / 2 - 1e-3, 1e-9, 'pitch cap');
  press(canvas, 'KeyE'); flight.update(1); press(canvas, 'KeyE', 'keyup');
  nearAll(camera.up, [0, 1, 0], 0, 'upright: no roll');
  flight.yaw = 0; flight.pitch = 0; flight.upright = false; flight.update(0);
  press(canvas, 'KeyE'); flight.update(1); press(canvas, 'KeyE', 'keyup');
  nearAll(camera.up, [1, 0, 0], 1e-6, 'a quarter roll clockwise');
  // Looking up is now about the rolled camera's own right axis (−Y): the view goes towards its up, +X.
  canvas.drag(400, 300, 400, 300 - (Math.PI / 2) * 100);
  flight.update(0);
  nearAll(camera.target, [1, 0, 0], 1e-6, 'six degrees of freedom');
  flight.upright = true; flight.update(0);
  near(flight.yaw, -Math.PI / 2, 1e-6, 'back upright keeps the direction');
  nearAll(camera.up, [0, 1, 0], 0, 'level');
});

test('flight: the gamepad moves and turns, with a radial dead zone', () => {
  const axes = [0.1, -0.1, 0, 0];
  const buttons = Array.from({ length: 16 }, () => ({ value: 0, pressed: false }));
  const pad: FlightGamepad = { connected: true, axes, buttons };
  const camera = createCamera({ position: [0, 0, 0], target: [0, 0, -1] });
  const flight = createFlight(camera, null, { gamepads: () => [null, pad], moveSpeed: 3, turnSpeed: 1 });
  assert.equal(flight.update(1), false);
  nearAll(camera.position, [0, 0, 0], 0, 'inside the dead zone');
  axes[0] = 0; axes[1] = -1;
  flight.update(1);
  nearAll(camera.position, [0, 0, -3], 1e-6, 'stick forward');
  axes[1] = 0; axes[2] = 1; buttons[7] = { value: 0.5, pressed: true };
  flight.update(1);
  near(flight.yaw, -1, 1e-12, 'right stick right turns right');
  near(camera.position[1], 1.5, 1e-6, 'right trigger rises');
  flight.enableGamepad = false;
  flight.update(1);
  near(flight.yaw, -1, 0, 'off');
});

const flyRun = (hz: number): number[] => {
  const canvas = new FakeCanvas();
  const flight = createFlight(createCamera({ position: [0, 0, 0], target: [0, 0, -1] }), canvas.element, { ...still, damping: 0.2 });
  canvas.drag(400, 300, 500, 260);
  flight.update(5); // the look has settled; what follows moves along one heading
  press(canvas, 'KeyW'); press(canvas, 'KeyA');
  for (let i = 0; i < hz; i++) flight.update(1 / hz);
  press(canvas, 'KeyW', 'keyup'); press(canvas, 'KeyA', 'keyup');
  canvas.drag(400, 300, 430, 320);
  for (let i = 0; i < hz / 2; i++) flight.update(1 / hz);
  return [...flight.position, flight.yaw, flight.pitch];
};

test('flight: damping gives the same pose at 30 and 144 Hz', () => {
  const a = flyRun(30), b = flyRun(144);
  nearAll(a.slice(3), b.slice(3), 1e-12, 'heading');
  // The path differs only while the heading eases during the glide after release.
  nearAll(a.slice(0, 3), b.slice(0, 3), 0.02, 'position');
});

test('flight: a straight flight is exact at any rate, and matches the exponential approach', () => {
  const run = (hz: number): number => {
    const canvas = new FakeCanvas();
    const flight = createFlight(createCamera({ position: [0, 0, 0], target: [0, 0, -1] }), canvas.element, { ...still, damping: 0.25, moveSpeed: 4 });
    press(canvas, 'KeyW');
    for (let i = 0; i < hz; i++) flight.update(1 / hz);
    return flight.position[2];
  };
  const expected = -4 * (1 - 0.25 * (1 - Math.exp(-4)));
  near(run(30), expected, 1e-9, '30 Hz');
  near(run(144), expected, 1e-9, '144 Hz');
});

test('flight: a drag right after setting upright starts from the heading on screen', () => {
  const canvas = new FakeCanvas();
  const camera = createCamera({ position: [0, 0, 0], target: [0, 0, -1] });
  const flight = createFlight(camera, canvas.element, { ...still, upright: false, lookSpeed: 0.01 });
  canvas.drag(400, 300, 550, 300); // 1.5 rad to the right: looking almost along +X
  flight.update(0);
  flight.upright = true;
  canvas.drag(400, 300, 401, 300); // before any update
  flight.update(0);
  near(flight.yaw, -1.51, 1e-9, 'one pixel further');
  nearAll(camera.target, [Math.sin(1.51), 0, -Math.cos(1.51)], 1e-6, 'view');
});

test('flight: update says true while a stick, a trigger, a bumper or a pointer is held', () => {
  const axes = [0, 0, 0, 0];
  const buttons = Array.from({ length: 16 }, () => ({ value: 0, pressed: false }));
  const canvas = new FakeCanvas();
  const flight = createFlight(createCamera(), canvas.element, { gamepads: () => [{ connected: true, axes, buttons }] });
  assert.equal(flight.update(0.1), false, 'nothing held');
  const held = (what: string): void => {
    assert.equal(flight.update(0.1), true, what);
    assert.equal(flight.update(0), true, `${what}, dt 0`);
  };
  const idle = (): void => { assert.equal(flight.update(0.1), false, 'released'); };
  for (const axis of [0, 1, 2, 3]) { axes[axis] = 1; held(`axis ${axis}`); axes[axis] = 0; idle(); }
  buttons[7].value = 1; held('trigger'); buttons[7].value = 0; idle();
  buttons[4].value = 1;
  assert.equal(flight.update(0.1), false, 'a bumper does nothing while upright');
  flight.upright = false; held('bumper in free mode'); buttons[4].value = 0; idle();
  canvas.pointer('pointerdown', 100, 100);
  held('a pointer down');
  canvas.pointer('pointermove', 140, 100);
  held('a drag');
  canvas.pointer('pointerup', 140, 100);
  idle();
  const touch = (id: number): Record<string, unknown> => ({ pointerType: 'touch', pointerId: id });
  canvas.pointer('pointerdown', 100, 100, touch(1));
  canvas.pointer('pointerdown', 200, 100, touch(2));
  canvas.pointer('pointerup', 100, 100, touch(1));
  held('one of two fingers');
  canvas.pointer('pointercancel', 200, 100, touch(2));
  idle();
  canvas.pointer('pointerdown', 100, 100);
  flight.remove();
  idle();
});

test('controls: update says true while damped wheel, drag, pinch or key input is still due', () => {
  const touch = (id: number): Record<string, unknown> => ({ pointerType: 'touch', pointerId: id });
  const inputs: Record<string, (c: FakeCanvas) => void> = {
    wheel: c => { c.dispatch('wheel', { offsetX: 400, offsetY: 300, deltaY: 200, deltaMode: 0 }); },
    drag: c => c.drag(300, 300, 500, 400),
    pinch: c => {
      c.pointer('pointerdown', 300, 300, touch(1));
      c.pointer('pointerdown', 500, 300, touch(2));
      c.pointer('pointermove', 200, 300, touch(1));
      c.pointer('pointerup', 200, 300, touch(1));
      c.pointer('pointerup', 500, 300, touch(2));
    },
    key: c => {
      c.dispatch('keydown', { key: '-', code: 'ArrowLeft' });
      c.dispatch('keyup', { key: '-', code: 'ArrowLeft' });
    },
  };
  const makes = {
    flight: (c: FakeCanvas) => createFlight(createCamera(), c.element, { ...still, damping: 0.1 }),
    map: (c: FakeCanvas) => createMapControls(createCamera(), c.element, { damping: 0.1, enableKeys: true }),
    arcball: (c: FakeCanvas) => createArcball(createCamera(), c.element, { damping: 0.1, enableKeys: true }),
  };
  for (const [kind, make] of Object.entries(makes)) {
    for (const [name, input] of Object.entries(inputs)) {
      // A flight's keys act while held, not per press.
      if (kind === 'flight' && name === 'key') continue;
      const canvas = new FakeCanvas();
      const control = make(canvas);
      updateCamera(control.camera, W / H);
      input(canvas);
      assert.equal(control.update(1 / 60), true, `${kind} ${name}`);
      let frames = 0;
      while (control.update(1 / 60) && frames < 600) frames++;
      assert.ok(frames < 600, `${kind} ${name} settles`);
    }
  }
});

// --- Claim, removal and bad input ----------------------------------------------------------------------

test('every control asks the claim hook first, and remove leaves nothing behind', () => {
  const makes = [
    (c: FakeCanvas) => createFlight(createCamera(), c.element, still),
    (c: FakeCanvas) => createMapControls(createCamera(), c.element),
    (c: FakeCanvas) => createArcball(createCamera(), c.element),
    (c: FakeCanvas) => createOrbit(createCamera(), c.element),
  ];
  for (const make of makes) {
    const canvas = new FakeCanvas();
    const control = make(canvas);
    updateCamera(control.camera, W / H);
    const seen: number[] = [];
    control.claimPointer = e => { seen.push(e.pointerId); return e.pointerId === 7; };
    const pose = (): number[] => { control.update(0); return [...control.camera.position, ...control.camera.target]; };
    const before = pose();
    canvas.drag(300, 300, 500, 400, { pointerId: 7 });
    assert.deepEqual(pose(), before, 'a claimed pointer moves nothing');
    canvas.drag(300, 300, 500, 400, { pointerId: 8 });
    assert.notDeepEqual(pose(), before);
    assert.deepEqual(seen, [7, 8]);
    canvas.pointer('pointerdown', 10, 10, { pointerId: 9 });
    assert.equal(canvas.style.touchAction, 'none');
    control.remove();
    control.remove();
    assert.equal(canvas.listenerCount, 0);
    assert.equal(canvas.captured.size, 0);
    assert.equal(canvas.style.touchAction, 'auto');
  }
});

test('two controls on one canvas: touch-action comes back with the last of them, in either order', () => {
  for (const first of [0, 1]) {
    const canvas = new FakeCanvas();
    canvas.style.touchAction = 'pan-y';
    const controls = [createMapControls(createCamera(), canvas.element, {}), createOrbit(createCamera(), canvas.element)];
    controls[first].remove();
    controls[first].remove();
    assert.equal(canvas.style.touchAction, 'none', 'the other still listens');
    controls[1 - first].remove();
    assert.equal(canvas.style.touchAction, 'pan-y');
    // Taken again afterwards, with what the element has by then.
    canvas.style.touchAction = 'manipulation';
    createOrbit(createCamera(), canvas.element).remove();
    assert.equal(canvas.style.touchAction, 'manipulation');
  }
});

test('flight: a refused pointer lock is swallowed, and the drag looks around', async () => {
  const canvas = new FakeCanvas();
  let asked = 0;
  Object.assign(canvas, {
    ownerDocument: { pointerLockElement: null },
    requestPointerLock: () => { asked++; return Promise.reject(new DOMException('refused', 'SecurityError')); },
  });
  const camera = createCamera();
  const flight = createFlight(camera, canvas.element, { ...still, pointerLock: true });
  flight.update(0);
  const before = [...camera.target];
  canvas.drag(100, 100, 200, 100);
  flight.update(0);
  // An unhandled rejection would fail this test once the microtasks have run.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked, 1);
  assert.notDeepEqual([...camera.target], before);
  flight.remove();
});

test('flight: a press while the pointer is locked is taken without an exception', () => {
  const canvas = new FakeCanvas();
  // Pointer Events: setPointerCapture throws while the node document has a locked element.
  canvas.setPointerCapture = () => { throw new DOMException('locked', 'InvalidStateError'); };
  Object.assign(canvas, { ownerDocument: { pointerLockElement: canvas, exitPointerLock: () => {} } });
  const flight = createFlight(createCamera(), canvas.element, { ...still, pointerLock: true });
  canvas.pointer('pointerdown', 100, 100);
  assert.equal(flight.update(0.016), true, 'held');
  canvas.pointer('pointerup', 100, 100);
  assert.equal(flight.update(0.016), false);
  flight.remove();
});

test('controls refuse bad options and arguments', () => {
  const camera = createCamera();
  assert.throws(() => createFlight(camera, null, { deadZone: 1 }), /deadZone/);
  assert.throws(() => createFlight(camera, null, { damping: -1 }), /damping/);
  assert.throws(() => createMapControls(camera, null, { minPitch: 0 }), /pitch limits/);
  assert.throws(() => createMapControls(camera, null, { minDistance: 5, maxDistance: 1 }), /distance limits/);
  assert.throws(() => createArcball(camera, null, { radius: 0 }), /radius/);
  assert.throws(() => (createArcball as (...a: unknown[]) => unknown)(3, null), /camera first/);
  assert.throws(() => (createMapControls as (...a: unknown[]) => unknown)(camera, {}), /element or null/);
});

test('controls refuse an option that is not a finite number, and name it', () => {
  const camera = createCamera();
  type Make = (c: Camera, e: null, o: Record<string, unknown>) => unknown;
  const cases: [Make, string[], string[]][] = [
    [createFlight as Make, ['yaw', 'pitch', 'moveSpeed', 'boost', 'turnSpeed', 'rollSpeed', 'lookSpeed', 'damping'], ['position']],
    [createMapControls as Make, ['yaw', 'pitch', 'distance', 'groundHeight', 'rotateSpeed', 'zoomSpeed', 'damping'], ['target']],
    [createArcball as Make, ['yaw', 'pitch', 'distance', 'zoomSpeed', 'radius', 'damping'], ['target']],
  ];
  for (const [make, numbers, points] of cases) {
    for (const name of numbers) {
      for (const bad of [NaN, Infinity, '1']) assert.throws(() => make(camera, null, { [name]: bad }), new RegExp(`${name} is `), `${make.name} ${name} ${bad}`);
    }
    for (const name of points) {
      for (const bad of [[NaN, 0, 0], [0, 0, Infinity], [1, 2]]) assert.throws(() => make(camera, null, { [name]: bad }), new RegExp(`${name} `), `${make.name} ${name}`);
    }
  }
  // A bound may be infinite, but not NaN.
  for (const name of ['minTarget', 'maxTarget']) assert.throws(() => createMapControls(camera, null, { [name]: [NaN, 0, 0] }), new RegExp(name));
  createMapControls(camera, null, { minTarget: [-Infinity, 0, -5], maxTarget: [5, 0, Infinity], maxDistance: Infinity });
});

test('flight, map and arcball update without allocating', async () => {
  await checkAllocationProbe(new URL('./controls-alloc-probe.ts', import.meta.url));
});
