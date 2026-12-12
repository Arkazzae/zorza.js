// Anchors against a reference projection written from the camera's
// definition (look-at basis, vertical field of view, the canvas's backing-store
// aspect, CSS size), at several device-pixel ratios and canvas sizes;
// instance anchors with a local offset; visibility; removed instances; the
// cost of 5 000 anchors; and the DOM helper's style writes counted on fake elements.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import {
  addInstanceAnchor, addWorldAnchor, anchorOffset, applyAnchorElements, bindAnchorElement, createAnchorElements, createAnchors,
  isAnchorAlive, projectAnchors, removeAnchor, setAnchorPosition, ANCHOR_FIELDS, A_DEPTH, A_VISIBLE, A_X, A_Y, type AnchorInstances,
} from '../../src/ui/anchors.ts';

/** Where a world point appears on the canvas, in CSS pixels: from the camera's definition, in doubles. */
function reference(eye: number[], target: number[], fovY: number, aspect: number, cssW: number, cssH: number, p: number[]): { x: number; y: number; depth: number } {
  const f = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const fl = Math.hypot(f[0], f[1], f[2]);
  const fw = f.map((v) => v / fl);
  // right = forward × up, up' = right × forward (up = +Y)
  let r = [fw[1] * 0 - fw[2] * 1, fw[2] * 0 - fw[0] * 0, fw[0] * 1 - fw[1] * 0];
  const rl = Math.hypot(r[0], r[1], r[2]);
  r = r.map((v) => v / rl);
  const u = [r[1] * fw[2] - r[2] * fw[1], r[2] * fw[0] - r[0] * fw[2], r[0] * fw[1] - r[1] * fw[0]];
  const d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]];
  const vx = d[0] * r[0] + d[1] * r[1] + d[2] * r[2], vy = d[0] * u[0] + d[1] * u[1] + d[2] * u[2], depth = d[0] * fw[0] + d[1] * fw[1] + d[2] * fw[2];
  const t = Math.tan(fovY / 2);
  const ndcX = vx / (depth * t * aspect), ndcY = vy / (depth * t);
  return { x: (ndcX + 1) / 2 * cssW, y: (1 - ndcY) / 2 * cssH, depth };
}

/** Instances whose handles have 16 slot bits (the default split). */
function instances(n: number): AnchorInstances & { transforms: Float32Array; handles: Int32Array } {
  const transforms = new Float32Array(n * 8), handles = new Int32Array(n);
  for (let s = 0; s < n; s++) { transforms[s * 8 + 3] = 1; transforms[s * 8 + 7] = 1; }
  return { transforms, handles, slotMask: 0xffff };
}

test('anchors agree with a reference projection within 0.25 CSS px at device-pixel ratios 1, 1.5 and 2', () => {
  const r = (() => { let x = 1234567; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; }; })();
  let worst = 0, checked = 0;
  for (const [cssW, cssH] of [[1920, 1080], [1001, 603], [390, 844]]) {
    for (const dpr of [1, 1.5, 2]) {
      // The renderer's camera uses the backing store's aspect: CSS size × ratio, rounded (Engine.resize).
      const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
      const cam = createCamera((55 * Math.PI) / 180, 0.1);
      const eye = [r() * 10 - 5, 2 + r() * 6, 12 + r() * 4], target = [r() - 0.5, r(), r() - 0.5];
      lookAt(cam, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
      updateCamera(cam, w / h);
      const a = createAnchors(256);
      const pts: number[][] = [];
      for (let i = 0; i < 200; i++) {
        const p = [(r() - 0.5) * 16, r() * 6, (r() - 0.5) * 16];
        pts.push(p);
        addWorldAnchor(a, p[0], p[1], p[2]);
      }
      projectAnchors(a, cam, instances(1), cssW, cssH);
      for (let i = 0; i < pts.length; i++) {
        const o = (i + 1) * ANCHOR_FIELDS, ref = reference(eye, target, cam.fovY, w / h, cssW, cssH, pts[i]);
        assert.ok(Math.abs(a.out[o + A_DEPTH] - ref.depth) < 1e-3);
        const inside = ref.depth > cam.near && ref.x >= 0 && ref.x <= cssW && ref.y >= 0 && ref.y <= cssH;
        if (Math.abs(ref.x - cssW / 2) < cssW * 0.6 && ref.depth > 0) {
          worst = Math.max(worst, Math.abs(a.out[o + A_X] - ref.x), Math.abs(a.out[o + A_Y] - ref.y));
          checked++;
        }
        // Visibility away from the border (a point within a rounding error of the edge may go either way).
        const nearEdge = Math.min(Math.abs(ref.x), Math.abs(ref.x - cssW), Math.abs(ref.y), Math.abs(ref.y - cssH)) < 0.5;
        if (!nearEdge) assert.equal(a.out[o + A_VISIBLE], inside ? 1 : 0, `point ${i} at ${ref.x},${ref.y}`);
      }
    }
  }
  assert.ok(checked > 1000);
  assert.ok(worst < 0.25, `largest error ${worst} CSS px`);
});

