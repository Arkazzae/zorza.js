// GPU check of zorzajs/editing in a split screen: a perspective view on the left (mask 1) and an orthographic one on
// the right (mask 2). Simulated pointer events drag the gizmo's handles and the poses they give are compared with the
// ones computed here from the cameras; a camera control with claimPointer must hold still; Escape and pointercancel
// restore; undo brings back the same picture; selectRect must agree with the pixels of the GPU's picture, cell by cell;
// a resize to device pixel ratio 2 keeps drags exact; removed gizmos leave the picture as it was. The last frame shows
// a translate, a rotate and a scale gizmo. ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/gizmo-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { applyTransform, createGizmo, selectRect, type Gizmo, type GizmoChange } from '../../src/scene/editing.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

type V = [number, number, number];
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** CSS size of the canvas and device pixel ratio; the two views split it in half. */
let cssWidth = 640, cssHeight = 320, ratio = 1;

const solid = (name: string, material: number) => {
  const g = box(1, 1, 1);
  return { ...buildMesh({ name, positions: g.positions, indices: g.indices, material }), pick: true, stretch: true };
};

const add = (a: V, b: V, s = 1): V => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const off = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** `v` turned by the quaternion q. */
function turned(q: ArrayLike<number>, v: V): V {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const t: V = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  return [v[0] + w * t[0] + y * t[2] - z * t[1], v[1] + w * t[1] + z * t[0] - x * t[2], v[2] + w * t[2] + x * t[1] - y * t[0]];
}

/** The canvas CSS pixel of a world point in view 0 (left) or 1 (right), from the camera's matrix. */
function screen(camera: Camera, view: number, p: V): [number, number] {
  const m = camera.viewProj;
  const c = [0, 1, 3].map((r) => m[r] * p[0] + m[r + 4] * p[1] + m[r + 8] * p[2] + m[r + 12]);
  return [(view + (c[0] / c[2] + 1) / 2) * (cssWidth / 2), ((1 - c[1] / c[2]) / 2) * cssHeight];
}

/** World units of the gizmo's 90 CSS pixels at world point p. */
function reach(camera: Camera, p: V): number {
  if (camera.projection === 'orthographic') return (90 * camera.height) / cssHeight;
  const eye = camera.position, t = camera.target, f: V = [t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]];
  const depth = ((p[0] - eye[0]) * f[0] + (p[1] - eye[1]) * f[1] + (p[2] - eye[2]) * f[2]) / Math.hypot(...f);
  return (90 * 2 * Math.tan(camera.fovY / 2) * depth) / cssHeight;
}

