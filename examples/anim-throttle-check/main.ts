// GPU check of the animation throttle (zorzajs/anim createAnimThrottle, AnimWorld.setInterval), on either backend
// (?backend=webgl2). The expectation never comes from the throttled path's own picture: it is the ordinary full-rate
// path drawn with each pose arriving on the frames the throttle posed.
//
//   flat          12 characters at interval 4: 3 posed on every frame after the first, each on every 4th one.
//   held          a held character's joint rows and model matrices stay to the bit.
//   drawn         TAA and shadows on, the characters walking, a box in each one's hand: every frame equals, to the
//                 pixel, a full-rate run whose joints and sockets take each pose on the same frames. So the motion
//                 vectors are those of the pose drawn before, the box sits on the drawn skin and the shadow is its own.
//   sensitive     the same reference with every pose one frame late does differ (the comparison can fail).
//   picture       the default steps against full rate over a crowd 4 to 60 m away: the pixels that differ (reported,
//                 bounded loosely: a held pose is a picture error by design).
// ?report=1 prints every check's numbers, ?bench=1&count=N times a crowd instead: blocks of full rate, throttled and full rate again (the control) in one page.
//
//   node tools/build.ts && node tools/shot.ts --page examples/anim-throttle-check/index.html --frames 3 [--url-params backend=webgl2]

import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { compileGraph, createAnimThrottle, createAnimWorld, createClip, createSkeleton, type AnimInstance, type AnimWorld } from '../../src/anim/index.ts';
import type { Camera, Scene, SceneContent } from '../../src/engine.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, frames, harness } from '../lifecycle/harness.ts';
import { proceduralCharacter } from '../shared/procedural-character.ts';
import { finish, open, read, reportError, tick, type Opened } from '../shared/temporal-page.ts';

const W = 320, H = 240, DT = 1 / 60;
const params = new URLSearchParams(location.search);

const pc = proceduralCharacter();
const skeleton = createSkeleton(pc.skeleton);
const walk = compileGraph({ layers: [{ states: { walk: 'walk' } }] }, skeleton, pc.clips.map((d) => createClip(skeleton, d)));
const JOINTS = skeleton.jointCount;
const HAND = skeleton.names.indexOf('hand.R');

const geometry = (name: string, g: ReturnType<typeof boxGeometry>, material: number) =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

function content(): SceneContent {
  return {
    meshes: [
      geometry('floor', boxGeometry(200, 0.1, 200), 0), pc.mesh({ body: 1, cloth: 2, accent: 3, eye: 4 }),
      geometry('held', boxGeometry(0.12, 0.5, 0.12), 3),
    ],
    materials: [
      { name: 'floor', color: [0.4, 0.4, 0.4], roughness: 0.9 }, { name: 'skin', color: [0.85, 0.3, 0.55], roughness: 0.6 },
      { name: 'cloth', color: [0.15, 0.3, 0.9], roughness: 0.8 }, { name: 'accent', color: [0.9, 0.6, 0.1], roughness: 0.5 },
      { name: 'eye', color: [0.95, 0.95, 0.9], roughness: 0.3 },
    ],
    statics: [{ mesh: 0, position: [0, -0.05, 0] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.5], color: [1, 1, 1], intensity: 2.5, castShadows: true }],
  } as unknown as SceneContent;
}

/** Character i's place on frame f: it walks sideways, as root motion would move it. */
type Place = (i: number, f: number) => readonly [number, number];
const near: Place = (i, f) => [-3 + (i % 4) * 2 + f * 0.02, -(i >> 2) * 2];
const far: Place = (i) => { const d = 4 + 56 * ((i * 0.7548777) % 1); return [(((i * 0.5698403) % 1) - 0.5) * d * 0.8, 5 - d]; };

interface Source { model: Float64Array; version: number; owner: { version: number }; skeleton: typeof skeleton }

interface Crowd {
  readonly o: Opened;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly handles: Instance[];
  readonly offsets: number[];
  readonly world: AnimWorld;
  readonly anims: AnimInstance[];
}

