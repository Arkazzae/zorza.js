// The WebXR experiment without a browser: the camera maths against the specification's matrices, the session's life and
// the inputs against the fake device, with a stand-in for the engine's four methods the runner calls. The pixels are the
// page's job (examples/webxr-experiment, ?check=1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeXr, projection, rigid } from '../../examples/webxr-experiment/fake-xr.ts';
import { createInputView } from '../../examples/webxr-experiment/xr-input.ts';
import { coveringFrustum, floorHit, pinched, poseCamera, poseQuaternion, poseRay, reverseZ, type Rig } from '../../examples/webxr-experiment/xr-math.ts';
import { createXrRunner, type XrEngine } from '../../examples/webxr-experiment/xr-session.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import type { MeshHit } from '../../src/scene/mesh-picking.ts';
import type { Scene } from '../../src/engine.ts';

const near = (a: ArrayLike<number>, b: ArrayLike<number>, what: string, eps = 1e-5): void => {
  for (let k = 0; k < b.length; k++) assert.ok(Math.abs(a[k] - b[k]) < eps, `${what}: [${Array.from(a)}] is not [${b}]`);
};
/** M × [x, y, z, 1], column-major. */
const mul = (m: ArrayLike<number>, p: ArrayLike<number>): number[] => [0, 1, 2, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
const still: Rig = { x: 0, y: 0, z: 0, yaw: 0 };

test('an XR view becomes a camera whose matrices put points where the XR matrices do', () => {
  const pose = rigid([1, 1.6, -2], 0.7, -0.3, 0.4), xr = projection(1.1, 0.85, 1.15, 0.95, 0.05);
  const camera = createCamera({ near: 0.05 });
  camera.lens = (proj) => reverseZ(proj, xr, camera.near);
  poseCamera(camera, pose, still);
  updateCamera(camera, 1);
  for (const point of [[0, 1, -4], [2, 2.5, -3.5], [-1, 0, -6]]) {
    // Into the eye's space by the inverse of a rigid transform: the transposed rotation of the point less the position.
    const d = point.map((v, k) => v - pose[12 + k]);
    const view = [0, 4, 8].map((c) => d[0] * pose[c] + d[1] * pose[c + 1] + d[2] * pose[c + 2]);
    near(mul(camera.view, point), [...view, 1], 'view space');
    const theirs = mul(xr, view), ours = mul(camera.viewProj, point);
    near([ours[0] / ours[3], ours[1] / ours[3]], [theirs[0] / theirs[3], theirs[1] / theirs[3]], 'screen');
    // Reverse-Z, infinite: depth is near over the distance along the view.
    near([ours[2] / ours[3]], [0.05 / -view[2]], 'depth');
  }
});

test('the rig moves and turns cameras, rays and boxes alike', () => {
  const rig: Rig = { x: 3, y: 0.5, z: -1, yaw: Math.PI / 2 };
  const pose = rigid([0, 1, -2]);
  const camera = createCamera();
  poseCamera(camera, pose, rig);
  // A quarter turn about y takes −z to −x.
  near(camera.position, [1, 1.5, -1], 'position');
  near([camera.target[0] - camera.position[0], camera.target[2] - camera.position[2]], [-1, 0], 'forward');
  const ray = new Float32Array(6);
  poseRay(ray, pose, rig);
  near(ray, [1, 1.5, -1, -1, 0, 0], 'ray');
  const q = [0, 0, 0, 0];
  poseQuaternion(q, pose, rig);
  near(q, [0, Math.SQRT1_2, 0, Math.SQRT1_2], 'quaternion');
  // Every branch of the matrix-to-quaternion conversion: half turns about each axis, then the sign-free product check.
  for (const [yaw, pitch, roll] of [[Math.PI, 0, 0], [0, Math.PI, 0], [0, 0, Math.PI], [0.4, 1.2, -2.9]]) {
    const m = rigid([0, 0, 0], yaw, pitch, roll);
    poseQuaternion(q, m, still);
    const [x, y, z, w] = q;
    near([1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)], [m[0], m[1], m[2]], 'x axis', 1e-4);
    near([2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)], [m[8], m[9], m[10]], 'z axis', 1e-4);
  }
});

