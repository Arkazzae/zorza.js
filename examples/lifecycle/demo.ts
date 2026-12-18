// mode=demo: things come and go all the time, and some are carried.
//   field    small shapes appear on a ring around the centre, grow in, spin,
//            shrink out and are despawned after a few seconds (a few spawn
//            every frame, so slots are reused continuously);
//   cart     a cart drives in a circle carrying a stack of three crates (a
//            chain of attachments) with a hoop on top whose offset turns
//            every frame; every 12 s the cart is despawned, its stack goes
//            with it (policy 'remove') and a new cart starts across the yard;
//   walker   the procedural figure walks a circle holding a lamp attached to
//            its right hand joint (policy 'detach'); every 8 s the figure is
//            despawned and removed from the animation world (its joints go
//            back to the allocator), the lamp stays where it was, and a new
//            figure picks it up a second later;
//   labels   HTML labels over the cart, the walker, the lamp, a fixed point and
//            six shapes of the field (re-bound to a new shape when theirs is
//            removed), moved by the anchor helper.
// Checks: label elements against the projected anchors (within 1 CSS px),
// anchors against an independent projection (within 0.25 CSS px), removal
// policies and stale handles, no dangling attachment rows, no style writes on
// a still frame, and that neither instance storage, the joint buffer nor the
// animation world grows after the warm-up.

import {
  lookAt,
  type Camera, type Engine, type Scene,
} from '../../src/engine.ts';
import { createLabels, type Label, type Instance } from '../../src/index.ts';
import { compileGraph, createAnimWorld, createClip, createSkeleton, type AnimInstance } from '../../src/anim/index.ts';
import { box, builder, cylinder, finish, plane, sphere, torus } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb } from '../shared/content.ts';
import { proceduralCharacter } from '../shared/procedural-character.ts';
import { check, finishChecks, harness, rng } from './harness.ts';

const FIELD = 240;          // shapes alive at most
const SPAWN_PER_FRAME = 3;
const CART_EVERY = 12;      // seconds
const WALKER_EVERY = 8;
const WARMUP = 600;         // frames before the storage sizes are taken
const CHECK_UNTIL = 1500;   // frames: checks are evaluated up to here, then reported