test('orthographic: anchors land at the view offset over the half height, at any depth; beyond far or before near they hide', () => {
  const cssW = 1280, cssH = 720, aspect = cssW / cssH;
  const cam = createCamera({ projection: 'orthographic', height: 12, near: 1, far: 50 });
  const eye = [6, 14, 18], target = [0, 0, 0];
  lookAt(cam, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
  updateCamera(cam, aspect);
  // The view basis from the perspective reference: its depth is the view depth, and NDC is the offset over the half extents.
  const toView = (p: number[]): { x: number; y: number; depth: number } => {
    const far = reference(eye, target, 1, 1, 2, 2, p);
    const t = Math.tan(0.5);
    return { x: (far.x - 1) * far.depth * t, y: (1 - far.y) * far.depth * t, depth: far.depth };
  };
  const a = createAnchors(64);
  const pts: number[][] = [];
  const r = (() => { let x = 42; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; }; })();
  for (let i = 0; i < 40; i++) pts.push([(r() - 0.5) * 30, (r() - 0.5) * 20, (r() - 0.5) * 30]);
  // On the view axis: just before near, just after it, just before far and just beyond it.
  const len = Math.hypot(eye[0], eye[1], eye[2]), f = eye.map((v) => -v / len);
  for (const d of [0.9, 1.1, 49.9, 50.1]) pts.push(eye.map((v, i) => v + f[i] * d));
  const handles = pts.map((p) => addWorldAnchor(a, p[0], p[1], p[2]));
  projectAnchors(a, cam, instances(1), cssW, cssH);
  let checked = 0;
  for (let i = 0; i < pts.length; i++) {
    const o = (i + 1) * ANCHOR_FIELDS, v = toView(pts[i]);
    const px = (v.x / (6 * aspect) + 1) / 2 * cssW, py = (1 - v.y / 6) / 2 * cssH;
    assert.ok(Math.abs(a.out[o + A_DEPTH] - v.depth) < 1e-3, `depth ${i}`);
    const between = v.depth > 1 && v.depth <= 50;
    const inside = between && px >= 0 && px <= cssW && py >= 0 && py <= cssH;
    const nearEdge = Math.min(Math.abs(px), Math.abs(px - cssW), Math.abs(py), Math.abs(py - cssH)) < 0.5;
    if (!nearEdge) assert.equal(a.out[o + A_VISIBLE], inside ? 1 : 0, `point ${i} at ${px},${py}, depth ${v.depth}`);
    if (inside) {
      assert.ok(Math.abs(a.out[o + A_X] - px) < 0.05 && Math.abs(a.out[o + A_Y] - py) < 0.05, `point ${i}`);
      checked++;
    }
  }
  assert.ok(checked > 10, `only ${checked} visible`);
  assert.deepEqual([0, 1, 2, 3].map((k) => a.out[(41 + k) * ANCHOR_FIELDS + A_VISIBLE]), [0, 1, 1, 0], 'near and far planes');
  // Perspective has no far plane: the same camera switched back shows a point 10 km away.
  cam.projection = 'perspective';
  updateCamera(cam, aspect);
  setAnchorPosition(a, handles[43], eye[0] + f[0] * 1e4, eye[1] + f[1] * 1e4, eye[2] + f[2] * 1e4);
  projectAnchors(a, cam, instances(1), cssW, cssH);
  assert.equal(a.out[44 * ANCHOR_FIELDS + A_VISIBLE], 1);
});