/** `drawn`: the world writes the scene's joints itself. Otherwise it writes its own, and the page copies them over. */
async function crowd(count: number, place: Place, taa: boolean, drawn: boolean, w = W, h = H, hand = true) {
  const o = await open(w, h);
  o.engine.post.taa = taa;
  const scene = await o.engine.createScene(content(), { mergeStatics: false, maxInstances: count * 2 + 16 } as Parameters<typeof o.engine.createScene>[1]);
  const camera = o.engine.createCamera();
  lookAt(camera, 0, 3, 5, 0, 0.8, -3);
  const world = createAnimWorld();
  const shadowSink = { joints: new Float32Array(count * JOINTS * 12), high: 0, markJoints() {}, allocateJoints(n: number) { const first = this.high; this.high += n; return first; } };
  const handles: Instance[] = [], offsets: number[] = [], anims: AnimInstance[] = [], sources: Source[] = [];
  const owner = { version: 0 };
  for (let i = 0; i < count; i++) {
    const anim = world.add(skeleton, { graph: walk, sink: drawn ? scene : shadowSink });
    anim.graph!.layers[0].phase = (i * 0.618034) % 1;
    const offset = drawn ? anim.jointOffset : scene.allocateJoints(JOINTS);
    const [x, z] = place(i, 0);
    const handle = scene.add(1, { jointOffset: offset, position: [x, 0, z] });
    const source: Source = { model: new Float64Array(anim.model), version: 0, owner, skeleton };
    if (hand) scene.add(2, { parent: { owner: handle, source: drawn ? anim : source, index: HAND } });
    handles.push(handle); offsets.push(offset); anims.push(anim); sources.push(source);
  }
  const frame = (f: number, update: () => void): void => {
    o.engine.frame(scene, camera, f * DT * 1000, () => {
      for (let i = 0; i < count; i++) {
        const [x, z] = place(i, f);
        handles[i].position.set(x, 0, z);
        world.setWorldTransform(anims[i], x, 0, z, 0, 0, 0, 1, 1);
      }
      update();
    });
  };
  /** Full-rate reference: character i's pose of this update goes to the scene and its socket. */
  const show = (i: number): void => {
    const first = anims[i].jointOffset * 12;
    scene.joints.set(shadowSink.joints.subarray(first, first + JOINTS * 12), offsets[i] * 12);
    scene.markJoints(offsets[i], JOINTS);
    sources[i].model.set(anims[i].model);
    sources[i].version++;
    owner.version++;
  };
  return { o, scene, camera, handles, offsets, world, anims, frame, show };
}

function close(c: Crowd): void {
  c.scene.destroy();
  c.o.close();
}

async function behaviour(): Promise<void> {
  const COUNT = 12, FRAMES = 24;
  const held = await crowd(COUNT, near, true, true);
  for (const a of held.anims) held.world.setInterval(a, 4);
  const posed: boolean[][] = [], images: Uint8ClampedArray[] = [];
  const counts: number[] = [];
  let changedWhileHeld = 0;
  const versions = held.anims.map((a) => a.version);
  const rows = held.anims.map(() => new Float32Array(JOINTS * 12));
  const models = held.anims.map((a) => new Float64Array(a.model));
  for (let f = 0; f < FRAMES; f++) {
    held.frame(f, () => held.world.update(DT));
    images.push(read(held.o));
    const now = held.anims.map((a, i) => a.version !== versions[i]);
    posed.push(now);
    counts.push(held.world.stats.evaluated);
    for (let i = 0; i < COUNT; i++) {
      const a = held.anims[i], first = a.jointOffset * 12, joints = held.scene.joints.subarray(first, first + JOINTS * 12);
      if (!now[i] && (joints.some((v, k) => v !== rows[i][k]) || a.model.some((v, k) => v !== models[i][k]))) changedWhileHeld++;
      rows[i].set(joints); models[i].set(a.model); versions[i] = a.version;
    }
  }
  const late = held.o.engine.stats.lateCompiles, gpu = held.o.engine.stats.gpuErrors;
  close(held);
  const every4 = held.anims.every((_, i) => {
    const at = posed.map((p, f) => (p[i] ? f : -1)).filter((f) => f > 0);
    return at.every((f, k) => k === 0 || f - at[k - 1] === 4) && at.length >= 5;
  });
  check('flat: 3 of 12 posed on every frame after the first', counts[0] === COUNT && counts.slice(1).every((n) => n === 3) && every4,
    { first: counts[0], least: Math.min(...counts.slice(1)), most: Math.max(...counts.slice(1)), every4 });
  check('held: rows and model matrices unchanged', changedWhileHeld === 0, { changedWhileHeld });

  const compare = async (delay: number) => {
    const full = await crowd(COUNT, near, true, false);
    let pixels = 0, maxDiff = 0;
    for (let f = 0; f < FRAMES; f++) {
      full.frame(f, () => {
        full.world.update(DT);
        const due = posed[f - delay];
        if (f === 0) for (let i = 0; i < COUNT; i++) full.show(i);
        else if (due !== undefined && f - delay > 0) for (let i = 0; i < COUNT; i++) if (due[i]) full.show(i);
      });
      const d = diffImages(images[f], read(full.o), W);
      pixels += d.pixels; maxDiff = Math.max(maxDiff, d.maxDiff);
    }
    close(full);
    return { pixels, maxDiff };
  };
  const same = await compare(0);
  check('drawn: equals the full-rate path posed on the same frames (TAA, shadows, sockets)', same.pixels === 0, same);
  const late1 = await compare(1);
  check('sensitive: one frame late differs', late1.pixels > 50, late1);
  check('no late compiles or GPU errors', late === 0 && gpu === 0, { late, gpu });
}