export async function runDemo(engine: Engine, canvas: HTMLCanvasElement, params: URLSearchParams): Promise<void> {
  const showHud = params.get('hud') !== '0' && params.get('shot') !== '1';
  const c = contentBuilder();
  const tChecker = addTexture(c, await bitmapTexture('ground', 'color', 256, checker(16, 256, [158, 152, 142], [112, 108, 100])));
  const ground = addMaterial(c, { name: 'ground', colorTexture: tChecker, roughness: 0.9 });
  const stone = addMaterial(c, { name: 'stone', color: '#aaa498', roughness: 0.8 });
  const paint = addMaterial(c, { name: 'paint', roughness: 0.5 });
  const wood = addMaterial(c, { name: 'wood', color: '#966946', roughness: 0.7 });
  const brass = addMaterial(c, { name: 'brass', color: '#e1b96e', metallic: 1, roughness: 0.3 });
  const glow = addMaterial(c, { name: 'glow', color: '#1e1e1e', emissive: [6, 4.2, 1.6], roughness: 0.5 });
  const mats = {
    body: addMaterial(c, { name: 'figure skin', color: '#d6a07a', roughness: 0.6 }),
    cloth: addMaterial(c, { name: 'figure cloth', color: '#3c5c8c', roughness: 0.8 }),
    accent: addMaterial(c, { name: 'figure accent', color: '#46281c', roughness: 0.5 }),
    eye: addMaterial(c, { name: 'figure eye', color: '#ebebe4', roughness: 0.25 }),
  };
  let b = builder(); plane(b, 44, 44, 4, 4, 22);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })) });
  b = builder(); box(b, 0.8, 1, 0.8, 1);
  const pillar = addMesh(c, finish(b, 'pillar', { material: stone }));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    addStatic(c, { mesh: pillar, position: [Math.cos(a) * 13, 1.5, Math.sin(a) * 13], scale: 3 });
  }
  const kinds: number[] = [];
  b = builder(); box(b, 0.5, 0.5, 0.5, 1); kinds.push(addMesh(c, finish(b, 'cube', { material: paint })));
  b = builder(); sphere(b, 0.3, 16, 10); kinds.push(addMesh(c, finish(b, 'ball', { material: paint })));
  b = builder(); torus(b, 0.28, 0.09, 16, 8); kinds.push(addMesh(c, finish(b, 'ring', { material: brass })));
  b = builder(); cylinder(b, 0.22, 0.5, 12, 1); kinds.push(addMesh(c, finish(b, 'can', { material: paint })));
  b = builder(); box(b, 1.8, 0.25, 1.1, 1);
  const cartMesh = addMesh(c, finish(b, 'cart', { material: wood }));
  b = builder(); box(b, 0.6, 0.6, 0.6, 1);
  const crateMesh = addMesh(c, finish(b, 'crate', { material: wood }));
  b = builder(); torus(b, 0.3, 0.07, 16, 8);
  const hoopMesh = addMesh(c, finish(b, 'hoop', { material: brass }));
  b = builder(); sphere(b, 0.09, 12, 8);
  const lampMesh = addMesh(c, finish(b, 'lamp', { material: glow }));
  const pc = proceduralCharacter();
  const figureMesh = addMesh(c, pc.mesh(mats));
  c.lights.push({
    kind: 'directional', direction: [-0.45, -1, -0.35], color: [1, 0.94, 0.85], intensity: 3, layer: 0,
    castShadows: true, shadow: { cascades: 3, distance: 45 },
  });
  c.lights.push({ kind: 'point', position: [0, 6, 0], color: [0.6, 0.7, 1], intensity: 60, range: 30, layer: 0 });
  const scene: Scene = await engine.createScene(finishContent(c), { dynamicCapacity: FIELD + 64 });
  scene.envIntensity = 0.45;
  const camera: Camera = engine.createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 6.2, 12.5, 0, 0.6, 0.5);

  const skel = createSkeleton(pc.skeleton);
  const walk = compileGraph({ layers: [{ states: { walk: 'walk' } }] }, skel, pc.clips.map((d) => createClip(skel, d)));
  const world = createAnimWorld();
  const hand = skel.index.get('hand.R')!;
  const random = rng(20261130);
  const PALETTE = [srgb(220, 90, 70), srgb(70, 150, 220), srgb(235, 200, 90), srgb(100, 190, 120), srgb(190, 120, 210)];
  const tints = PALETTE.map((tint) => ({ tint }));

  // ---- the field ------------------------------------------------------------
  const field = new Array<Instance | null>(FIELD).fill(null), born = new Float64Array(FIELD), life = new Float64Array(FIELD);
  const px = new Float64Array(FIELD), pz = new Float64Array(FIELD), spin = new Float64Array(FIELD);
  let fieldAlive = 0, spawned = 0, removed = 0;
  const staleSamples = new Array<Instance>(64);

  let staleCount = 0;
  const spawnThing = (t: number): void => {
    for (let i = 0; i < FIELD; i++) {
      if (field[i]) continue;
      field[i] = scene.add(kinds[Math.floor(random() * kinds.length)], tints[Math.floor(random() * tints.length)]);

      const a = random() * Math.PI * 2, r = 4.5 + random() * 6.5;
      px[i] = Math.cos(a) * r; pz[i] = Math.sin(a) * r; born[i] = t; life[i] = 2.5 + random() * 3; spin[i] = (random() - 0.5) * 4;
      fieldAlive++; spawned++;
      return;
    }
  };
  const updateField = (t: number): void => {
    for (let i = 0; i < FIELD; i++) {
      const h = field[i];
      if (!h) continue;

      const age = t - born[i];
      if (age >= life[i]) {
        h.remove();
        if (staleCount < staleSamples.length) staleSamples[staleCount++] = h;
        field[i] = null; fieldAlive--; removed++;

        continue;
      }
      const grow = Math.min(1, age / 0.3, (life[i] - age) / 0.3), a = spin[i] * age;
      h.position.set(px[i], 0.3 * grow + 0.15 * Math.sin(age * 3 + i), pz[i]);
      h.quaternion.set(0, Math.sin(a / 2), 0, Math.cos(a / 2)); h.scale = Math.max(0.01, grow);
    }
    for (let k = 0; k < SPAWN_PER_FRAME && fieldAlive < FIELD; k++) spawnThing(t);
  };

  // ---- the cart and its stack -----------------------------------------------
  let cart: Instance | null = null, cartBorn = 0, cartPhase = 0, carts = 0;
  let cartStack: Instance[] = [];
  const newCart = (t: number): Instance => {
    const base = scene.add(cartMesh);
    const c1 = scene.add(crateMesh, { ...tints[0], parent: base, position: [0.3, 0.42, 0], rotation: [0, Math.PI / 9, 0] });
    const c2 = scene.add(crateMesh, { ...tints[1], parent: c1, position: [-0.08, 0.6, 0.05], rotation: [0, -Math.PI / 6, 0], scale: 0.85 });
    const c3 = scene.add(crateMesh, { ...tints[2], parent: c2, position: [0.05, 0.55, -0.04], rotation: [0, 0.61, 0], scale: 0.85 });
    cartStack = [c1, c2, c3, scene.add(hoopMesh, { parent: c3, position: [0, 0.55, 0] })];

    cartBorn = t; cartPhase += Math.PI; carts++; return base;
  };

  // ---- the walker and its lamp ----------------------------------------------
  let walker: Instance | null = null, anim: AnimInstance | null = null, walkerBorn = 0, walkerGone = -1, walkers = 0;
  const lamp = scene.add(lampMesh, { castShadows: false, position: [0, 1, 0] });

  const lampOffset = { position: [0.1, -0.04, 0] };
  const newWalker = (t: number): Instance => {
    anim = world.add(skel, { graph: walk, sink: scene });
    const figure = scene.add(figureMesh, { jointOffset: anim.jointOffset });
    scene.attach(lamp._handle, figure._handle, { joint: { source: anim, index: hand }, offset: lampOffset, onParentRemoved: 'detach' });
    walkerBorn = t; walkers++; return figure;

  };

  // ---- labels ---------------------------------------------------------------
  const layer = document.getElementById('labels')!;
  const labels = createLabels(scene, { container: layer });
  const tags: Label[] = [];
  let previousWrites = 0;
  const tag = (index: number, text: string, follow: Instance | null, height: number): void => {
    tags[index]?.remove();

    const el = document.createElement('div');
    el.className = 'label';
    el.style.visibility = 'hidden';
    const span = document.createElement('span');
    span.textContent = text;
    el.append(span, document.createElement('i'));
    const point = [0, height, 0];
    tags[index] = labels.add(el, follow ? { follow, offset: point, anchor: [0, 0] } : { position: point, anchor: [0, 0] });
  };
  tag(0, 'origin', null, 0.05);
  tag(1, 'lamp', lamp, 0.15);

  // ---- checks ---------------------------------------------------------------
  let maxElementError = 0, elementSamples = 0, maxProjectionError = 0, projectionSamples = 0;
  let policyCartOk = true, policyLampOk = true, staleOk = true, rowsOk = true;
  let capacityAfterWarmup = 0, jointsAfterWarmup = 0, jointHighAfterWarmup = 0, maxAnimInstances = 0, styleWritesStill = -1;
  const st = engine.stats, dyn = scene.internal.dynamic;
  /** Where the canvas shows a world point, in CSS px: from the camera's definition in doubles, not the engine's matrices. */
  const reference = (x: number, y: number, z: number, out: number[]): void => {
    const e = camera.position, tg = camera.target;
    let fx = tg[0] - e[0], fy = tg[1] - e[1], fz = tg[2] - e[2];
    const fl = Math.hypot(fx, fy, fz); fx /= fl; fy /= fl; fz /= fl;
    let rx = -fz, rz = fx; const rl = Math.hypot(rx, rz); rx /= rl; rz /= rl;
    const ux = -rz * fy, uy = rz * fx - rx * fz, uz = rx * fy;
    const dx = x - e[0], dy = y - e[1], dz = z - e[2];
    const vx = dx * rx + dz * rz, vy = dx * ux + dy * uy + dz * uz, depth = dx * fx + dy * fy + dz * fz;
    const tn = Math.tan(camera.fovY / 2), aspect = canvas.width / canvas.height;
    out[0] = ((vx / (depth * tn * aspect)) + 1) / 2 * canvas.clientWidth;
    out[1] = (1 - vy / (depth * tn)) / 2 * canvas.clientHeight;
  };
  const refPoint = [0, 0];
  const checkAnchors = (): void => {
    const layerRect = layer.getBoundingClientRect();
    for (const label of tags) {
      if (!label || label.removed || !label.visible) continue;
      const r = label.element.getBoundingClientRect();
      maxElementError = Math.max(maxElementError, Math.abs(r.left - layerRect.left - label.x), Math.abs(r.top - layerRect.top - label.y));
      elementSamples++;
      let { x, y, z } = label.position;
      if (label.follow) {
        const t = dyn.transforms, o = label.follow.slot * 8, sc = t[o + 3], qx = t[o + 4], qy = t[o + 5], qz = t[o + 6], qw = t[o + 7];

        // The quaternion as a rotation matrix (a different formula from the engine's).
        const m = [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qw * qz), 2 * (qx * qz - qw * qy), 2 * (qx * qy - qw * qz), 1 - 2 * (qx * qx + qz * qz),
          2 * (qy * qz + qw * qx), 2 * (qx * qz + qw * qy), 2 * (qy * qz - qw * qx), 1 - 2 * (qx * qx + qy * qy)];
        const lx = x, ly = y, lz = z;
        x = t[o] + sc * (m[0] * lx + m[3] * ly + m[6] * lz); y = t[o + 1] + sc * (m[1] * lx + m[4] * ly + m[7] * lz); z = t[o + 2] + sc * (m[2] * lx + m[5] * ly + m[8] * lz);
      }
      reference(x, y, z, refPoint);
      maxProjectionError = Math.max(maxProjectionError, Math.abs(refPoint[0] - label.x), Math.abs(refPoint[1] - label.y));
      projectionSamples++;
    }
  };

  // ---- frame ----------------------------------------------------------------
  let cartRemoved: Instance | null = null;
  let removedStack: Instance[] = [];

  let lampBefore: Float32Array | null = null;
  const update = (dt: number, t: number): void => {
    updateField(t);
    // Cart: replace every CART_EVERY seconds (its stack goes with it), drive, turn the hoop's offset.
    if (!cart || t - cartBorn >= CART_EVERY) {
      if (cart) { cart.remove(); cartRemoved = cart; removedStack = cartStack; }
      cart = newCart(t);
      tag(2, 'cart', cart, 2.6);

    }
    const ca = cartPhase + (t - cartBorn) * 0.45;
    cart.position.set(Math.cos(ca) * 2.6, 0.15, Math.sin(ca) * 2.6);
    cart.quaternion.set(0, Math.sin(-ca / 2), 0, Math.cos(-ca / 2));
    const ha = t * 1.7, half = Math.sin(ha / 2) * Math.SQRT1_2;
    cartStack[3].quaternion.set(half, 0, half, Math.cos(ha / 2));

    // Walker: every WALKER_EVERY seconds it goes away (the lamp stays), and a new one comes a second later.
    if (walker !== null && t - walkerBorn >= WALKER_EVERY) {
      const s = lamp.slot * 8;
      lampBefore = dyn.transforms.slice(s, s + 8);
      walker.remove();
      world.remove(anim!);
      anim = null; walker = null; walkerGone = t;
    }
    if (walker === null && (walkerGone < 0 || t - walkerGone >= 1)) {
      walker = newWalker(t);
      tag(3, 'walker', walker, 2.05);

    }
    if (walker !== null && anim) {
      const wa = -(t - walkerBorn) * 0.42 + walkers, x = Math.cos(wa) * 6.2, z = Math.sin(wa) * 6.2;
      // Facing along the circle (the figure faces +Z in its own space).
      const yaw = -wa + Math.PI;
      walker.position.set(x, 0, z); walker.quaternion.set(0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2));
      world.setWorldTransform(anim, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
    }
    world.update(dt);
    // Field labels: a label whose shape is gone follows a new one.
    for (let k = 0; k < 6; k++) {
      if (tags[4 + k]?.follow?.alive) continue;
      const shape = field[(k * 37 + Math.floor(t * 7)) % FIELD];
      if (shape) tag(4 + k, 'shape ' + shape.slot, shape, 0.45);

    }
  };
  const hud = document.getElementById('hud')!;
  let reported = false;
  const after = (): void => {
    const frame = engine.clock.frame;
    harness.frame = frame;
    const writes = labels._table.writes - previousWrites;
    previousWrites = labels._table.writes;
    if (cartRemoved) {
      if (cartRemoved.alive || removedStack.some(item => item.alive)) policyCartOk = false;
      cartRemoved = null;

    }
    if (lampBefore) {
      // The lamp stayed (policy 'detach'), unattached, where the hand held it.
      const s = lamp.slot * 8;
      if (s < 0 || lamp.parent !== null) policyLampOk = false;
      for (let k = 0; k < 8; k++) if (!(Math.abs(dyn.transforms[s + k] - lampBefore[k]) < 1e-4)) policyLampOk = false;
      lampBefore = null;
    }
    for (let k = 0; k < staleCount; k++) if (staleSamples[k].alive) staleOk = false;
    for (const item of field) if (item && !item.alive) staleOk = false;

    // Rows: the cart's four, plus the lamp while a walker holds it.
    if (scene.attachments.count !== 4 + (walker !== null ? 1 : 0)) rowsOk = false;
    maxAnimInstances = Math.max(maxAnimInstances, world.instances.length);
    if (frame === WARMUP) { capacityAfterWarmup = dyn.capacity; jointsAfterWarmup = scene.joints.length; jointHighAfterWarmup = scene.internal.jointHigh; }
    if (frame % 30 === 0 && frame <= CHECK_UNTIL) checkAnchors();
    // The frame whose update was skipped (below): nothing moved, so the helper wrote nothing.
    if (frame === CHECK_UNTIL - 2) styleWritesStill = writes;
    if (frame >= CHECK_UNTIL && !reported) {
      reported = true;
      check('demo: label elements sit on their projected anchors (within 1 CSS px)', maxElementError < 1 && elementSamples > 50,
        { maxErrorCssPx: maxElementError, samples: elementSamples, devicePixelRatio, renderScale: st.renderScale });
      check('demo: anchors agree with an independent projection (within 0.25 CSS px)', maxProjectionError < 0.25 && projectionSamples > 100,
        { maxErrorCssPx: maxProjectionError, samples: projectionSamples, devicePixelRatio, renderScale: st.renderScale });
      check('demo: removing the cart removed its stack; removed instances stay dead, live ones keep their slots', policyCartOk && staleOk && carts >= 2, { carts, staleSampled: staleCount });
      check('demo: removing the walker left the lamp in place, detached; no dangling attachment rows', policyLampOk && rowsOk && walkers >= 3, { walkers });
      check('demo: instance storage, the joint buffer and the animation world do not grow', dyn.capacity === capacityAfterWarmup
        && scene.joints.length === jointsAfterWarmup && scene.internal.jointHigh <= jointHighAfterWarmup && maxAnimInstances <= 1,
        { capacity: dyn.capacity, capacityAfterWarmup, joints: scene.joints.length / 12, jointsAfterWarmup: jointsAfterWarmup / 12, jointHigh: scene.internal.jointHigh, maxAnimInstances });
      check('demo: the DOM helper writes nothing on a frame where no anchor moved', styleWritesStill === 0, { styleWrites: styleWritesStill });
      finishChecks();
    }
    harness.stats.lifecycle = {
      fieldAlive, spawned, removed, carts, walkers, anchorStyleWrites: writes, labelWritesTotal: labels._table.writes,
      joints: scene.joints.length / 12, jointHigh: scene.internal.jointHigh, animInstances: world.instances.length,
      instancesAlive: st.instancesAlive, instanceSlotsFree: st.instanceSlotsFree, attachmentsResolved: st.attachmentsResolved, anchorsVisible: st.anchorsVisible,
    };
    if (showHud && frame % 15 === 0) {
      hud.textContent = `instances ${st.instancesAlive} alive · ${st.instanceSlotsFree} slots free · spawned ${spawned} · removed ${removed}\n`
        + `attachments ${st.attachments} (${st.attachmentsResolved} resolved this frame) · anchors ${st.anchors} (${st.anchorsVisible} visible) · label writes ${writes}\n`
        + `carts ${carts} · walkers ${walkers} · joints in use ${scene.internal.jointHigh} · cpu ${st.cpuMean.total.toFixed(3)} ms (lifecycle ${st.cpuMean.lifecycle.toFixed(3)})`;
    }
  };
  // One frame with no update at all (nothing moves, the camera is fixed): the anchor helper must write nothing.
  const updateOrHold = (dt: number, t: number): void => {
    if (engine.clock.frame === CHECK_UNTIL - 2) return;
    update(dt, t);
  };
  engine.start(scene, camera, updateOrHold, after);
}