test('instance anchors follow position, rotation and scale; a removed instance hides them; handles go stale', () => {
  const inst = instances(8);
  const cam = createCamera((60 * Math.PI) / 180, 0.1);
  lookAt(cam, 0, 0, 10, 0, 0, 0);
  updateCamera(cam, 1);
  const a = createAnchors(4);
  const slot = 3, handle = (5 << 16) | slot;
  inst.handles[slot] = handle;
  // Instance at (1, 2, 0), scale 2, rotated 90° about Y: local (0.5, 0, 0) → world (1, 2, −1).
  const t = inst.transforms, o = slot * 8, s = Math.SQRT1_2;
  t[o] = 1; t[o + 1] = 2; t[o + 2] = 0; t[o + 3] = 2; t[o + 4] = 0; t[o + 5] = s; t[o + 6] = 0; t[o + 7] = s;
  const anchor = addInstanceAnchor(a, handle, 0.5, 0, 0);
  const world = addWorldAnchor(a, 1, 2, -1);
  projectAnchors(a, cam, inst, 800, 800);
  const ao = anchorOffset(a, anchor), wo = anchorOffset(a, world);
  assert.ok(Math.abs(a.out[ao] - a.out[wo]) < 1e-3 && Math.abs(a.out[ao + 1] - a.out[wo + 1]) < 1e-3);
  assert.equal(a.out[ao + A_VISIBLE], 1);
  // Behind the camera, or outside the viewport.
  setAnchorPosition(a, world, 0, 0, 20);
  projectAnchors(a, cam, inst, 800, 800);
  assert.equal(a.out[wo + A_VISIBLE], 0);
  setAnchorPosition(a, world, 50, 0, 0);
  projectAnchors(a, cam, inst, 800, 800);
  assert.equal(a.out[wo + A_VISIBLE], 0);
  // The instance is removed: the anchor turns invisible instead of keeping a stale point.
  inst.handles[slot] = 0;
  assert.equal(projectAnchors(a, cam, inst, 800, 800), 0);
  assert.equal(a.out[ao + A_VISIBLE], 0);
  // A new instance in the same slot is not the old one.
  inst.handles[slot] = (6 << 16) | slot;
  projectAnchors(a, cam, inst, 800, 800);
  assert.equal(a.out[ao + A_VISIBLE], 0);
  removeAnchor(a, anchor);
  assert.ok(!isAnchorAlive(a, anchor));
  removeAnchor(a, anchor);
  assert.equal(anchorOffset(a, anchor), -1);
  const again = addWorldAnchor(a, 0, 0, 0);
  assert.notEqual(again, anchor);
  assert.ok(!isAnchorAlive(a, anchor) && isAnchorAlive(a, again));
});

test('5 000 anchors project in under 0.2 ms', (t) => {
  const inst = instances(5001);
  const cam = createCamera((60 * Math.PI) / 180, 0.1);
  lookAt(cam, 0, 10, 40, 0, 0, 0);
  updateCamera(cam, 16 / 9);
  const a = createAnchors(5000);
  for (let i = 0; i < 5000; i++) {
    if (i % 2 === 0) addWorldAnchor(a, (i % 100) - 50, 1, Math.floor(i / 100) - 25);
    else {
      const slot = i + 1, h = (1 << 16) | slot;
      inst.handles[slot] = h;
      inst.transforms[slot * 8] = (i % 100) - 50; inst.transforms[slot * 8 + 2] = Math.floor(i / 100) - 25;
      addInstanceAnchor(a, h, 0, 1, 0);
    }
  }
  const times: number[] = [];
  for (let k = 0; k < 300; k++) {
    const t0 = performance.now();
    projectAnchors(a, cam, inst, 1920, 1080);
    times.push(performance.now() - t0);
  }
  times.sort((x, y) => x - y);
  t.diagnostic(`5000 anchors: min ${times[0].toFixed(4)} ms, median ${times[150].toFixed(4)} ms; ${a.visible} visible`);
  // The bound is for the reference machine (Apple M5), asserted with ZORZA_TIMING=1; elsewhere ten times looser,
  // which still catches an accidental quadratic (2.5·10^7 anchor pairs here, tens of milliseconds at least).
  const bound = process.env.ZORZA_TIMING === '1' ? 0.2 : 2;
  assert.ok(times[150] < bound, `median ${times[150]} ms (bound ${bound} ms)`);
});

