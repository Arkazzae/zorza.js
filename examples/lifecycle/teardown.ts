// mode=teardown: scenes built and destroyed again and again (ARCHITECTURE §10,
// scene.destroy and engine.destroy). Each cycle builds one scene holding every
// kind of GPU object a scene can own: decoded and generated textures with
// mips, merged and instanced statics, a blended and a skinned mesh, lightmaps,
// a shadowed spot, point and directional light (atlases, view buffers, depth
// bundles) and enough lights for clusters. It spawns past every initial
// capacity, so instance, item, joint and caster storage grow, renders a few
// frames, reads the canvas and destroys the scene. Checks:
//   - after each destroy, engine.stats texture, render-target and buffer bytes
//     equal what they were before that scene was created, to the byte;
//   - from the second cycle on, the pipeline count does not change and
//     lateCompiles stays 0;
//   - the last frame of every cycle is the first cycle's (but for STRAY);
//   - a second engine on its own canvas builds and draws a scene and is
//     destroyed: its counters go to 0, its calls then throw, no GPU error.
// The page is ready after WARM cycles; the cycles then go on through the run
// of tools/shot.ts, so its heap figure (after a forced GC, before and after
// the run) spans create/destroy cycles. A failed check during the run sets
// __zorza.error. __zorza.frame advances every animation frame, also while a
// scene loads.
//   node tools/shot.ts --page examples/lifecycle/index.html --url-params "mode=teardown" --frames 600

import { lookAt, createEngine, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { BackendPreference } from '../../src/gpu/backend.ts';
import { toHalf } from '../../src/gpu/resources.ts';
import { box, builder, capsule, finish, plane, sphere } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker, pngTexture, rivetNormal, ormRamp } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent } from '../shared/content.ts';
import { check, diffImages, fail, finishChecks, frames, harness, readCanvas } from './harness.ts';

const WARM = 6;
const FRAMES = 4;
const SPAWN = 300;
const QUIET = 60;
/**
 * Pixels that may differ by one level of 255. Two of 14 runs among the other pages on WebGL 2 (NVIDIA, 29 December 2026)
 * had one such pixel, the same one at the same cycle; 2,200 cycles of the page alone had none. The cause is not known.
 */
const STRAY = 4;