async function picture(): Promise<void> {
  const COUNT = 60, AT = 61, w = 960, h = 540;
  const run = async (throttled: boolean) => {
    const c = await crowd(COUNT, far, false, true, w, h, false);
    const throttle = createAnimThrottle();
    if (throttled) for (const a of c.anims) throttle.add(a);
    const images: Uint8ClampedArray[] = [];
    for (let f = 0; f < AT + 4; f++) {
      c.frame(f, () => { throttle.update(c.camera); c.world.update(DT); });
      if (f >= AT) images.push(read(c.o));
    }
    const at = [0, 0, 0, 0];
    for (const a of c.anims) at[a.interval - 1]++;
    close(c);
    return { images, at };
  };
  const full = await run(false), held = await run(true);
  let pixels = 0, maxDiff = 0;
  full.images.forEach((image, k) => {
    const d = diffImages(image, held.images[k], w, 8);
    pixels = Math.max(pixels, d.pixels); maxDiff = Math.max(maxDiff, d.maxDiff);
  });
  check('picture: the default steps against full rate', held.at[0] < COUNT && pixels > 0 && pixels < w * h * 0.01,
    { atIntervals1234: held.at.join('/'), worstFramePixelsOver8: pixels, ofPixels: w * h, maxDiff });
}

async function bench(count: number): Promise<void> {
  const c = await crowd(count, far, true, true, 1280, 720, false);
  const throttle = createAnimThrottle();
  const WARM = 60, BLOCK = 180, names = ['full', 'throttled', 'fullAgain'];
  const samples = names.map(() => ({ anim: [] as number[], cpu: [] as number[], kib: [] as number[], gpu: [] as number[], frame: [] as number[] }));
  let f = 0, last = 0, anim = 0, block = -1;
  await frames((now) => {
    const next = Math.floor(f / (WARM + BLOCK)), k = next % 3;
    if (next !== block) {
      block = next;
      if (k === 1) for (const a of c.anims) throttle.add(a);
      else for (const a of c.anims) throttle.remove(a);
    }
    c.frame(f, () => {
      const t0 = performance.now();
      throttle.update(c.camera);
      c.world.update(DT);
      anim = performance.now() - t0;
    });
    if (f % (WARM + BLOCK) >= WARM) {
      const s = c.o.engine.stats, out = samples[k];
      out.anim.push(anim); out.cpu.push(s.cpuMs.total); out.kib.push(s.uploadBytes / 1024); out.gpu.push(s.gpuMs.total); out.frame.push(now - last);
    }
    last = now;
    return ++f < 9 * (WARM + BLOCK);
  });
  const median = (xs: number[]) => +xs.sort((a, b) => a - b)[xs.length >> 1].toFixed(3);
  harness.stats.bench = {
    count, backend: c.o.engine.backend,
    ...Object.fromEntries(names.map((name, k) => [name, {
      animMs: median(samples[k].anim), engineCpuMs: median(samples[k].cpu), uploadKiB: median(samples[k].kib), gpuMs: median(samples[k].gpu), frameMs: median(samples[k].frame),
    }])),
  };
  close(c);
  console.log(JSON.stringify(harness.stats.bench));
}

try {
  if (params.get('bench') === '1') await bench(Number(params.get('count') ?? 200));
  else { await behaviour(); await picture(); }
  finish();
  tick();
} catch (e) {
  reportError(e);
}