test('the DOM helper writes only what moved by more than the threshold, and nothing on a still frame', () => {
  const inst = instances(2);
  const cam = createCamera((60 * Math.PI) / 180, 0.1);
  lookAt(cam, 0, 0, 10, 0, 0, 0);
  updateCamera(cam, 1);
  const a = createAnchors(8);
  const writes = { transform: 0, visibility: 0 };
  const fake = () => {
    const style = { _t: '', _v: '' } as { _t: string; _v: string; transform: string; visibility: string };
    Object.defineProperty(style, 'transform', { get() { return style._t; }, set(v: string) { style._t = v; writes.transform++; } });
    Object.defineProperty(style, 'visibility', { get() { return style._v; }, set(v: string) { style._v = v; writes.visibility++; } });
    return { style };
  };
  const els = createAnchorElements(a, 8, 0.1);
  const anchors = [addWorldAnchor(a, 0, 0, 0), addWorldAnchor(a, 1, 1, 0), addWorldAnchor(a, 0, 0, 30)];
  const elements = anchors.map((h) => { const e = fake(); bindAnchorElement(els, h, e); return e; });
  projectAnchors(a, cam, inst, 1000, 1000);
  assert.equal(applyAnchorElements(els), 2 + 2 + 1); // two visible: visibility + transform each; one behind the camera: hidden
  assert.equal(elements[2].style.visibility, 'hidden');
  assert.match(elements[0].style.transform, /^translate3d\(500\.00px, 500\.00px, 0\)$/);
  // Still frame: nothing written.
  writes.transform = 0; writes.visibility = 0;
  for (let k = 0; k < 10; k++) { projectAnchors(a, cam, inst, 1000, 1000); assert.equal(applyAnchorElements(els), 0); }
  assert.deepEqual(writes, { transform: 0, visibility: 0 });
  // A sub-threshold move: nothing; a real move: one transform write.
  setAnchorPosition(a, anchors[0], 0.001, 0, 0);
  projectAnchors(a, cam, inst, 1000, 1000);
  assert.equal(applyAnchorElements(els), 0);
  setAnchorPosition(a, anchors[0], 0.1, 0, 0);
  projectAnchors(a, cam, inst, 1000, 1000);
  assert.equal(applyAnchorElements(els), 1);
  assert.equal(writes.transform, 1);
  // A removed anchor hides its element once.
  removeAnchor(a, anchors[1]);
  projectAnchors(a, cam, inst, 1000, 1000);
  assert.equal(applyAnchorElements(els), 1);
  assert.equal(elements[1].style.visibility, 'hidden');
  assert.equal(applyAnchorElements(els), 0);
});

test('the store grows to the handle limit: 65 535 anchors from the default capacity, one more throws', () => {
  const a = createAnchors();
  const handles: number[] = [];
  for (let i = 0; i < 65535; i++) handles.push(addWorldAnchor(a, 0, 0, 0));
  assert.equal(a.alive, 65535);
  let alive = 0;
  for (const h of handles) if (isAnchorAlive(a, h)) alive++;
  assert.equal(alive, 65535);
  assert.throws(() => addWorldAnchor(a, 0, 0, 0), /more than 65535 anchors/);
});

test('a given capacity is a floor, not a ceiling: 40 000 grows to 40 001 anchors', () => {
  const a = createAnchors(40000);
  for (let i = 0; i < 40000; i++) addWorldAnchor(a, 0, 0, 0);
  assert.doesNotThrow(() => addWorldAnchor(a, 0, 0, 0));
  assert.equal(a.alive, 40001);
});

test('anchors added early stay alive across several doublings, and a freed slot is reused after them', () => {
  const a = createAnchors();
  const early = [addWorldAnchor(a, 1, 2, 3), addWorldAnchor(a, 4, 5, 6)];
  for (let i = 0; i < 5000; i++) addWorldAnchor(a, 0, 0, 0);
  assert.ok(a.capacity > 5000);
  assert.ok(isAnchorAlive(a, early[0]) && isAnchorAlive(a, early[1]));
  const slots = a.count;
  removeAnchor(a, early[0]);
  assert.ok(!isAnchorAlive(a, early[0]));
  const again = addWorldAnchor(a, 0, 0, 0);
  assert.equal(a.count, slots);
  assert.equal(again & 0xffff, early[0] & 0xffff);
  assert.ok(!isAnchorAlive(a, early[0]));
  assert.ok(isAnchorAlive(a, again) && isAnchorAlive(a, early[1]));
});

test('createAnchors refuses a capacity that is not a non-negative integer or needs more than 65 536 slots', () => {
  assert.throws(() => createAnchors(65536), /capacity/);
  assert.throws(() => createAnchors(-1), /capacity/);
  assert.throws(() => createAnchors(1.5), /capacity/);
  assert.throws(() => createAnchors(NaN), /capacity/);
  assert.doesNotThrow(() => createAnchors(65535));
  assert.doesNotThrow(() => createAnchors(0));
});