async function buildContent(): Promise<SceneContent> {
  const c = contentBuilder();
  const tFloor = addTexture(c, await pngTexture('floor', 'color', 256, checker(8, 256, [196, 190, 180], [150, 144, 136])));
  const tNormal = addTexture(c, await bitmapTexture('rivets', 'normal', 128, rivetNormal(128, 4, 0.6)));
  const tOrm = addTexture(c, await bitmapTexture('orm', 'orm', 128, ormRamp(128, 4)));
  const floor = addMaterial(c, { name: 'floor', colorTexture: tFloor, normalTexture: tNormal, ormTexture: tOrm, roughness: 0.8 });
  const stone = addMaterial(c, { name: 'stone', color: '#968c80', roughness: 0.7 });
  const glass = addMaterial(c, { name: 'glass', color: [0.6, 0.8, 1], alpha: 0.35, alphaMode: 'blend', roughness: 0.1 });
  const cloth = addMaterial(c, { name: 'cloth', colorTexture: tFloor, alphaMode: 'mask', doubleSided: true, color: '#be4632' });
  let b = builder(); plane(b, 24, 24, 4, 4, 6, true);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: floor })), lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } });
  b = builder(); box(b, 1, 1, 1, 1);
  const crate = addMesh(c, finish(b, 'crate', { material: stone }));
  for (let i = 0; i < 6; i++) addStatic(c, { mesh: crate, position: [-5 + i * 2, 0.5, -4] });
  b = builder(); sphere(b, 1.2, 24, 16);
  addStatic(c, { mesh: addMesh(c, finish(b, 'dome', { material: stone })), position: [4, 1.2, 2], castShadows: false });
  b = builder(); box(b, 0.8, 1.6, 0.1, 1);
  addMesh(c, finish(b, 'pane', { material: glass }));
  b = builder(); capsule(b, 0.25, 1.7, 16, 12, true);
  addMesh(c, finish(b, 'figure', { material: cloth, layout: 'skinned' }));
  c.lights.push(
    { kind: 'spot', position: [-3, 6, 4], direction: [0.4, -1, -0.6], color: [1, 0.92, 0.8], intensity: 180, range: 22, innerAngle: 0.5, outerAngle: 0.8, layer: 0, castShadows: true },
    { kind: 'point', position: [3, 3, -1], color: [1, 0.7, 0.45], intensity: 40, range: 9, layer: 0, castShadows: true },
    { kind: 'directional', direction: [-0.45, -0.75, -0.5], color: [1, 0.96, 0.9], intensity: 1.5, layer: 0, castShadows: true },
  );
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    c.lights.push({ kind: 'point', position: [Math.cos(a) * 7, 0.6, Math.sin(a) * 7], color: [0.5 + 0.5 * Math.cos(a), 0.6, 0.5 + 0.5 * Math.sin(a)], intensity: 6, range: 3.5, layer: 0 });
  }
  const LM = 16, data = new Uint16Array(LM * LM * 4);
  for (let y = 0; y < LM; y++) for (let x = 0; x < LM; x++) {
    const k = 0.03 + 0.03 * (x / LM), o = (y * LM + x) * 4;
    data[o] = toHalf(k); data[o + 1] = toHalf(k * 0.9); data[o + 2] = toHalf(k * 0.8); data[o + 3] = toHalf(1);
  }
  return finishContent(c, { lightmaps: { width: LM, height: LM, layersPerAtlas: 1, atlasCount: 1, data } });
}

/** Spawns past every initial capacity (dynamicCapacity 4, jointCapacity 8): instances, items and joints grow. */
function populate(scene: Scene): void {
  for (let i = 0; i < SPAWN; i++) {
    const h = scene.add(i % 5 === 0 ? 'pane' : 'crate');
    const x = (i % 20) - 9.5, z = Math.floor(i / 20) * 0.9 - 2;
    h.position.set(x * 0.9, 0.25, z);
    h.quaternion.set(0, Math.sin(i * 0.3), 0, Math.cos(i * 0.3));
    h.scale = 0.4;
  }
  for (let i = 0; i < 3; i++) {
    const joints = scene.allocateJoints(120);
    const fig = scene.add('figure', { jointOffset: joints });
    fig.position.set(-2 + i * 2, 0, 3);
  }
}

const bytes = (e: Engine): number[] => [e.stats.textureBytes, e.stats.targetBytes, e.stats.bufferBytes];
const same = (a: number[], b: number[]): boolean => a.every((v, i) => v === b[i]);

/**
 * Draws until the engine has issued no pipeline for QUIET frames. The first frame queues those of the effects whose
 * setting is off, one a frame, so a count taken a few frames after it is not yet the count the engine stays at.
 */
async function settle(engine: Engine, content: SceneContent, camera: Camera): Promise<void> {
  const scene = await engine.createScene(content, { dynamicCapacity: 4, jointCapacity: 8 });
  let count = -1, quiet = 0, drawn = 0;
  await frames((now) => {
    engine.frame(scene, camera, now);
    quiet = engine.stats.pipelines === count ? quiet + 1 : 0;
    count = engine.stats.pipelines;
    return quiet < QUIET && ++drawn < 600;
  });
  scene.destroy();
}

