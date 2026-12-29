// The transform gizmo (zorzajs/editing) on the fake devices. Every drag goes from the pixel of one known world point to
// the pixel of another, both projected from the camera's own numbers (editing-rig.ts), and the pose the engine resolves
// for the next frame must be the one those two points mean.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createGizmo, applyTransform, readTransform, type Gizmo, type GizmoChange, type GizmoHandle, type GizmoMode, type GizmoOptions, type GizmoSpace } from '../../src/scene/editing.ts';
import { addMany } from '../../src/scene/many.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';
import {
  add, axisAngle, basis, editingRig, gizmoLength, mul, ORTHOGRAPHIC, PERSPECTIVE, project, qmul, rotate, sub, unit, WHOLE,
  type Area, type CameraSpec, type EditingRig, type V,
} from './editing-rig.ts';

type Ctx = { after(fn: () => void): void };
async function open(t: Ctx): Promise<EditingRig> {
  const rig = await editingRig();
  t.after(rig.close);
  return rig;
}

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, what: string, eps = 2e-3): void => {
  for (let k = 0; k < expected.length; k++) {
    assert.ok(Math.abs(actual[k] - expected[k]) < eps, `${what}: [${Array.from(actual)}] is not [${Array.from(expected)}]`);
  }
};
/** Two quaternions that turn alike (q and -q are one rotation). */
const sameTurn = (actual: ArrayLike<number>, expected: ArrayLike<number>, what: string): void => {
  const sign = actual[0] * expected[0] + actual[1] * expected[1] + actual[2] * expected[2] + actual[3] * expected[3] < 0 ? -1 : 1;
  near(actual, Array.from(expected, (v) => v * sign), what);
};
const refuses = (fn: () => unknown, re: RegExp): void => assert.throws(fn, (e: unknown) => e instanceof EngineError && re.test(e.message));

/** The world pose the engine resolved: position and quaternion of the object's slot. */
function resolved(rig: EditingRig, o: Instance): { position: number[]; quaternion: number[]; scale: number[] } {
  rig.frame();
  const b = o.slot * 8, t = rig.scene.transforms;
  return {
    position: [t[b], t[b + 1], t[b + 2]], quaternion: [t[b + 4], t[b + 5], t[b + 6], t[b + 7]],
    scale: [o.scale.x, o.scale.y, o.scale.z],
  };
}

/** How the object hangs: each builds a fresh one and returns it. */
const PARENTS: Readonly<Record<string, (rig: EditingRig) => Instance>> = {
  none: (rig) => rig.scene.add('sbox', { position: [0.3, -0.2, 0.4], quaternion: axisAngle([1, 2, 3], 0.6) as unknown as [number, number, number, number] }),
  'turned instance parent': (rig) => {
    const parent = rig.scene.add('sbox', { position: [-0.5, 0.2, 0.1], quaternion: axisAngle([0, 1, 1], 1.1) as unknown as [number, number, number, number], scale: 1.5 });
    return rig.scene.add('sbox', { parent, position: [0.4, 0.1, -0.2], quaternion: axisAngle([1, 0, 0], 0.5) as unknown as [number, number, number, number] });
  },
  'mirrored, unequal instance parent': (rig) => {
    const parent = rig.scene.add('sbox', { position: [-0.5, 0.2, 0.1], quaternion: axisAngle([0, 1, 1], 1.1) as unknown as [number, number, number, number], scale: [-2, 1, 0.5] });
    return rig.scene.add('sbox', { parent, position: [0.3, 0.4, -0.2], quaternion: axisAngle([1, 0, 0], 0.5) as unknown as [number, number, number, number] });
  },
  'turned, scaled group': (rig) => {
    const group = rig.scene.createGroup({ position: [-0.5, 0.2, 0.1], rotation: [0.3, 0.7, -0.2], scale: 1.5 });
    const inner = rig.scene.createGroup({ parent: group, position: [0.1, 0.2, 0], rotation: [0, 0, 0.9] });
    const o = rig.scene.add('sbox', { position: [0.3, 0.1, -0.2], quaternion: axisAngle([1, 0, 0], 0.5) as unknown as [number, number, number, number] });
    inner.add(o);
    return o;
  },
};

interface Drag { gizmo: Gizmo; ended: GizmoChange[]; cancelled: GizmoChange[]; started: number }

function make(rig: EditingRig, spec: CameraSpec, options: Partial<GizmoOptions> = {}): Drag {
  const log: Drag = { gizmo: null as unknown as Gizmo, ended: [], cancelled: [], started: 0 };
  log.gizmo = createGizmo(rig.scene, {
    camera: rig.camera(spec), canvas: rig.canvas, keyTarget: rig.keys,
    onStart: () => { log.started++; }, onEnd: (c) => log.ended.push(c), onCancel: (c) => log.cancelled.push(c), ...options,
  });
  return log;
}

