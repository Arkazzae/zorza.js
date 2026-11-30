// mode=shadow: a removed shadow caster leaves no shadow, with the static
// shadow cache on (ARCHITECTURE §7 Shadows, §15). A spot light with shadows
// over a floor and two static blocks; two tall dynamic casters, X and Y.
//   1. X is despawned. The image afterwards must equal a scene in which X
//      never existed (only Y).
//   2. X comes back; then, in one frame, X is despawned and Z spawned
//      elsewhere in the same light's view, so the view's caster count does
//      not change. The image must equal a scene holding only Y and Z.
//   3. X is despawned while W, hidden until then, is shown in the same frame:
//      the count does not change and no caster moved, so only the removed
//      caster's sphere (invalidateRemoved) refreshes the view.
//   4. A caster is hidden while W is shown in the same frame (the hiding
//      counterpart of 3, the same defect for setVisible).
//   5. X moves out of the light's reach (and out of the picture) while W is
//      shown in the same frame: nothing was removed, the count does not
//      change and the caster that moved is no longer in the view, so only
//      W's mark as changed (DynamicSet.markChanges) refreshes the view.
// Since a shown caster is marked, cases 3 and 4 are caught twice: by the
// removed caster's sphere and by W's mark. Each case is also run with what
// catches it switched off (ShadowSystem.trackRemovals, DynamicSet.markChanges),
// where the image must differ from the reference: so they show that the
// check fails without them.
// The screenshot shows the scene at the end of 2: X gone, Y and Z standing.

import { lookAt, type Camera, type Engine, type Scene } from '../../src/engine.ts';
import { box, builder, finish, plane } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb } from '../shared/content.ts';
import { check, diffImages, finishChecks, frames, harness, meanLuma, readCanvas } from './harness.ts';

const SETTLE = 12;

