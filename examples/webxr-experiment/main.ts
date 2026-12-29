// A room in VR or AR, drawn with the engine's public API (xr-session.ts). On a machine without WebXR, ?check=1 drives
// the whole session against the fake device of fake-xr.ts and reads the layer's pixels back.
//   node tools/build.ts && node tools/shot.ts --page examples/webxr-experiment/index.html --url-params "backend=webgl2&check=1"
// &mode=ar makes a transparent engine and checks an AR session. ?backend=webgpu checks the refusal.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, createMeshHit, lookAt, type Instance, type SceneContent } from '../../src/index.ts';
import { check, checks as results, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { createFakeXr, EYE, IPD, rigid, type FakeXrDevice, type Vec3 } from './fake-xr.ts';
import { createInputView } from './xr-input.ts';
import { createXrRunner } from './xr-session.ts';
import type { XrLayerConstructor, XrSystem } from './xr-types.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgpu' ? 'webgpu' : 'webgl2';
const CHECK = params.has('check');
const AR = params.get('mode') === 'ar';
const MODE = AR ? 'immersive-ar' : 'immersive-vr';
const EYE_W = 320, EYE_H = 360;

const g = box(1, 1, 1);
const solid = (name: string, size: number, material: number) => ({
  ...buildMesh({ name, positions: g.positions.map((v) => v * size), normals: g.normals, uvs: g.uvs, indices: g.indices, material }), pick: true,
});
/** A flat square facing +z, unlit, whose centre a check finds in the picture. */
const mark = (name: string, half: number, material: number) =>
  buildMesh({ name, positions: [-half, -half, 0, half, -half, 0, half, half, 0, -half, half, 0], indices: [0, 1, 2, 0, 2, 3], material });

const content: SceneContent = {
  meshes: [
    solid('crate', 0.6, 0),
    solid('controller', 0.06, 1),
    solid('joint', 0.016, 2),
    mark('target', 0.06, 3),
    buildMesh({ name: 'floor', positions: [-6, 0, -6, -6, 0, 6, 6, 0, 6, 6, 0, -6], indices: [0, 1, 2, 0, 2, 3], material: 4 }),
  ],
  materials: [
    { name: 'crate', color: [0.5, 0.3, 0.15], roughness: 0.8 },
    { name: 'controller', unlit: true, color: [0, 1, 0] },
    { name: 'joint', unlit: true, color: [0, 0, 1] },
    { name: 'target', unlit: true, color: [1, 0, 0] },
    { name: 'floor', color: [0.2, 0.22, 0.2], roughness: 1 },
  ],
  // In AR the room is the floor's place.
  statics: AR ? [] : [{ mesh: 4 }],
  lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 2, castShadows: true }],
};