test('the covering frustum holds both eyes; floor hits and pinches', () => {
  const out = [0, 0];
  coveringFrustum(out, [projection(1.1, 0.85, 1.15, 0.95, 0.1), projection(0.85, 1.1, 1.15, 0.95, 0.1)]);
  near([Math.tan(out[0] / 2), Math.tan(out[0] / 2) * out[1]], [1.15, 1.1], 'edges');
  const floor = [0, 0];
  assert.equal(floorHit(floor, [0, 2, 0, 0.6, -0.8, 0], 0), true);
  near(floor, [1.5, 0], 'spot');
  assert.equal(floorHit(floor, [0, 2, 0, 1, 0, 0], 0), false);
  assert.equal(floorHit(floor, [0, -1, 0, 0, -1, 0], 0), false);
  const at = (x: number) => rigid([x, 0, 0]);
  assert.equal(pinched(false, at(0), at(0.025)), false);
  assert.equal(pinched(true, at(0), at(0.025)), true);
  assert.equal(pinched(false, at(0), at(0.01)), true);
  assert.equal(pinched(true, at(0), at(0.05)), false);
});

/** A context that only remembers what was bound and copied. */
function fakeGl() {
  const log: string[] = [];
  const bound = new Map<number, unknown>();
  const gl = {
    READ_FRAMEBUFFER: 1, DRAW_FRAMEBUFFER: 2, READ_FRAMEBUFFER_BINDING: 1, DRAW_FRAMEBUFFER_BINDING: 2, SCISSOR_TEST: 3, RENDERBUFFER_BINDING: 4, RENDERBUFFER: 4,
    RGB8: 0, RGBA8: 0, COLOR: 0, COLOR_ATTACHMENT0: 0, COLOR_BUFFER_BIT: 0, NEAREST: 0,
    getParameter: (name: number) => bound.get(name) ?? null,
    isEnabled: () => false,
    bindFramebuffer: (target: number, value: unknown) => { bound.set(target, value); },
    bindRenderbuffer: () => {}, renderbufferStorage: () => {}, framebufferRenderbuffer: () => {}, clearBufferfv: () => {},
    createFramebuffer: () => ({}), createRenderbuffer: () => ({}), deleteFramebuffer: () => {}, deleteRenderbuffer: () => {},
    blitFramebuffer: () => { log.push('blit'); },
    makeXRCompatible: async () => {},
  };
  return { gl: gl as unknown as WebGL2RenderingContext, log, bound };
}

function rigUp(more: { backend?: 'webgpu' | 'webgl2'; transparent?: boolean } = {}) {
  const device = createFakeXr({ eyeWidth: 100, eyeHeight: 80 });
  const { gl, log, bound } = fakeGl();
  const calls = { resize: [] as number[][], rects: [] as unknown[], frames: 0, released: 0 };
  const engine = {
    backend: more.backend ?? 'webgl2',
    createCamera: (options: object) => createCamera(options),
    resize: (...size: number[]) => { calls.resize.push(size); },
    prepareViews: async (_: Scene, views: readonly { rect?: unknown }[]) => {
      calls.rects = views.map((v) => v.rect);
      return { release: () => { calls.released++; } };
    },
    frameViews: () => { calls.frames++; },
  } as unknown as XrEngine;
  const canvas = { width: 640, height: 360, clientWidth: 640, clientHeight: 360 };
  let ended = 0;
  const runner = createXrRunner({
    engine, scene: {} as Scene, canvas, gl, system: device.system, Layer: device.Layer,
    transparent: more.transparent ?? false, onEnd: () => { ended++; },
  });
  const step = async (): Promise<void> => { device.step(16); await null; };
  return { device, runner, calls, log, bound, step, ended: () => ended };
}

test('a session is refused with its reason', async () => {
  assert.match((await rigUp({ backend: 'webgpu' }).runner.refusal('immersive-vr'))!, /WebGL 2/);
  const opaque = rigUp();
  assert.match((await opaque.runner.refusal('immersive-ar'))!, /transparent/);
  opaque.device.modes = [];
  await assert.rejects(opaque.runner.enter('immersive-vr'), /does not support immersive-vr/);
  assert.equal(await rigUp({ transparent: true }).runner.refusal('immersive-ar'), null);
});