export async function runShadowCheck(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const c = contentBuilder();
  const tFloor = addTexture(c, await bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [200, 196, 188], [170, 166, 158])));
  const floor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.85 });
  const block = addMaterial(c, { name: 'block', baseColorFactor: srgb(150, 140, 128), roughnessFactor: 0.8 });
  const red = addMaterial(c, { name: 'red', baseColorFactor: srgb(190, 60, 45), roughnessFactor: 0.5 });
  let b = builder(); plane(b, 16, 16, 4, 4, 8);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: floor })) });
  b = builder(); box(b, 1, 1, 1, 1);
  const cube = addMesh(c, finish(b, 'block', { material: block }));
  addStatic(c, { mesh: cube, position: [-3, 0.5, -2] });
  addStatic(c, { mesh: cube, position: [3.2, 0.75, -1.5], scale: 1.5 });
  b = builder(); box(b, 0.5, 2.4, 0.5, 1);
  const post = addMesh(c, finish(b, 'post', { material: red }));
  c.lights.push({
    kind: 'spot', position: [1, 7, 4], direction: [-0.15, -1, -0.5], color: [1, 0.92, 0.8], intensity: 260, range: 20,
    innerAngle: 0.6, outerAngle: 0.85, layer: 0, castShadows: true,
  });
  const content = finishContent(c);
  engine.post.dither = 0;
  const camera: Camera = engine.createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 6, 9, 0, 0.5, 0);
  // `away` is behind the camera and 56 m from the light (range 20).
  const P = { X: [-1.2, 1.2, 0.6], Y: [1.6, 1.2, -0.4], Z: [0.2, 1.2, -2.6], away: [0, 1.2, 60] };
  const place = (scene: Scene, h: number, p: number[]): void => scene.setTransform(h, p[0], p[1], p[2], 0, 0, 0, 1, 1);

  const run = async (scene: Scene, n: number, step?: (k: number) => void): Promise<Uint8ClampedArray> => {
    let k = 0, px: Uint8ClampedArray | null = null;
    await frames((now) => {
      engine.frame(scene, camera, now, step ? () => step(k) : undefined);
      harness.frame++;
      if (++k === n) { px = readCanvas(canvas); return false; }
      return true;
    });
    return px!;
  };

  const scene = await engine.createScene(content, { dynamicCapacity: 8 });
  scene.envIntensity = 0.15;
  const y = scene.spawn(post);
  place(scene, y, P.Y);
  let x = scene.spawn(post);
  place(scene, x, P.X);
  const withX = await run(scene, SETTLE);
  // 1. Remove X.
  const removed = await run(scene, SETTLE, (k) => { if (k === 0) scene.despawn(x); });
  const shadowStats = { hits: engine.stats.shadowCacheHits, misses: engine.stats.shadowCacheMisses, views: engine.stats.shadowViews };
  // 2. X again, then X out and Z in during one frame.
  x = scene.spawn(post);
  place(scene, x, P.X);
  await run(scene, SETTLE);
  let z = 0;
  const swapped = await run(scene, SETTLE, (k) => {
    if (k !== 0) return;
    scene.despawn(x);
    z = scene.spawn(post);
    place(scene, z, P.Z);
  });

  // References: scenes where X never existed.
  const onlyY = await engine.createScene(content, { dynamicCapacity: 8 });
  onlyY.envIntensity = scene.envIntensity;
  place(onlyY, onlyY.spawn(post), P.Y);
  const refY = await run(onlyY, SETTLE);
  const yAndZ = await engine.createScene(content, { dynamicCapacity: 8 });
  yAndZ.envIntensity = scene.envIntensity;
  place(yAndZ, yAndZ.spawn(post), P.Y);
  place(yAndZ, yAndZ.spawn(post), P.Z);
  const refYZ = await run(yAndZ, SETTLE);

  // 3 to 5: a caster goes (despawned, hidden, or moved away) while W, hidden so far, is shown, in one frame.
  const swap = async (how: 'despawn' | 'hide' | 'move', removals: boolean, marks: boolean): Promise<Uint8ClampedArray> => {
    const sc = await engine.createScene(content, { dynamicCapacity: 8 });
    sc.envIntensity = scene.envIntensity;
    sc.internal.shadows.trackRemovals = removals;
    sc.internal.dynamic.markChanges = marks;
    place(sc, sc.spawn(post), P.Y);
    const gone = sc.spawn(post);
    place(sc, gone, P.X);
    const w = sc.spawn(post, { visible: false });
    place(sc, w, P.Z);
    await run(sc, SETTLE);
    return run(sc, SETTLE, (k) => {
      if (k !== 0) return;
      if (how === 'despawn') sc.despawn(gone); else if (how === 'hide') sc.setVisible(gone, false); else place(sc, gone, P.away);
      sc.setVisible(w, true);
    });
  };
  const diff = async (how: 'despawn' | 'hide' | 'move', removals: boolean, marks: boolean): Promise<number> => diffImages(await swap(how, removals, marks), refYZ, canvas.width, 0).pixels;
  const d3 = diffImages(await swap('despawn', true, true), refYZ, canvas.width, 0);
  const d4 = diffImages(await swap('hide', true, true), refYZ, canvas.width, 0);
  const d5 = diffImages(await swap('move', true, true), refYZ, canvas.width, 0);
  // Differing pixels with removal tracking off, with the marks off, and with both off.
  const off = async (how: 'despawn' | 'hide' | 'move'): Promise<{ withoutTracking: number; withoutMarks: number; withoutBoth: number }> =>
    ({ withoutTracking: await diff(how, false, true), withoutMarks: await diff(how, true, false), withoutBoth: await diff(how, false, false) });
  const off3 = await off('despawn'), off4 = await off('hide'), off5 = await off('move');

  // Where X's shadow fell: the floor behind it, away from the light (screen rectangle found from the difference).
  const w = canvas.width, h = canvas.height;
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let i = 0; i < withX.length; i += 4) {
    if (Math.abs(withX[i] - refY[i]) + Math.abs(withX[i + 1] - refY[i + 1]) > 30) {
      const px = (i / 4) % w, py = Math.floor(i / 4 / w);
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
  }
  const d1 = diffImages(removed, refY, w, 0), d2 = diffImages(swapped, refYZ, w, 0);
  check('shadow: after the caster is despawned the image equals a scene where it never existed', d1.pixels === 0,
    { differingPixels: d1.pixels, maxChannelDiff: d1.maxDiff, at: d1.at, shadowCacheHits: shadowStats.hits, shadowCacheMisses: shadowStats.misses, views: shadowStats.views });
  check('shadow: a caster removed and another spawned in the same view in one frame: equal to the scene holding only the survivors', d2.pixels === 0,
    { differingPixels: d2.pixels, maxChannelDiff: d2.maxDiff, at: d2.at });
  check('shadow: a caster despawned while a hidden one is shown in the same view in one frame: equal to the survivors; differs without removal tracking and marks',
    d3.pixels === 0 && off3.withoutBoth > 0, { differingPixels: d3.pixels, ...off3, at: d3.at });
  check('shadow: a caster hidden while a hidden one is shown in the same view in one frame: equal to the survivors; differs without removal tracking and marks',
    d4.pixels === 0 && off4.withoutBoth > 0, { differingPixels: d4.pixels, ...off4, at: d4.at });
  check('shadow: a caster moved out of the light\'s reach while a hidden one is shown in the same view in one frame: equal to the survivors; differs without marks',
    d5.pixels === 0 && off5.withoutMarks > 0, { differingPixels: d5.pixels, ...off5, at: d5.at });
  check('shadow: the static shadow cache was in use', shadowStats.hits > 0 && scene.internal.shadows.cacheEnabled, shadowStats);
  harness.stats.shadow = {
    region: [x0, y0, x1, y1],
    lumaWithCaster: meanLuma(withX, w, x0, y0, x1 + 1, y1 + 1), lumaAfterRemoval: meanLuma(removed, w, x0, y0, x1 + 1, y1 + 1),
    lumaNeverExisted: meanLuma(refY, w, x0, y0, x1 + 1, y1 + 1),
  };
  // Back to the scene after removal for the screenshot (X gone, Y and Z standing).
  void frames((now) => { engine.frame(scene, camera, now); harness.frame++; return true; });
  harness.stats.done = true;
  finishChecks();
}