/** The pixels of one colour: red, green or blue clearly above the two others. */
const isColor = (pixels: Uint8ClampedArray, i: number, channel: number): boolean =>
  pixels[i + channel] - Math.max(pixels[i + ((channel + 1) % 3)], pixels[i + ((channel + 2) % 3)]) > 60;

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  const sizeCanvas = (): void => {
    canvas.width = cssWidth * ratio; canvas.height = cssHeight * ratio;
    canvas.style.width = `${cssWidth}px`; canvas.style.height = `${cssHeight}px`;
  };
  sizeCanvas();
  canvas.style.display = 'block';
  document.body.style.margin = '0';
  document.body.append(canvas);
  // A synthetic pointer has nothing to capture; the camera control below would throw on it.
  canvas.setPointerCapture = () => {};
  canvas.releasePointerCapture = () => {};

  const engine = await createEngine(canvas, { backend: BACKEND, fixedDt: 1 / 60 });
  engine.post.dither = 0;
  const scene = await engine.createScene({
    meshes: [solid('red', 0), solid('blue', 1), solid('grey', 2)],
    materials: [{ unlit: true, color: [0.8, 0.02, 0.02] }, { unlit: true, color: [0.02, 0.02, 0.8] }, { unlit: true, color: [0.2, 0.2, 0.2] }],
  }, { lines: true });
  const object = scene.add('red', { position: [0.6, -0.6, 0], scale: 0.6, visibility: 3 });
  // A turned, mirrored and unequally scaled parent with a child above it.
  const parentQ: [number, number, number, number] = [0, Math.sin(0.35), 0, Math.cos(0.35)];
  const parentAt: V = [-1.2, -0.9, 0], parentScale: V = [-0.9, 0.5, 0.7];
  const parent = scene.add('grey', { position: parentAt, quaternion: parentQ, scale: parentScale, visibility: 3 });
  const child = scene.add('blue', { parent, position: [0, 3.4, 0], scale: 0.8, visibility: 3 });
  const childWorld = (): V => {
    const p = child.position;
    return add(parentAt, turned(parentQ, [p.x * parentScale[0], p.y * parentScale[1], p.z * parentScale[2]]));
  };

  const left = engine.createCamera({ fovY: 0.8 }), right = engine.createCamera({ projection: 'orthographic', height: 5 });
  lookAt(left, 3, 2, 6, 0, 0, 0);
  lookAt(right, 2, 2, 6, 0, 0, 0);
  const cameras = [left, right];
  const rect = (i: number) => ({ x: (i * cssWidth * ratio) / 2, y: 0, width: (cssWidth * ratio) / 2, height: cssHeight * ratio });
  const prepare = () => engine.prepareViews(scene, cameras.map((camera, i) => ({ camera, mask: 1 << i, rect: rect(i) })));
  let views = await prepare();
  const gizmos: Gizmo[] = [];
  let now = 0;
  const shot = (): Uint8ClampedArray => {
    for (const g of gizmos) g.update();
    for (let i = 0; i < 2; i++) engine.frameViews(scene, views, now += 16);
    return readCanvas(canvas);
  };
  const differing = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
    return n;
  };
  const bare = shot();

  const ended: GizmoChange[] = [];
  let cancelled = 0;
  for (let i = 0; i < 2; i++) {
    gizmos.push(createGizmo(scene, {
      camera: cameras[i], canvas, view: rect(i), visibility: 1 << i,
      onEnd: (c) => ended.push(c), onCancel: () => { cancelled++; },
    }));
  }
  const send = (type: string, [x, y]: [number, number]): void => {
    canvas.dispatchEvent(new PointerEvent(type, {
      clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', bubbles: true,
      button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerdown' ? 1 : 0,
    }));
  };
  /** Presses at one point, moves in steps to the other; returns the handle taken. */
  const press = (g: Gizmo, from: [number, number], to: [number, number]): string => {
    send('pointerdown', from);
    const handle = String(g.handle);
    for (let k = 1; k <= 4; k++) send('pointermove', [from[0] + ((to[0] - from[0]) * k) / 4, from[1] + ((to[1] - from[1]) * k) / 4]);
    return handle;
  };
  /** Takes the pointer off every handle, so that no highlight stays in the picture. */
  const rest = (): void => send('pointermove', [2, 2]);
  const at = (): V => [object.position.x, object.position.y, object.position.z];

  gizmos[0].attach(object);
  gizmos[1].attach(object);
  const orbit = createOrbit(left, canvas, {
    claimPointer: (e) => gizmos[0].claimPointer(e) || gizmos[1].claimPointer(e),
  });
  orbit.update(1 / 60);
  const eye = [...left.position];
  let attached = shot();
  check('gizmos drawn in both views', differing(attached, bare) > 400, { differing: differing(attached, bare) });

  // Translate along x, in each view.
  for (let i = 0; i < 2; i++) {
    const p0 = at(), L = reach(cameras[i], p0);
    const handle = press(gizmos[i], screen(cameras[i], i, add(p0, [1, 0, 0], 0.75 * L)), screen(cameras[i], i, add(p0, [1, 0, 0], 0.75 * L + 0.4)));
    send('pointerup', screen(cameras[i], i, add(p0, [1, 0, 0], 0.75 * L + 0.4)));
    const error = off(at(), add(p0, [1, 0, 0], 0.4));
    check(`view ${i}: the x arrow moves 0.4 along x`, handle === 'x' && error < 2e-3, { handle, error });
    orbit.update(1 / 60);
    check(`view ${i}: the camera held still`, off(left.position, eye) < 1e-4, { moved: off(left.position, eye) });
    rest();
    const moved = shot();
    applyTransform(scene, object, ended[ended.length - 1].before);
    const undone = shot();
    check(`view ${i}: undo restores the picture`, differing(moved, attached) > 100 && differing(undone, attached) === 0,
      { moved: differing(moved, attached), undone: differing(undone, attached) });
  }
  // The control does turn for a press off the handles: the check above was able to fail.
  send('pointerdown', [30, 30]);
  send('pointermove', [90, 60]);
  send('pointerup', [90, 60]);
  orbit.update(1 / 60);
  check('a press off the handles reaches the camera', off(left.position, eye) > 0.05, { moved: off(left.position, eye) });
  orbit.remove();
  lookAt(left, 3, 2, 6, 0, 0, 0);
  updateCamera(left, 1);
  // The control placed the camera by its own pose: the pictures from here on start from the one put back.
  attached = shot();

  // Escape and pointercancel.
  for (const how of ['Escape', 'pointercancel']) {
    const p0 = at(), L = reach(right, p0);
    press(gizmos[1], screen(right, 1, add(p0, [0, 1, 0], 0.75 * L)), screen(right, 1, add(p0, [0, 1, 0], 0.75 * L + 0.7)));
    const during = off(at(), p0);
    if (how === 'Escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    else send(how, [0, 0]);
    rest();
    check(`${how} restores the start`, Math.abs(during - 0.7) < 2e-3 && off(at(), p0) === 0 && !gizmos[1].dragging && differing(shot(), attached) === 0,
      { during, after: off(at(), p0), dragging: gizmos[1].dragging, differing: differing(shot(), attached) });
  }
  check('each drag ended once', ended.length === 2 && cancelled === 2, { ended: ended.length, cancelled });

  // Scale along x by 1.5, then a turn of 0.6 rad about y.
  gizmos[1].mode = 'scale';
  {
    const p0 = at(), L = reach(right, p0);
    const to = screen(right, 1, add(p0, [1, 0, 0], 1.25 * L));
    const handle = press(gizmos[1], screen(right, 1, add(p0, [1, 0, 0], 0.75 * L)), to);
    send('pointerup', to);
    const s = object.scale as unknown;
    const factor = typeof s === 'number' ? s / 0.6 : (s as { x: number }).x / 0.6;
    check('the x handle scales by 1.5 along x', handle === 'x' && Math.abs(factor - 1.5) < 2e-3, { handle, factor });
    applyTransform(scene, object, ended[ended.length - 1].before);
  }
  gizmos[1].mode = 'rotate';
  {
    const p0 = at(), L = reach(right, p0);
    const ring = (t: number): [number, number] => screen(right, 1, add(p0, [Math.cos(t), 0, -Math.sin(t)], L));
    send('pointerdown', ring(-1.2));
    const handle = String(gizmos[1].handle);
    for (let k = 1; k <= 6; k++) send('pointermove', ring(-1.2 + 0.1 * k));
    send('pointerup', ring(-0.6));
    const q = object.quaternion;
    const error = off([q.x, q.y, q.z], [0, Math.sin(0.3), 0]);
    check('the y ring turns by 0.6 rad', handle === 'y' && error < 2e-3, { handle, error });
    applyTransform(scene, object, ended[ended.length - 1].before);
  }
  gizmos[1].mode = 'translate';
  rest();
  check('undone: as attached', differing(shot(), attached) === 0, { differing: differing(shot(), attached) });

  // The child of the mirrored parent, moved along the world's x.
  gizmos[0].attach(child);
  gizmos[1].attach(child);
  const centroid = (pixels: Uint8ClampedArray, i: number): [number, number] => {
    const r = rect(i);
    let x = 0, y = 0, n = 0;
    for (let v = 0; v < r.height; v++) for (let u = r.x; u < r.x + r.width; u++) if (isColor(pixels, (v * canvas.width + u) * 4, 2)) { x += u; y += v; n++; }
    return [x / n / ratio, y / n / ratio];
  };
  const drag = (label: string): void => {
    for (const g of gizmos) g.detach();
    const before = shot();
    gizmos[0].attach(child);
    gizmos[1].attach(child);
    const w0 = childWorld(), L = reach(right, w0), to = screen(right, 1, add(w0, [1, 0, 0], 0.75 * L + 0.5));
    const handle = press(gizmos[1], screen(right, 1, add(w0, [1, 0, 0], 0.75 * L)), to);
    send('pointerup', to);
    rest();
    const error = off(childWorld(), add(w0, [1, 0, 0], 0.5));
    check(`${label}: a child of a mirrored parent moves 0.5 along the world's x`, handle === 'x' && error < 3e-3, { handle, error });
    for (const g of gizmos) g.detach();
    const a = centroid(before, 1), b = centroid(shot(), 1);
    const p = screen(right, 1, w0), q = screen(right, 1, add(w0, [1, 0, 0], 0.5));
    const pixels = Math.hypot(b[0] - a[0] - (q[0] - p[0]), b[1] - a[1] - (q[1] - p[1]));
    check(`${label}: its picture moved by the same`, pixels < 1, { pixels });
    applyTransform(scene, child, ended[ended.length - 1].before);
  };
  drag('640 px wide');

  // selectRect against the picture: cells of 20 CSS px in both views.
  const compare = (label: string): void => {
    for (const g of gizmos) g.detach();
    const pixels = shot();
    const count = (channel: number, x0: number, y0: number, x1: number, y1: number): number => {
      let n = 0;
      for (let y = Math.max(0, y0 * ratio); y < Math.min(canvas.height, y1 * ratio); y++) {
        for (let x = Math.max(0, x0 * ratio); x < Math.min(canvas.width, x1 * ratio); x++) if (isColor(pixels, (y * canvas.width + x) * 4, channel)) n++;
      }
      return n;
    };
    let inside = 0, outside = 0, wrong = 0;
    for (let i = 0; i < 2; i++) {
      for (let y = 0; y < cssHeight; y += 20) for (let x = (i * cssWidth) / 2; x < ((i + 1) * cssWidth) / 2; x += 20) {
        const taken = selectRect(scene, { camera: cameras[i], canvas, view: rect(i), rect: { x, y, width: 20, height: 20 } }).objects;
        for (const [instance, channel] of [[object, 0], [child, 2]] as const) {
          if (count(channel, x + 1, y + 1, x + 19, y + 19) > 0) { inside++; if (!taken.includes(instance)) wrong++; }
          else if (count(channel, Math.max(x - 2, (i * cssWidth) / 2), y - 2, Math.min(x + 22, ((i + 1) * cssWidth) / 2), y + 22) === 0) {
            outside++;
            if (taken.includes(instance)) wrong++;
          }
        }
      }
    }
    check(`${label}: selectRect agrees with the picture`, wrong === 0 && inside > 15 && outside > 500, { wrong, inside, outside });
  };
  compare('640 px wide');

  // A smaller CSS canvas at device pixel ratio 2.
  cssWidth = 480; cssHeight = 240; ratio = 2;
  sizeCanvas();
  views = await prepare();
  gizmos[0].view = rect(0);
  gizmos[1].view = rect(1);
  updateCamera(left, 1);
  updateCamera(right, 1);
  drag('after a resize');
  compare('after a resize');

  cssWidth = 640; cssHeight = 320; ratio = 1;
  sizeCanvas();
  views = await prepare();
  for (const g of gizmos.splice(0)) { g.remove(); g.remove(); }
  check('removed: the picture is as before', differing(shot(), bare) === 0, { differing: differing(shot(), bare) });
  check('nothing compiled late', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });

  // A gizmo of each mode, to look at.
  gizmos.push(createGizmo(scene, { camera: left, canvas, view: rect(0), visibility: 1 }));
  gizmos.push(createGizmo(scene, { camera: right, canvas, view: rect(1), visibility: 2, mode: 'rotate' }));
  gizmos.push(createGizmo(scene, { camera: left, canvas, view: rect(0), visibility: 1, mode: 'scale' }));
  gizmos[0].attach(object);
  gizmos[1].attach(object);
  gizmos[2].attach(child);
  shot();
  check('nothing compiled late with three gizmos', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => {
    for (const g of gizmos) g.update();
    engine.frameViews(scene, views, now += 16);
    h.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