test('a session draws once its views are ready, and ends by exit or by the device, again and again', async () => {
  const { device, runner, calls, log, bound, step, ended } = rigUp();
  for (let round = 1; round <= 3; round++) {
    await runner.enter('immersive-vr');
    await assert.rejects(runner.enter('immersive-vr'), /already running/);
    assert.deepEqual(calls.resize.at(-1), [200, 80, 1]);
    assert.ok(device.requested!.features.includes('local-floor'));
    const before = calls.frames;
    await step();
    assert.equal(calls.frames, before, 'the first frame only asks for the views');
    // The XR viewports count from the bottom; both span the layer's height, so y is 0 in both conventions here.
    assert.deepEqual(calls.rects, [{ x: 0, y: 0, width: 100, height: 80 }, { x: 100, y: 0, width: 100, height: 80 }]);
    await step();
    await step();
    assert.equal(calls.frames - before, 2);
    assert.equal(runner.drawn, 2);
    assert.equal(bound.get(2), null, 'the copy puts the framebuffer binding back');
    if (round === 2) device.lose(); else await runner.exit();
    assert.equal(runner.session, null);
    assert.deepEqual(calls.resize.at(-1), [640, 360, 1]);
    assert.equal(calls.released, round);
    assert.equal(ended(), round);
    assert.equal(device.live, 0);
  }
  assert.equal(log.length, 6);
});

test('views made after the session ended are released, not drawn', async () => {
  const { device, runner, calls } = rigUp();
  await runner.enter('immersive-vr');
  device.step(16);
  device.lose();
  await null;
  assert.equal(calls.released, 1);
  assert.equal(calls.frames, 0);
});

test('input sources get boxes, lose them when they leave, pick and move the player', async () => {
  const device = createFakeXr();
  const boxes: { removed: boolean; visible: boolean; at: number[] }[] = [];
  let answer = false;
  const scene = {
    add: () => {
      const box = { removed: false, visible: true, at: [] as number[], visibility: 1,
        position: { set: (...p: number[]) => { box.at = p; } }, quaternion: { set: () => {} }, remove: () => { box.removed = true; } };
      boxes.push(box);
      return box;
    },
    pick: (_: unknown, hit: { object: unknown }) => { hit.object = answer ? boxes[0] : null; return answer; },
  } as unknown as Scene;
  const rig: Rig = { x: 0, y: 0, z: 0, yaw: 0 };
  const view = createInputView(scene, rig, { position: [0.5, 1.6, 0.25] }, { object: null } as unknown as MeshHit, { controller: 'c', joint: 'j' });

  const session = await device.system.requestSession('immersive-vr');
  const space = await session.requestReferenceSpace('local-floor');
  const controller = device.addController('right', [0, 1, 0]);
  const hand = device.addHand('left', [-0.2, 1.2, -0.4]);
  controller.ray = rigid([0, 1, 0], 0, -Math.PI / 4);
  const frame = (): void => { session.requestAnimationFrame((_, xr) => view.update(xr, space, session)); device.step(16); };
  frame();
  assert.equal(view.count, 2);
  assert.equal(boxes.length, 26, 'one for the controller, 25 joints');
  near(boxes[0].at, [0, 1, 0], 'grip');
  assert.equal(view.pinching(hand.source), false);
  hand.joints.set('thumb-tip', hand.joints.get('index-finger-tip')!);
  frame();
  assert.equal(view.pinching(hand.source), true);

  session.addEventListener('select', ((e: Parameters<typeof view.select>[0]) => view.select(e, space)) as (e: never) => void);
  // 45° down from 1 m: the floor is 1 m ahead, and that spot comes under the head.
  device.select(controller.source);
  near([rig.x, rig.z], [-0.5, -1.25], 'moved');
  answer = true;
  device.select(controller.source);
  assert.equal(view.picked, boxes[0] as unknown);
  near([rig.x, rig.z], [-0.5, -1.25], 'a pick does not move');

  (session.inputSources as unknown[]).splice(1, 1);
  frame();
  assert.equal(view.count, 1);
  assert.equal(boxes.filter((b) => b.removed).length, 25);
  view.clear();
  assert.ok(boxes.every((b) => b.removed));
});