/** Presses on the pixel of `from`, moves to the pixel of `to` and releases; asserts the handle met. */
function drag(rig: EditingRig, d: Drag, spec: CameraSpec, area: Area, from: V, to: V, handle: GizmoHandle): void {
  const a = project(spec, area, from), b = project(spec, area, to);
  rig.canvas.send('pointerdown', ...a);
  assert.equal(d.gizmo.handle, handle, `met at ${a}`);
  assert.ok(d.gizmo.dragging);
  rig.canvas.send('pointermove', (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  rig.canvas.send('pointermove', ...b);
  rig.canvas.send('pointerup', ...b);
  assert.ok(!d.gizmo.dragging);
}

const AXES: readonly V[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
/** The next two axes after i, as the handles and rings are built. */
const others = (i: number): [number, number] => [(i + 1) % 3, (i + 2) % 3];

interface Case { spec: CameraSpec; area: Area; view?: { x: number; y: number; width: number; height: number } }
const CASES: Readonly<Record<string, Case>> = {
  perspective: { spec: PERSPECTIVE, area: WHOLE },
  orthographic: { spec: ORTHOGRAPHIC, area: WHOLE },
  // The right half of a split screen, in output pixels of a canvas at device pixel ratio 2.
  'split view': { spec: PERSPECTIVE, area: { x: 400, y: 0, width: 400, height: 600 }, view: { x: 800, y: 0, width: 800, height: 1200 } },
};

for (const [cameraName, c] of Object.entries(CASES)) {
  for (const [parentName, build] of Object.entries(PARENTS)) {
    for (const space of ['world', 'local'] as GizmoSpace[]) {
      test(`translate: ${cameraName}, ${parentName}, ${space} axes`, async (t) => {
        const rig = await open(t);
        const o = build(rig);
        const d = make(rig, c.spec, { space, view: c.view });
        d.gizmo.attach(o);
        const frame = (): V[] => {
          const q = resolved(rig, o).quaternion;
          return space === 'local' ? AXES.map((a) => rotate(q, a)) : AXES.slice();
        };
        const names: GizmoHandle[] = ['x', 'y', 'z'];
        for (let i = 0; i < 3; i++) {
          const start = resolved(rig, o), o0 = start.position as V, L = gizmoLength(c.spec, c.area, o0), axes = frame();
          const grab = add(o0, mul(axes[i], L * 0.85)), move = mul(axes[i], 0.4);
          drag(rig, d, c.spec, c.area, grab, add(grab, move), names[i]);
          const end = resolved(rig, o);
          near(end.position, add(o0, move), `axis ${names[i]}`);
          sameTurn(end.quaternion, start.quaternion, 'translation keeps the rotation');
          near(end.scale, start.scale, 'translation keeps the scale');
        }
        const planes: GizmoHandle[] = ['yz', 'zx', 'xy'];
        for (let i = 0; i < 3; i++) {
          const o0 = resolved(rig, o).position as V, L = gizmoLength(c.spec, c.area, o0), axes = frame();
          const [j, k] = others(i);
          const normal = axes[i], view = c.spec.projection === 'orthographic' ? basis(c.spec).f : unit(sub(o0, c.spec.eye));
          if (Math.abs(normal[0] * view[0] + normal[1] * view[1] + normal[2] * view[2]) < 0.2) continue;
          const grab = add(o0, add(mul(axes[j], L * 0.45), mul(axes[k], L * 0.4)));
          const move = add(mul(axes[j], 0.3), mul(axes[k], -0.25));
          drag(rig, d, c.spec, c.area, grab, add(grab, move), planes[i]);
          near(resolved(rig, o).position, add(o0, move), `plane ${planes[i]}`);
        }
        const o0 = resolved(rig, o).position as V, { r, u } = basis(c.spec), move = add(mul(r, 0.4), mul(u, -0.3));
        drag(rig, d, c.spec, c.area, o0, add(o0, move), 'free');
        near(resolved(rig, o).position, add(o0, move), 'free: in the screen plane');
        assert.equal(d.started, d.ended.length);
        assert.equal(d.cancelled.length, 0);
      });

      test(`rotate: ${cameraName}, ${parentName}, ${space} axes`, async (t) => {
        const rig = await open(t);
        const o = build(rig);
        const d = make(rig, c.spec, { space, view: c.view, mode: 'rotate' });
        d.gizmo.attach(o);
        const names: GizmoHandle[] = ['x', 'y', 'z'];
        for (let i = 0; i < 3; i++) {
          const start = resolved(rig, o), o0 = start.position as V, L = gizmoLength(c.spec, c.area, o0);
          const axes = space === 'local' ? AXES.map((a) => rotate(start.quaternion, a)) : AXES.slice();
          const [j, k] = others(i);
          const ringPoint = (a: number): V => add(o0, mul(add(mul(axes[j], Math.cos(a)), mul(axes[k], Math.sin(a))), L));
          const view = c.spec.projection === 'orthographic' ? basis(c.spec).f : unit(sub(o0, c.spec.eye));
          // A ring seen nearly edge on is dragged along its tangent (tested below).
          if (Math.abs(axes[i][0] * view[0] + axes[i][1] * view[1] + axes[i][2] * view[2]) < 0.3) continue;
          // A point of this ring that no other ring passes near on the screen.
          let a0 = 0;
          for (; a0 < 6.3; a0 += 0.17) {
            rig.canvas.send('pointerdown', ...project(c.spec, c.area, ringPoint(a0)));
            const met = d.gizmo.handle;
            const dragging = d.gizmo.dragging;
            if (dragging) d.gizmo.cancel();
            if (met === names[i] && dragging) break;
          }
          assert.ok(a0 < 6.3, `ring ${names[i]} can be met`);
          d.cancelled.length = 0;
          d.started = d.ended.length;
          drag(rig, d, c.spec, c.area, ringPoint(a0), ringPoint(a0 + 0.8), names[i]);
          const end = resolved(rig, o);
          sameTurn(end.quaternion, qmul(axisAngle(axes[i], 0.8), start.quaternion), `ring ${names[i]}`);
          near(end.position, o0, 'a turn keeps the position');
          near(end.scale, start.scale, 'a turn keeps the scale');
        }
        // The outer ring turns about the line of sight, counter-clockwise on the screen with the pointer.
        {
          const start = resolved(rig, o), o0 = start.position as V, L = gizmoLength(c.spec, c.area, o0), { r, u } = basis(c.spec);
          const view = c.spec.projection === 'orthographic' ? basis(c.spec).f : unit(sub(o0, c.spec.eye));
          // Aimed in screen pixels: the ring is a circle of 1.25 gizmo lengths, turned by 1 radian there.
          const centre = project(c.spec, c.area, o0), rim = project(c.spec, c.area, add(o0, mul(r, 1.25 * L)));
          const radius = Math.hypot(rim[0] - centre[0], rim[1] - centre[1]);
          const at = (a: number): [number, number] => [centre[0] + radius * Math.cos(a), centre[1] - radius * Math.sin(a)];
          void u;
          rig.canvas.send('pointerdown', ...at(1.9));
          assert.equal(d.gizmo.handle, 'screen');
          rig.canvas.send('pointermove', ...at(2.4));
          rig.canvas.send('pointerup', ...at(2.9));
          sameTurn(resolved(rig, o).quaternion, qmul(axisAngle(mul(view, -1), 1), start.quaternion), 'screen ring');
        }
        // Inside the rings, a drag to the right by one gizmo length turns one radian about the screen's up.
        {
          const start = resolved(rig, o), o0 = start.position as V, { u, r } = basis(c.spec);
          const centre = project(c.spec, c.area, o0);
          let from: [number, number] | null = null;
          for (let a = 0.3; a < 6.5 && from === null; a += 0.2) {
            const p: [number, number] = [centre[0] + 45 * Math.cos(a), centre[1] + 45 * Math.sin(a)];
            rig.canvas.send('pointerdown', ...p);
            if ((d.gizmo.handle as GizmoHandle | null) === 'free' && d.gizmo.dragging) from = p;
            d.gizmo.cancel();
          }
          assert.ok(from, 'inside the rings can be met');
          // Local rings turn with the object, so a second press needs its own free spot.
          const spot = (): [number, number] => {
            for (let a = 0.3; a < 6.5; a += 0.2) {
              const p: [number, number] = [centre[0] + 45 * Math.cos(a), centre[1] + 45 * Math.sin(a)];
              rig.canvas.send('pointerdown', ...p);
              const free = d.gizmo.handle === 'free' && d.gizmo.dragging;
              d.gizmo.cancel();
              if (free) return p;
            }
            return assert.fail('inside the rings can be met');
          };
          rig.canvas.send('pointerdown', ...from);
          rig.canvas.send('pointermove', from[0] + 90, from[1]);
          rig.canvas.send('pointerup', from[0] + 90, from[1]);
          sameTurn(resolved(rig, o).quaternion, qmul(axisAngle(u, 1), start.quaternion), 'free turn, rightward');
          const mid = resolved(rig, o).quaternion;
          const second = spot();
          rig.canvas.send('pointerdown', ...second);
          rig.canvas.send('pointerup', second[0], second[1] - 45);
          sameTurn(resolved(rig, o).quaternion, qmul(axisAngle(r, -0.5), mid), 'free turn, upward');
        }
      });
    }

    test(`scale: ${cameraName}, ${parentName}`, async (t) => {
      const rig = await open(t);
      const o = build(rig);
      const d = make(rig, c.spec, { view: c.view, mode: 'scale' });
      d.gizmo.attach(o);
      const names: GizmoHandle[] = ['x', 'y', 'z'];
      const local = (): number[] => [o.scale.x, o.scale.y, o.scale.z];
      // A grouped object is scaled through its node.
      const scaleOf = (): number[] => {
        const node = (o as { _linked: { scale: { x: number; y: number; z: number } } | null })._linked;
        return node ? [node.scale.x, node.scale.y, node.scale.z] : local();
      };
      for (let i = 0; i < 3; i++) {
        const start = resolved(rig, o), o0 = start.position as V, L = gizmoLength(c.spec, c.area, o0);
        const axis = rotate(start.quaternion, AXES[i]), before = scaleOf();
        const view = c.spec.projection === 'orthographic' ? basis(c.spec).f : unit(sub(o0, c.spec.eye));
        if (Math.abs(axis[0] * view[0] + axis[1] * view[1] + axis[2] * view[2]) > 0.95) continue;
        const grab = add(o0, mul(axis, L * 0.85));
        drag(rig, d, c.spec, c.area, grab, add(grab, mul(axis, L * 0.5)), names[i]);
        near(scaleOf(), before.map((v, k) => (k === i ? v * 1.5 : v)), `scale ${names[i]}`);
        near(resolved(rig, o).position, o0, 'scaling keeps the position');
      }
      const planes: GizmoHandle[] = ['yz', 'zx', 'xy'];
      for (let i = 0; i < 3; i++) {
        const start = resolved(rig, o), o0 = start.position as V, L = gizmoLength(c.spec, c.area, o0), before = scaleOf();
        const [j, k] = others(i);
        const view = c.spec.projection === 'orthographic' ? basis(c.spec).f : unit(sub(o0, c.spec.eye));
        const n = rotate(start.quaternion, AXES[i]);
        if (Math.abs(n[0] * view[0] + n[1] * view[1] + n[2] * view[2]) < 0.2) continue;
        const arm = add(mul(rotate(start.quaternion, AXES[j]), L * 0.42), mul(rotate(start.quaternion, AXES[k]), L * 0.42));
        drag(rig, d, c.spec, c.area, add(o0, arm), add(o0, mul(arm, 1.5)), planes[i]);
        near(scaleOf(), before.map((v, m) => (m === i ? v : v * 1.5)), `scale ${planes[i]}`);
      }
      const before = scaleOf(), o0 = resolved(rig, o).position as V, p = project(c.spec, c.area, o0);
      rig.canvas.send('pointerdown', ...p);
      assert.equal(d.gizmo.handle, 'uniform');
      rig.canvas.send('pointermove', p[0] + 30, p[1] - 15);
      rig.canvas.send('pointerup', p[0] + 30, p[1] - 15);
      near(scaleOf(), before.map((v) => v * 1.5), 'uniform');
    });
  }
}

test('groups, linked objects, block instances and plain meshes are moved and scaled as they can hold it', async (t) => {
  const rig = await open(t);
  const d = make(rig, PERSPECTIVE);
  const parent = rig.scene.createGroup({ position: [0, -1, 0], rotation: [0, Math.PI / 2, 0], scale: 2 });
  const group = rig.scene.createGroup({ parent, position: [0.5, 0.5, 0] });
  const child = rig.scene.add('box');
  group.add(child);
  d.gizmo.attach(group);
  // The group's origin: the parent turns +x to -z and doubles.
  const o0: V = [0, 0, -1], L = gizmoLength(PERSPECTIVE, WHOLE, o0);
  const grab = add(o0, [L * 0.85, 0, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, grab, add(grab, [0.6, 0, 0]), 'x');
  near([group.position.x, group.position.y, group.position.z], [0.5, 0.5, 0.3], 'in the parent\'s space: world +x is its +z, halved');
  near(resolved(rig, child).position, [0.6, 0, -1], 'the child follows');
  d.gizmo.mode = 'scale';
  const at: V = [0.6, 0, -1], p = project(PERSPECTIVE, WHOLE, at);
  const along = add(at, mul(rotate(axisAngle([0, 1, 0], Math.PI / 2), [1, 0, 0]), gizmoLength(PERSPECTIVE, WHOLE, at) * 0.85));
  rig.canvas.send('pointerdown', ...project(PERSPECTIVE, WHOLE, along));
  assert.equal(d.gizmo.handle, null, 'a group with children has no per-axis scale handle');
  rig.canvas.send('pointerdown', ...p);
  rig.canvas.send('pointerup', p[0] + 90, p[1]);
  near([group.scale.x, group.scale.y, group.scale.z], [2, 2, 2], 'uniform');

  // An object linked into a group moves through its node, whichever was attached.
  d.gizmo.mode = 'translate';
  d.gizmo.attach(child);
  assert.ok(d.gizmo.object === child);

  const block = addMany(rig.scene, 'box', 3);
  block.transforms.set([2, 0, 0, 0.5, 0, 0, 0, 1], 8);
  block.changed();
  d.gizmo.attach({ block, index: 1 });
  const b0: V = [2, 0, 0];
  const g = add(b0, [0, gizmoLength(PERSPECTIVE, WHOLE, b0) * 0.85, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, g, add(g, [0, 0.7, 0]), 'y');
  near(Array.from(block.transforms.subarray(8, 16)), [2, 0.7, 0, 0.5, 0, 0, 0, 1], 'the instance, its scale and turn kept');
  near(Array.from(block.transforms.subarray(0, 8)), [0, 0, 0, 1, 0, 0, 0, 1], 'its neighbour stays');

  const plain = rig.scene.add('plain', { position: [1, 1, 1] });
  d.gizmo.mode = 'scale';
  d.gizmo.attach(plain);
  const q = project(PERSPECTIVE, WHOLE, [1, 1, 1]);
  rig.canvas.send('pointerdown', ...project(PERSPECTIVE, WHOLE, add([1, 1, 1], [gizmoLength(PERSPECTIVE, WHOLE, [1, 1, 1]) * 0.85, 0, 0])));
  assert.equal(d.gizmo.handle, null, 'a mesh without stretch has one factor');
  rig.canvas.send('pointerdown', ...q);
  rig.canvas.send('pointerup', q[0] + 90, q[1]);
  near([plain.scale.x, plain.scale.y, plain.scale.z], [2, 2, 2], 'uniform only');
});

test('a ring seen edge on is turned by dragging along it', async (t) => {
  const rig = await open(t);
  // Looking along -z: the x and y rings are lines on the screen.
  const spec: CameraSpec = { eye: [0, 0, 6], target: [0, 0, 0], projection: 'orthographic', fovY: 0, height: 5 };
  const d = make(rig, spec, { mode: 'rotate' });
  const o = rig.scene.add('sbox');
  d.gizmo.attach(o);
  const L = gizmoLength(spec, WHOLE, [0, 0, 0]);
  // The y ring runs left to right; near its middle it comes toward the eye, moving toward +x as the turn about +y grows.
  const from = project(spec, WHOLE, [L * 0.4, 0, L]);
  rig.canvas.send('pointerdown', ...from);
  assert.equal(d.gizmo.handle, 'y');
  rig.canvas.send('pointerup', from[0] + 45, from[1]);
  sameTurn(resolved(rig, o).quaternion, axisAngle([0, 1, 0], 0.5), 'half a gizmo length, half a radian');
});

test('a turn past half a circle keeps adding', async (t) => {
  const rig = await open(t);
  const spec: CameraSpec = { eye: [0, 0, 6], target: [0, 0, 0], projection: 'orthographic', fovY: 0, height: 5 };
  const d = make(rig, spec, { mode: 'rotate', snap: { rotate: Math.PI / 4 } });
  const o = rig.scene.add('sbox');
  d.gizmo.attach(o);
  const L = gizmoLength(spec, WHOLE, [0, 0, 0]);
  const at = (a: number) => project(spec, WHOLE, [L * Math.cos(a), L * Math.sin(a), 0]);
  rig.canvas.send('pointerdown', ...at(0.5));
  assert.equal(d.gizmo.handle, 'z');
  for (let a = 0.5; a <= 0.5 + 4.71; a += 0.4) rig.canvas.send('pointermove', ...at(a));
  rig.canvas.send('pointerup', ...at(0.5 + 4.71));
  // 4.71 rad snaps to six eighth turns.
  sameTurn(resolved(rig, o).quaternion, axisAngle([0, 0, 1], 1.5 * Math.PI), '270 degrees');
});

test('snapping moves in steps from where the drag began, along the gizmo\'s axes', async (t) => {
  const rig = await open(t);
  const d = make(rig, PERSPECTIVE, { snap: { translate: 0.5, scale: 0.25 } });
  const o = rig.scene.add('sbox', { position: [0.13, 0, 0] });
  d.gizmo.attach(o);
  const o0: V = [0.13, 0, 0], L = gizmoLength(PERSPECTIVE, WHOLE, o0), grab = add(o0, [L * 0.85, 0, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, grab, add(grab, [0.7, 0, 0]), 'x');
  near(resolved(rig, o).position, [0.63, 0, 0], '0.7 is one step of 0.5');
  const at = resolved(rig, o).position as V, plane = add(at, mul([0.45, 0.4, 0], gizmoLength(PERSPECTIVE, WHOLE, at)));
  drag(rig, d, PERSPECTIVE, WHOLE, plane, add(plane, [0.8, -0.2, 0]), 'xy');
  near(resolved(rig, o).position, add(at, [1, 0, 0]), '0.8 rounds to 1, -0.2 to 0');
  d.gizmo.mode = 'scale';
  const s = resolved(rig, o).position as V, g = add(s, [gizmoLength(PERSPECTIVE, WHOLE, s) * 0.85, 0, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, g, add(g, [gizmoLength(PERSPECTIVE, WHOLE, s) * 0.6, 0, 0]), 'x');
  near([o.scale.x, o.scale.y, o.scale.z], [1.5, 1, 1], '1.6 snaps to 1.5');
  d.gizmo.snap = {};
});

test('Escape, pointercancel, lost capture, blur and cancel() put the start pose back, once, and the angles stay readable', async (t) => {
  const rig = await open(t);
  const d = make(rig, PERSPECTIVE, { mode: 'rotate' });
  const o = rig.scene.add('sbox', { position: [0.2, 0, 0], rotation: [0.1, 0.2, 0.3] });
  d.gizmo.attach(o);
  const o0: V = [0.2, 0, 0], p = project(PERSPECTIVE, WHOLE, o0);
  const before = resolved(rig, o);
  const press = (): void => {
    for (let a = 0.3; a < 6.5; a += 0.2) {
      rig.canvas.send('pointerdown', p[0] + 45 * Math.cos(a), p[1] + 45 * Math.sin(a));
      if (d.gizmo.dragging) return;
    }
    assert.fail('nothing met');
  };
  const ways: (() => void)[] = [
    () => { rig.keys.dispatch('keydown', { key: 'Escape' }); },
    () => { rig.canvas.send('pointercancel', p[0], p[1]); },
    () => { rig.canvas.send('lostpointercapture', p[0], p[1]); },
    () => { rig.keys.dispatch('blur'); },
    () => { d.gizmo.cancel(); },
  ];
  for (const [i, way] of ways.entries()) {
    press();
    rig.canvas.send('pointermove', p[0] + 100, p[1] + 20);
    const turned = [o.quaternion.x, o.quaternion.y, o.quaternion.z].reduce((sum, v, k) => sum + Math.abs(v - before.quaternion[k]), 0);
    assert.ok(turned > 0.01, 'it moved');
    way();
    way();
    rig.canvas.send('pointermove', p[0] + 150, p[1]);
    rig.canvas.send('pointerup', p[0] + 150, p[1]);
    assert.equal(d.cancelled.length, i + 1);
    assert.equal(d.ended.length, 0);
    assert.equal(rig.canvas.captured.size, 0);
    const now = resolved(rig, o);
    assert.deepEqual(now.quaternion, before.quaternion, 'the stored numbers, exactly');
    near([o.rotation.x, o.rotation.y, o.rotation.z], [0.1, 0.2, 0.3], 'angles', 1e-6);
    const c = d.cancelled[i];
    assert.deepEqual(c.after.quaternion, c.before.quaternion);
    assert.equal(c.changed, false);
  }
});

test('a finished drag gives one before and after, and undo and redo restore the pose', async (t) => {
  const rig = await open(t);
  const seen: number[] = [];
  const d = make(rig, PERSPECTIVE, { onChange: (c) => seen.push(c.after.position[0]) });
  const parent = rig.scene.add('sbox', { quaternion: axisAngle([0, 1, 0], 1) as unknown as [number, number, number, number], scale: [-1, 2, 1] });
  const o = rig.scene.add('sbox', { parent, position: [0.3, 0.1, 0] });
  d.gizmo.attach(o);
  const start = resolved(rig, o), o0 = start.position as V, grab = add(o0, [gizmoLength(PERSPECTIVE, WHOLE, o0) * 0.85, 0, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, grab, add(grab, [0.5, 0, 0]), 'x');
  assert.equal(d.ended.length, 1);
  assert.equal(seen.length, 2, 'one call per move that changed the pose');
  const change = d.ended[0];
  assert.ok(change.object === o);
  assert.equal(change.mode, 'translate');
  assert.equal(change.handle, 'x');
  assert.ok(change.changed);
  near(change.before.position, [0.3, 0.1, 0], 'before, local', 1e-6);
  near(change.after.position, [o.position.x, o.position.y, o.position.z], 'after, local', 1e-6);
  const moved = resolved(rig, o).position;
  applyTransform(rig.scene, change.object, change.before);
  near(resolved(rig, o).position, o0, 'undo');
  applyTransform(rig.scene, change.object, change.after);
  near(resolved(rig, o).position, moved, 'redo');
  near(readTransform(rig.scene, o).position, change.after.position, 'read', 1e-6);
  // A second drag has its own record; the first is not rewritten.
  const at = resolved(rig, o).position as V, g = add(at, [0, gizmoLength(PERSPECTIVE, WHOLE, at) * 0.85, 0]);
  drag(rig, d, PERSPECTIVE, WHOLE, g, add(g, [0, 0.2, 0]), 'y');
  assert.deepEqual(d.ended[0], change, 'kept');
  assert.notEqual(d.ended[0], d.ended[1]);
});

test('a press outside the view, off the handles or with another button is left alone', async (t) => {
  const rig = await open(t);
  const view = { x: 800, y: 0, width: 800, height: 1200 }, area = CASES['split view'].area;
  const d = make(rig, PERSPECTIVE, { view });
  d.gizmo.attach(rig.scene.add('sbox'));
  const claim = (x: number, y: number, button = 0): boolean => d.gizmo.claimPointer({ clientX: x + 10, clientY: y + 20, button, pointerId: 3, pointerType: 'mouse', preventDefault() {} } as unknown as PointerEvent);
  const centre = project(PERSPECTIVE, area, [0, 0, 0]);
  assert.equal(claim(centre[0] - 400, centre[1]), false, 'the same place in the other half');
  assert.equal(claim(centre[0] + 180, centre[1] + 180), false, 'off the handles');
  assert.equal(claim(centre[0], centre[1], 2), false, 'the second button');
  assert.equal(claim(...centre), true);
  d.gizmo.cancel();
  // Touch reaches further than a mouse.
  const L = gizmoLength(PERSPECTIVE, area, [0, 0, 0]), tip = project(PERSPECTIVE, area, [L * 0.65, 0, 0]);
  // Eleven pixels square to the axis on the screen.
  const along = Math.hypot(tip[0] - centre[0], tip[1] - centre[1]);
  const off: [number, number] = [tip[0] - ((tip[1] - centre[1]) / along) * 11, tip[1] + ((tip[0] - centre[0]) / along) * 11];
  rig.canvas.send('pointerdown', ...off);
  assert.equal(d.gizmo.dragging, false);
  rig.canvas.send('pointerdown', ...off, { pointerType: 'touch' });
  assert.equal(d.gizmo.dragging, true);
  d.gizmo.cancel();
});

test('claimPointer keeps the orbit still in either listener order, and a press off the gizmo still orbits', async (t) => {
  for (const gizmoFirst of [true, false]) {
    const rig = await open(t);
    const camera = rig.camera(PERSPECTIVE);
    let gizmo: Gizmo | null = null;
    const claim = (e: PointerEvent): boolean => gizmo!.claimPointer(e);
    const build = (): void => { gizmo = createGizmo(rig.scene, { camera, canvas: rig.canvas, keyTarget: rig.keys }); };
    if (gizmoFirst) build();
    const orbit = createOrbit(camera, rig.canvas.element, { claimPointer: claim });
    if (!gizmoFirst) build();
    orbit.update(1 / 60);
    gizmo!.attach(rig.scene.add('sbox'));
    const L = gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]);
    const tip = project(PERSPECTIVE, WHOLE, [0, L * 0.85, 0]);
    const eye = Array.from(camera.position);
    rig.canvas.send('pointerdown', ...tip, { offsetX: tip[0], offsetY: tip[1] });
    assert.ok(gizmo!.dragging);
    rig.canvas.send('pointermove', tip[0] + 60, tip[1] - 40, { movementX: 60, movementY: -40, buttons: 1 });
    rig.canvas.send('pointerup', tip[0] + 60, tip[1] - 40);
    orbit.update(1 / 60);
    near(camera.position, eye, `the camera held still (gizmo first: ${gizmoFirst})`, 1e-4);
    rig.canvas.send('pointerdown', 700, 100);
    rig.canvas.send('pointermove', 600, 160, { movementX: -100, movementY: 60, buttons: 1 });
    rig.canvas.send('pointerup', 600, 160);
    orbit.update(1 / 60);
    assert.ok(Math.abs(camera.position[0] - eye[0]) > 0.1, 'a press off the handles orbits');
  }
});

test('a scaled canvas drags as a plain one, pressed on the canvas or on a child of the element', async (t) => {
  const moved = async (scale: number, on: Record<string, unknown>): Promise<number[]> => {
    const rig = await open(t);
    rig.canvas.scale = scale;
    const d = make(rig, PERSPECTIVE);
    const o = rig.scene.add('sbox');
    d.gizmo.attach(o);
    const L = gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]);
    const from = project(PERSPECTIVE, WHOLE, [0, L * 0.85, 0]), to = project(PERSPECTIVE, WHOLE, [0, L * 1.6, 0]);
    rig.canvas.send('pointerdown', ...from, on);
    assert.ok(d.gizmo.dragging, `met at scale ${scale}`);
    rig.canvas.send('pointermove', ...to, on);
    rig.canvas.send('pointerup', ...to, on);
    return [o.position.x, o.position.y, o.position.z];
  };
  const plain = await moved(1, {});
  assert.ok(plain[1] > 0.1);
  // A child's offsetX counts from its own corner, so it says nothing of the canvas.
  for (const on of [{}, { target: {}, offsetX: 1, offsetY: 1 }]) near(await moved(0.5, on), plain, 'moved', 1e-9);
});

test('constant size on the screen: the handles follow the object and the camera, and rest without uploads', async (t) => {
  for (const spec of [PERSPECTIVE, ORTHOGRAPHIC]) {
    const rig = await open(t);
    const camera = rig.camera(spec);
    const sets: { world: Float32Array; visible: boolean; alive: boolean; setWorld(m: ArrayLike<number>): void }[] = [];
    let writes = 0;
    const createLines = rig.scene.createLines.bind(rig.scene);
    rig.scene.createLines = (desc, options) => {
      const set = createLines(desc, options);
      const setWorld = set.setWorld.bind(set);
      set.setWorld = (m) => { writes++; setWorld(m); };
      sets.push(set);
      return set;
    };
    const gizmo = createGizmo(rig.scene, { camera, canvas: rig.canvas, keyTarget: null, size: 120 });
    const o = rig.scene.add('sbox');
    gizmo.update();
    assert.equal(sets.filter((s) => s.visible).length, 0, 'nothing attached, nothing drawn');
    gizmo.attach(o);
    const shown = () => sets.filter((s) => s.visible);
    assert.equal(shown().length, 7, 'three axes, three planes, the centre');
    for (const distance of [1, 2.5]) {
      o.position.set(-distance, 0, -distance * 1.5);
      gizmo.update();
      const at: V = [-distance, 0, -distance * 1.5], L = gizmoLength(spec, WHOLE, at, 120);
      for (const s of shown()) {
        near([s.world[12], s.world[13], s.world[14]], at, 'at the object');
        near([Math.hypot(s.world[0], s.world[1], s.world[2])], [L], 'one gizmo length', L * 1e-4);
      }
    }
    const n = writes;
    gizmo.update();
    gizmo.update();
    assert.equal(writes, n, 'at rest');
    // Behind the camera: nothing to draw or to meet.
    o.position.set(...add(spec.eye, mul(sub(spec.eye, spec.target), 1)));
    gizmo.update();
    assert.equal(shown().length, 0);
  }
});

test('the view is read at every use: a resize moves the handles the pointer meets, and ends no drag', async (t) => {
  const rig = await open(t);
  const d = make(rig, PERSPECTIVE);
  d.gizmo.attach(rig.scene.add('sbox'));
  rig.canvas.clientWidth = 400; rig.canvas.clientHeight = 500; rig.canvas.width = 400; rig.canvas.height = 500;
  const area = { x: 0, y: 0, width: 400, height: 500 }, L = gizmoLength(PERSPECTIVE, area, [0, 0, 0]);
  const tip = project(PERSPECTIVE, area, [L * 0.85, 0, 0]), to = project(PERSPECTIVE, area, [L * 0.85 + 0.4, 0, 0]);
  rig.canvas.send('pointerdown', ...tip);
  assert.equal(d.gizmo.handle, 'x');
  rig.canvas.send('pointerup', ...to);
  near(d.ended[0].after.position, [0.4, 0, 0], 'at the new size');
});

const memory = (rig: EditingRig): number[] => {
  const s = rig.engine.stats;
  return [s.bufferBytes, s.textureBytes, s.targetBytes];
};

test('a change of the gizmo, a removed object and remove() end a drag once; remove twice leaves nothing', async (t) => {
  const rig = await open(t);
  rig.frame();
  const unused = memory(rig);
  const d = make(rig, PERSPECTIVE);
  const press = (o: V): void => {
    const L = gizmoLength(PERSPECTIVE, WHOLE, o), tip = project(PERSPECTIVE, WHOLE, add(o, [L * 0.85, 0, 0]));
    rig.canvas.send('pointerdown', ...tip);
    assert.ok(d.gizmo.dragging);
    rig.canvas.send('pointermove', tip[0] + 30, tip[1]);
  };
  const o = rig.scene.add('sbox');
  d.gizmo.attach(o);
  const changes: (() => void)[] = [
    () => { d.gizmo.mode = 'rotate'; d.gizmo.mode = 'translate'; },
    () => { d.gizmo.space = 'local'; d.gizmo.space = 'world'; },
    () => { d.gizmo.camera = rig.camera(PERSPECTIVE); },
    () => { d.gizmo.view = { x: 0, y: 0, width: 1600, height: 1200 }; d.gizmo.view = null; },
    () => { d.gizmo.attach(o); },
    () => { d.gizmo.detach(); d.gizmo.attach(o); },
  ];
  for (const [i, change] of changes.entries()) {
    press([0, 0, 0]);
    change();
    assert.equal(d.cancelled.length, i + 1);
    assert.deepEqual(resolved(rig, o).position, [0, 0, 0], 'restored');
  }
  press([0, 0, 0]);
  o.remove();
  d.gizmo.update();
  assert.ok(d.gizmo.object === null);
  assert.equal(d.gizmo.dragging, false);
  assert.equal(d.cancelled.length, changes.length + 1);
  assert.equal(d.started, d.cancelled.length);

  const other = rig.scene.add('sbox');
  d.gizmo.attach(other);
  press([0, 0, 0]);
  rig.frame();
  assert.ok(memory(rig)[0] > unused[0], 'the handles hold GPU buffers');
  const before = rig.scene.internal.lines!.sets.length;
  assert.ok(before > 0);
  d.gizmo.remove();
  d.gizmo.remove();
  assert.equal(d.cancelled.length, changes.length + 2);
  assert.equal(rig.canvas.listenerCount, 0);
  assert.equal(rig.keys.listenerCount, 0);
  assert.equal(rig.canvas.captured.size, 0);
  assert.equal(rig.scene.internal.lines!.sets.length, 0, 'every line set freed');
  assert.equal(d.gizmo.alive, false);
  rig.frame();
  // The two instances added since weigh nothing new: instance storage is sized ahead.
  assert.deepEqual(memory(rig), unused, 'every GPU buffer freed');
  refuses(() => d.gizmo.attach(other), /removed/);
});

test('bad input is refused with what is wrong', async (t) => {
  const rig = await open(t);
  const camera = rig.camera(PERSPECTIVE);
  const make = (more: Partial<GizmoOptions>) => createGizmo(rig.scene, { camera, canvas: rig.canvas, keyTarget: null, ...more });
  refuses(() => make({ size: 0 }), /size/);
  refuses(() => make({ width: Number.NaN }), /width/);
  refuses(() => make({ mode: 'bend' as GizmoMode }), /mode/);
  refuses(() => make({ space: 'screen' as GizmoSpace }), /space/);
  refuses(() => make({ visibility: 0 }), /visibility/);
  refuses(() => make({ camera: {} as never }), /camera/);
  assert.equal(rig.canvas.listenerCount, 0, 'a refused gizmo listens to nothing');
  const gizmo = make({});
  refuses(() => gizmo.attach({} as never), /expected an object/);
  const gone = rig.scene.add('box');
  gone.remove();
  refuses(() => gizmo.attach(gone), /removed/);
  const block = addMany(rig.scene, 'box', 2);
  refuses(() => gizmo.attach({ block, index: 2 }), /not in the block/);
});

test('update at rest and during a drag allocates nothing', async () => {
  const result = await runProbe([...COMPILE_FLAGS, fileURLToPath(new URL('./gizmo-alloc-probe.ts', import.meta.url))]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

// An axis running away from the eye ends at a vanishing point on the screen. The line of a ray beyond it still comes
// closest to the axis somewhere, but behind the camera, where the pointer says nothing.
for (const handle of ['z', 'scale z'] as const) {
  test(`a drag of ${handle} past the axis's vanishing point leaves the object in front of the camera`, async (t) => {
    const rig = await open(t);
    const spec: CameraSpec = { eye: [0, 1.5, 6], target: [0, 1.5, 0], projection: 'perspective', fovY: 0.8, height: 0 };
    const box = rig.scene.add('sbox', { position: [1, 0, 0] });
    rig.frame();
    const d = make(rig, spec, { mode: handle === 'z' ? 'translate' : 'scale' });
    d.gizmo.attach(box);
    d.gizmo.update();
    const l = gizmoLength(spec, WHOLE, [1, 0, 0]);
    const from = project(spec, WHOLE, [1, 0, l * 0.7]);
    rig.canvas.send('pointerdown', ...from);
    assert.equal(d.gizmo.handle, 'z');
    // The axis along z from (1, 0, 0) vanishes at the middle of the view; go there and on past it.
    const at = (s: number): [number, number] => [from[0] + (400 - from[0]) * s, from[1] + (300 - from[1]) * s];
    for (const s of [0.5, 0.9, 0.98, 1.02, 1.05, 1.1, 1.5]) {
      rig.canvas.send('pointermove', ...at(s), { buttons: 1 });
      // Away from the eye at z = 6 the pointer runs toward -z and grows without bound; it never turns round.
      assert.ok(box.position.z <= 0 && box.position.z > -1e4, `at ${s}: z ${box.position.z}`);
      assert.ok(box.scale.z > 0 && box.scale.z <= 1, `at ${s}: scale ${box.scale.z}`);
    }
  });
}

test('a handle is no longer lit after the pointer leaves the canvas', async (t) => {
  const rig = await open(t);
  const box = rig.scene.add('sbox');
  rig.frame();
  const d = make(rig, PERSPECTIVE);
  d.gizmo.attach(box);
  d.gizmo.update();
  const at = project(PERSPECTIVE, WHOLE, [gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]) * 0.7, 0, 0]);
  const colors = (): string[] => rig.scene.internal.lines!.sets.map((set) => String((set.desc as unknown as { color: readonly number[] }).color));
  const unlit = colors();
  rig.canvas.send('pointermove', ...at);
  assert.equal(d.gizmo.handle, 'x');
  assert.notDeepEqual(colors(), unlit);
  rig.canvas.send('pointerleave', -50, -50);
  assert.equal(d.gizmo.handle, null);
  assert.deepEqual(colors(), unlit);
  // A drag keeps its handle wherever the pointer goes.
  rig.canvas.send('pointerdown', ...at);
  rig.canvas.send('pointerleave', -50, -50);
  assert.equal(d.gizmo.handle, 'x');
  assert.ok(d.gizmo.dragging);
});

// The gizmo is told of an object once; how that object is linked, or what moves it, can change after.
const GRAB = (): { from: [number, number]; to: [number, number] } => {
  const l = gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]);
  return { from: project(PERSPECTIVE, WHOLE, [l * 0.7, 0, 0]), to: project(PERSPECTIVE, WHOLE, [l * 0.7 + 1, 0, 0]) };
};
async function held(t: Ctx): Promise<{ rig: EditingRig; box: Instance; d: Drag }> {
  const rig = await open(t);
  const box = rig.scene.add('sbox');
  rig.frame();
  const d = make(rig, PERSPECTIVE);
  d.gizmo.attach(box);
  d.gizmo.update();
  return { rig, box, d };
}
const body = (): { alive: boolean; id: number; world: { writePose(): boolean } } => ({ alive: true, id: 1, world: { writePose: () => true } });

test('an object linked into a group after attach is moved through its node', async (t) => {
  const { rig, box, d } = await held(t);
  const node = rig.scene.createGroup().add(box);
  rig.frame();
  d.gizmo.update();
  const { from, to } = GRAB();
  rig.canvas.send('pointerdown', ...from);
  rig.canvas.send('pointermove', ...to);
  rig.canvas.send('pointerup', ...to);
  near([node.position.x, node.position.y, node.position.z], [1, 0, 0], 'the node moved');
  assert.ok(d.gizmo.object === box);
  assert.ok(d.ended[0].object === box);
});

test('a linked object keeps the gizmo and its identity when it leaves the group', async (t) => {
  const rig = await open(t);
  const box = rig.scene.add('sbox');
  const node = rig.scene.createGroup().add(box);
  rig.frame();
  const d = make(rig, PERSPECTIVE);
  d.gizmo.attach(box);
  d.gizmo.update();
  assert.ok(d.gizmo.object === box);
  const { from, to } = GRAB();
  rig.canvas.send('pointerdown', ...from);
  rig.canvas.send('pointermove', ...to);
  rig.canvas.send('pointerup', ...to);
  const change = d.ended[0];
  assert.ok(change.object === box);
  node.detach();
  rig.frame();
  d.gizmo.update();
  assert.ok(d.gizmo.object === box);
  applyTransform(rig.scene, change.object, change.before);
  near(resolved(rig, box).position, [0, 0, 0], 'undone after the detach');
  d.gizmo.update();
  rig.canvas.send('pointerdown', ...from);
  rig.canvas.send('pointermove', ...to);
  rig.canvas.send('pointerup', ...to);
  near(resolved(rig, box).position, [1, 0, 0], 'dragged after the detach');
});

test('a link or a body that comes during a drag ends it without a write', async (t) => {
  for (const how of ['link', 'follow'] as const) {
    for (const end of ['move', 'escape', 'cancel', 'update', 'up'] as const) {
      const { rig, box, d } = await held(t);
      const { from, to } = GRAB();
      rig.canvas.send('pointerdown', ...from);
      rig.canvas.send('pointermove', ...to);
      if (how === 'link') rig.scene.createGroup().add(box); else box.follow(body());
      const where = `${how}, ${end}`;
      if (end === 'move') rig.canvas.send('pointermove', from[0], from[1]);
      else if (end === 'escape') rig.keys.dispatch('keydown', { key: 'Escape', preventDefault() {} });
      else if (end === 'cancel') d.gizmo.cancel();
      else if (end === 'update') d.gizmo.update();
      else rig.canvas.send('pointerup', ...to);
      assert.ok(!d.gizmo.dragging, where);
      assert.equal(d.cancelled.length, 1, where);
      assert.equal(d.ended.length, 0, where);
      near([box.position.x], [1], `${where}: left where the drag had put it`);
      d.gizmo.remove();
    }
  }
});

test('a press on an object a body moves is left to others', async (t) => {
  const { rig, box, d } = await held(t);
  box.follow(body());
  const { from, to } = GRAB();
  rig.canvas.send('pointerdown', ...from);
  assert.ok(!d.gizmo.dragging);
  rig.canvas.send('pointermove', ...to);
  rig.canvas.send('pointerup', ...to);
  assert.equal(d.started, 0);
  box.follow(null);
  rig.canvas.send('pointerdown', ...from);
  assert.ok(d.gizmo.dragging);
});