type Pixels = Uint8Array;

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  canvas.width = 640; canvas.height = 360;
  const engine = await createEngine(canvas, { backend: BACKEND, transparent: AR });
  const scene = await engine.createScene(content, { maxInstances: 200 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.6, 2, 0, 1, -2);
  const gl = BACKEND === 'webgl2' ? canvas.getContext('webgl2') : null;

  const fake: FakeXrDevice | null = CHECK ? createFakeXr({ eyeWidth: EYE_W, eyeHeight: EYE_H }) : null;
  const system = fake?.system ?? (navigator as unknown as { xr?: XrSystem }).xr;
  const Layer = fake?.Layer ?? (globalThis as unknown as { XRWebGLLayer?: XrLayerConstructor }).XRWebGLLayer;

  const hit = createMeshHit();
  let input: ReturnType<typeof createInputView>;
  const runner = createXrRunner({
    engine, scene, canvas, gl, system, Layer, transparent: AR,
    // The fake device draws into the context as it is; the browser's own call is for a real one.
    compatible: CHECK ? async () => {} : undefined,
    pixelRatio: () => Math.min(devicePixelRatio, 1),
    onFrame: (frame, space, session) => input.update(frame, space, session),
    onSelect: (event, space) => input.select(event, space),
    onEnd: () => input.clear(),
  });
  input = createInputView(scene, runner.rig, runner.head, hit, { controller: 'controller', joint: 'joint' });

  for (const [x, z] of [[-1.2, -2.5], [1.4, -3]] as const) scene.add('crate', { position: [x, 0.3, z] });

  let time = 0;
  const desktop = (): void => { engine.frame(scene, camera, time += 16); };

  if (!CHECK) return interactive();
  await checks(fake!);

  function interactive(): void {
    const status = document.getElementById('status')!;
    for (const [id, mode] of [['vr', 'immersive-vr'], ['ar', 'immersive-ar']] as const) {
      const button = document.getElementById(id) as HTMLButtonElement;
      void runner.refusal(mode).then((why) => {
        button.disabled = why !== null;
        if (why !== null) status.textContent = why;
      });
      button.onclick = () => { runner.enter(mode).catch((e: Error) => { status.textContent = e.message; }); };
    }
    const tick = (): void => {
      harness.frame++;
      if (runner.session === null) desktop();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    harness.ready = true;
  }

  async function checks(device: FakeXrDevice): Promise<void> {
    engine.post.dither = 0;
    const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0 && (gl === null || gl.getError() === 0);

    if (BACKEND === 'webgpu') {
      const why = await runner.refusal(MODE);
      check('refused on WebGPU', why === 'WebXR needs the WebGL 2 backend', { why: String(why) });
      harness.stats.measured = Object.fromEntries(results.map((c) => [c.name, c.measured]));
      finishChecks();
      const idle = (): void => { harness.frame++; desktop(); requestAnimationFrame(idle); };
      requestAnimationFrame(idle);
      return;
    }
    const view = gl!;
    check('supported', await runner.refusal(MODE) === null, {});
    if (!AR) check('AR refused on an opaque engine', (await runner.refusal('immersive-ar'))?.includes('transparent') === true, {});

    /** The pixels of the layer, rows from the bottom as GL keeps them. */
    const layerPixels = (): Pixels => {
      const layer = device.layer!, out = new Uint8Array(layer.framebufferWidth * layer.framebufferHeight * 4);
      const read = view.getParameter(view.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      view.bindFramebuffer(view.READ_FRAMEBUFFER, layer.framebuffer);
      view.readPixels(0, 0, layer.framebufferWidth, layer.framebufferHeight, view.RGBA, view.UNSIGNED_BYTE, out);
      view.bindFramebuffer(view.READ_FRAMEBUFFER, read);
      return out;
    };
    const step = (): Pixels => { device.step(time += 16); return layerPixels(); };
    /** The middle of the pixels of one pure colour in one eye's half, in eye pixels from the top left; null for none. */
    const centre = (p: Pixels, channel: 0 | 1 | 2, eye: 0 | 1): { x: number; y: number; count: number } | null => {
      let x = 0, y = 0, count = 0;
      for (let row = 0; row < EYE_H; row++) {
        for (let column = 0; column < EYE_W; column++) {
          const i = (row * EYE_W * 2 + column + eye * EYE_W) * 4;
          if (p[i + channel] > 200 && p[i + (channel + 1) % 3] < 60 && p[i + (channel + 2) % 3] < 60) {
            x += column + 0.5; y += EYE_H - row - 0.5; count++;
          }
        }
      }
      return count === 0 ? null : { x: x / count, y: y / count, count };
    };
    /**
     * Where a world point lands in an eye, worked out from the fake's pose and tangents alone: into the eye's space by
     * the transpose of its rotation, then by the edges of its frustum.
     */
    const expected = (point: Vec3, eye: 0 | 1): { x: number; y: number } => {
      const m = device.head, side = eye === 0 ? -1 : 1, rig = runner.rig;
      // Into the reference space: undo the rig's turn about y.
      const c = Math.cos(rig.yaw), s = Math.sin(rig.yaw), wx = point[0] - rig.x, wz = point[2] - rig.z;
      const local = [c * wx - s * wz, point[1] - rig.y, s * wx + c * wz];
      const from = [0, 1, 2].map((k) => local[k] - (m[12 + k] + m[k] * side * IPD / 2));
      const [x, y, z] = [0, 4, 8].map((column) => from[0] * m[column] + from[1] * m[column + 1] + from[2] * m[column + 2]);
      const left = eye === 0 ? EYE.outer : EYE.inner, right = eye === 0 ? EYE.inner : EYE.outer;
      return { x: (x / -z + left) / (left + right) * EYE_W, y: (EYE.up - y / -z) / (EYE.up + EYE.down) * EYE_H };
    };
    const off = (p: Pixels, channel: 0 | 1 | 2, point: Vec3): string => [0, 1].map((e) => {
      const got = centre(p, channel, e as 0 | 1), want = expected(point, e as 0 | 1);
      return got === null ? 99 : Math.hypot(got.x - want.x, got.y - want.y);
    }).map((d) => d.toFixed(2)).join(' ');
    const within = (errors: string, limit = 1): boolean => errors.split(' ').every((e) => Number(e) <= limit);

    desktop(); desktop();
    const before = readCanvas(canvas), size = `${canvas.width}x${canvas.height}`;
    const mono = engine.stats.drawCalls;

    const TARGET: Vec3 = [0.25, 1.45, -1.5];
    const target = scene.add('target', { position: [...TARGET] });
    target.visibility = 2;

    await runner.enter(MODE);
    check('layer', canvas.width === EYE_W * 2 && canvas.height === EYE_H && device.requested!.depthNear === 0.05,
      { canvas: `${canvas.width}x${canvas.height}`, near: device.requested!.depthNear, features: device.requested!.features.join() });
    // The first frames make the views; then a frame draws.
    let pixels = step();
    for (let i = 0; i < 50 && runner.drawn === 0; i++) { await new Promise((r) => setTimeout(r, 20)); pixels = step(); }
    check('drawn', runner.drawn > 0, { drawn: runner.drawn });
    pixels = step();
    const stereo = engine.stats.drawCalls;
    check('both eyes where the projections put the target', within(off(pixels, 0, TARGET)), { pixels: off(pixels, 0, TARGET) });
    check('draw calls', stereo > mono, { mono, stereo });
    if (AR) {
      // Above the horizon nothing is drawn: the compositor must get alpha 0 there.
      const corner = ((EYE_H - 3) * EYE_W * 2 + 3) * 4, red = centre(pixels, 0, 0)!;
      const at = ((EYE_H - 1 - Math.round(red.y)) * EYE_W * 2 + Math.round(red.x)) * 4;
      check('transparent where nothing is', pixels[corner + 3] === 0 && pixels[at + 3] === 255, { corner: pixels[corner + 3], target: pixels[at + 3] });
    }

    device.head = rigid([0.3, 1.5, 0.2], 0.25, -0.15, 0.2);
    pixels = step();
    check('head turned and tilted', within(off(pixels, 0, TARGET)), { pixels: off(pixels, 0, TARGET) });
    runner.rig.x = 0.4; runner.rig.z = 0.3; runner.rig.yaw = -0.2;
    pixels = step();
    check('rig moved and turned', within(off(pixels, 0, TARGET)), { pixels: off(pixels, 0, TARGET) });
    runner.rig.x = 0; runner.rig.z = 0; runner.rig.yaw = 0;
    device.head = rigid([0, 1.6, 0]);

    // Controllers.
    const right = device.addController('right', [0.2, 1.3, -0.6]);
    step(); pixels = step();
    const gripErrors = off(pixels, 1, [0.2, 1.3, -0.6]);
    check('controller drawn at its grip', within(gripErrors, 1.5) && input.count === 1, { pixels: gripErrors, sources: input.count });
    // Aim at the left crate: the ray's −z is turned by yaw and pitch.
    const aim = (from: Vec3, to: Vec3): Float32Array => rigid(from, Math.atan2(from[0] - to[0], from[2] - to[2]),
      Math.atan2(to[1] - from[1], Math.hypot(to[0] - from[0], to[2] - from[2])));
    right.ray = aim([0.2, 1.3, -0.6], [-1.2, 0.3, -2.5]);
    device.select(right.source);
    const got = input.picked as Instance | null;
    check('select picks a crate', got !== null && Math.abs(got.position.x + 1.2) < 1e-6 && runner.rig.x === 0, { x: got?.position.x ?? 'none' });
    // Aim at the floor: the player moves so that the head stands over the spot.
    right.ray = aim([0.2, 1.3, -0.6], [1, 0, -1.6]);
    device.select(right.source);
    step();
    if (AR) check('select on the floor moves the player', input.picked === null, { x: runner.rig.x.toFixed(3), z: runner.rig.z.toFixed(3) });
    check('select on the floor spot', Math.abs(runner.head.position[0] - 1) < 1e-3 && Math.abs(runner.head.position[2] + 1.6) < 1e-3,
      { x: runner.head.position[0].toFixed(4), z: runner.head.position[2].toFixed(4) });
    runner.rig.x = 0; runner.rig.z = 0;

    // A hand: its joints are drawn; a pinch is thumb and index together.
    const hand = device.addHand('left', [-0.15, 1.35, -0.5]);
    step(); pixels = step();
    const joints = centre(pixels, 2, 0);
    check('hand joints drawn', joints !== null && joints.count > 100 && input.count === 2, { pixels: joints?.count ?? 0, sources: input.count });
    const open = input.pinching(hand.source);
    hand.joints.set('thumb-tip', new Float32Array(hand.joints.get('index-finger-tip')!));
    step();
    check('pinch', !open && input.pinching(hand.source), { open, closed: input.pinching(hand.source) });

    // Hidden: the device runs no frames. Blurred: it runs them. Tracking lost: nothing is drawn and nothing fails.
    const drawn = runner.drawn;
    device.setVisibility('hidden'); step(); step();
    const hidden = runner.drawn - drawn;
    device.setVisibility('visible-blurred'); step();
    const blurred = runner.drawn - drawn - hidden;
    device.setVisibility('visible');
    device.tracking = false; step();
    const lost = runner.drawn - drawn - hidden - blurred;
    device.tracking = true; step();
    check('visibility and tracking', hidden === 0 && blurred === 1 && lost === 0 && runner.drawn - drawn === 2, { hidden, blurred, lost, drawn: runner.drawn - drawn });

    // The device ends the session.
    device.lose();
    desktop();
    target.visible = false;
    desktop(); desktop();
    const after = readCanvas(canvas);
    const changed = diffImages(after, before, canvas.width).pixels;
    check('session lost, desktop back', runner.session === null && `${canvas.width}x${canvas.height}` === size && changed === 0 && device.live === 0 && input.count === 0,
      { canvas: `${canvas.width}x${canvas.height}`, pixels: changed, framebuffers: device.live, sources: input.count });

    // Back again, and out by the game's own exit, twenty times over.
    target.visible = true;
    const round = async (): Promise<boolean> => {
      await runner.enter(MODE);
      step();
      for (let i = 0; i < 50 && runner.drawn === 0; i++) { await new Promise((r) => setTimeout(r, 20)); step(); }
      const good = runner.drawn > 0 && within(off(layerPixels(), 0, TARGET));
      await runner.exit();
      desktop();
      return good;
    };
    let good = await round() ? 1 : 0;
    const memory = (): number => engine.stats.bufferBytes + engine.stats.textureBytes + engine.stats.targetBytes;
    const bytes = memory();
    for (let i = 1; i < 20; i++) good += await round() ? 1 : 0;
    check('twenty sessions', good === 20 && memory() === bytes && device.live === 0, { good, bytesFirst: bytes, bytesLast: memory(), framebuffers: device.live });
    check('clean', clean(), { gpu: engine.stats.gpuErrors, late: engine.stats.lateCompiles });

    // The last picture stays on the page: a session left running.
    await runner.enter(MODE);
    step();
    for (let i = 0; i < 50 && runner.drawn === 0; i++) { await new Promise((r) => setTimeout(r, 20)); step(); }
    harness.stats.measured = Object.fromEntries(results.map((c) => [c.name, c.measured]));
    finishChecks();
    const keep = (): void => { harness.frame++; device.step(time += 16); requestAnimationFrame(keep); };
    requestAnimationFrame(keep);
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack}` : String(e)));