export async function runTeardown(engine: Engine, canvas: HTMLCanvasElement, backend: BackendPreference): Promise<void> {
  const content = await buildContent();
  engine.post.dither = 0;
  const camera: Camera = engine.createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 7, 13, 0, 0.5, 0);
  // __zorza.frame advances with every animation frame, also while a scene builds (tools/shot.ts waits on it).
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);

  let reference: Uint8ClampedArray | null = null;
  let pipelines = -1;
  const report = { cycles: 0, cyclesAfterReady: 0, failures: 0, lastBytes: [0, 0, 0], pipelines: 0 };
  harness.stats.teardown = report;

  /** 'warm' checks nothing, 'check' records checks, 'run' (after ready) fails the page on a mismatch. */
  const cycle = async (as: 'warm' | 'check' | 'run'): Promise<void> => {
    const before = bytes(engine);
    const scene = await engine.createScene(content, { dynamicCapacity: 4, jointCapacity: 8 });
    scene.envIntensity = 0.4;
    populate(scene);
    let k = 0, px: Uint8ClampedArray | null = null;
    await frames((now) => {
      engine.frame(scene, camera, now);
      if (++k === FRAMES) { px = readCanvas(canvas); return false; }
      return true;
    });
    const grown = bytes(engine);
    scene.destroy();
    const after = bytes(engine);
    report.cycles++;
    report.lastBytes = after;
    report.pipelines = engine.stats.pipelines;
    if (pipelines < 0) pipelines = engine.stats.pipelines;
    if (reference === null) reference = px!;
    const d = diffImages(px!, reference, canvas.width);
    const results: [string, boolean, Record<string, number | string | boolean>][] = [
      ['counters back to the byte after destroy', same(after, before), { before: before.join('/'), grown: grown.join('/'), after: after.join('/') }],
      ['pipeline count unchanged, no late compile', engine.stats.pipelines === pipelines && engine.stats.lateCompiles === 0,
        { pipelines: engine.stats.pipelines, first: pipelines, lateCompiles: engine.stats.lateCompiles }],
      ['last frame equals the first cycle\'s', d.pixels === 0 || (d.maxDiff === 1 && d.pixels <= STRAY), { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at }],
    ];
    if (as === 'warm') return;
    for (const [name, pass, measured] of results) {
      if (as === 'check') check(`cycle ${report.cycles}: ${name}`, pass, measured);
      else if (!pass) { report.failures++; fail(`cycle ${report.cycles}: ${name} ${JSON.stringify(measured)}`); }
    }
  };

  await settle(engine, content, camera);
  // The first cycle allocates what the engine creates on its first frames (render targets, the bloom chain).
  for (let i = 0; i < WARM; i++) await cycle(i === 0 ? 'warm' : 'check');
  await secondEngine(content, backend);
  finishChecks();
  if (harness.error) return;
  // Go on while tools/shot.ts measures: its heap growth spans these cycles.
  for (;;) {
    await cycle('run');
    report.cyclesAfterReady++;
    if (harness.error) return;
  }
}

/** A second engine on a canvas of its own: built, drawn, destroyed; its counters go to 0 and its calls then throw. */
async function secondEngine(content: SceneContent, backend: BackendPreference): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 180;
  let gpuErrors = 0;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: () => { gpuErrors++; } });
  const scene = await engine.createScene(content, { dynamicCapacity: 4, jointCapacity: 8 });
  populate(scene);
  const camera = engine.createCamera();
  lookAt(camera, 0, 7, 13, 0, 0.5, 0);
  let k = 0;
  await frames((now) => { engine.frame(scene, camera, now); return ++k < 3; });
  // Errors of those frames arrive asynchronously: give them a few frames before the listener goes.
  await frames(() => ++k < 10);
  const held = bytes(engine);
  engine.destroy();
  let frameThrew = false, createRejected = false;
  try { engine.frame(scene, camera, 0); } catch { frameThrew = true; }
  try { await engine.createScene(content); } catch { createRejected = true; }
  engine.destroy();
  check('second engine: destroy releases everything, later calls throw, no GPU error',
    same(bytes(engine), [0, 0, 0]) && held[2] > 0 && scene.destroyed && engine.destroyed && frameThrew && createRejected && gpuErrors === 0,
    { held: held.join('/'), after: bytes(engine).join('/'), frameThrew, createRejected, gpuErrors });
}
