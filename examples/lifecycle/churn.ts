// mode=churn: the steady-churn measurement (ARCHITECTURE §15). A field of
// LIVE instances of four kinds (one with two submeshes, one blended) under a
// shadow-casting sun. After a warm-up the page runs interleaved blocks of
// three variants, so all of them see the same machine state:
//   none     nothing changes;
//   rewrite  CHURN random instances get a new transform and tint: the cost of
//            writing new instances' data (and uploading it) without any
//            lifecycle work;
//   churn    CHURN random instances are despawned and CHURN new ones spawned
//            with a new transform and tint.
// It then checks that nothing grew after the warm-up, that every stale
// handle is rejected (and a write through one changes nothing), and that the
// image equals a fresh scene holding only the final live instances.
//
// The frame loop is allocation-free, the page's own code included (an
// integer random generator, preallocated tables), so the heap growth
// tools/shot.ts reports is the engine's.

import { lookAt, type Camera, type Engine, type Scene, type SpawnOptions } from '../../src/engine.ts';
import { box, builder, beginSubmesh, cylinder, finish, plane, sphere } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb } from '../shared/content.ts';
import { check, checks, diffImages, finishChecks, frames, harness, readCanvas } from './harness.ts';

const PALETTE = [srgb(220, 90, 70), srgb(70, 150, 220), srgb(235, 200, 90), srgb(100, 190, 120), srgb(200, 200, 210)];
const BLOCK = 60, SKIP = 10, WARMUP = 180;

export async function runChurn(engine: Engine, canvas: HTMLCanvasElement, params: URLSearchParams): Promise<void> {
  const LIVE = Number(params.get('live') ?? 50000), CHURN = Number(params.get('churn') ?? 2000);
  const CHURN_FRAMES = Number(params.get('churnframes') ?? 600);
  // Profiling aid: variant=0|1|2 runs only that variant (the timing comparison then means nothing).
  const forced = Number(params.get('variant') ?? -1);
  const c = contentBuilder();
  const tChecker = addTexture(c, await bitmapTexture('ground', 'baseColor', 256, checker(16, 256, [150, 146, 138], [104, 100, 94])));
  const ground = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const matte = addMaterial(c, { name: 'matte', roughnessFactor: 0.6 });
  const metal = addMaterial(c, { name: 'metal', baseColorFactor: srgb(225, 225, 230), metallicFactor: 1, roughnessFactor: 0.35 });
  const glow = addMaterial(c, { name: 'glow', baseColorFactor: srgb(40, 40, 40), emissiveFactor: [2.5, 1.8, 0.8], roughnessFactor: 0.5 });
  const glass = params.get('blend') === '0'
    ? addMaterial(c, { name: 'glass', baseColorFactor: [0.7, 0.85, 1, 1], roughnessFactor: 0.1 })
    : addMaterial(c, { name: 'glass', baseColorFactor: [0.7, 0.85, 1, 0.45], alphaMode: 'blend', roughnessFactor: 0.1 });
  let b = builder(); plane(b, 240, 240, 4, 4, 60);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })) });
  b = builder(); box(b, 0.6, 0.6, 0.6, 1);
  const crate = addMesh(c, finish(b, 'crate', { material: matte }));
  b = builder(); sphere(b, 0.35, 10, 6);
  const orb = addMesh(c, finish(b, 'orb', { material: metal }));
  b = builder();
  beginSubmesh(b, matte); cylinder(b, 0.15, 0.8, 8, 1);
  beginSubmesh(b, glow); sphere(b, 0.22, 8, 5);
  const lamp = addMesh(c, finish(b, 'lamp'));
  b = builder(); sphere(b, 0.4, 10, 6);
  const bubble = addMesh(c, finish(b, 'bubble', { material: glass }));
  const kinds = [crate, orb, lamp, bubble];
  const lift = [0.3, 0.35, 0.4, 0.6];
  // sun=0: the sun casts no shadows (no per-view caster culling: the strictest comparison of the lifecycle's own cost).
  const shadows = params.get('sun') !== '0';
  c.lights.push({ kind: 'directional', position: [0, 0, 0], range: 0, direction: [-0.4, -1, -0.3], color: [1, 0.95, 0.88], intensity: 3, layer: 0, castShadows: shadows, shadow: { cascades: 3, distance: 90 } });
  c.lights.push({ kind: 'point', position: [0, 8, 20], color: [0.6, 0.7, 1], intensity: 300, range: 60, layer: 0 });
  const scene: Scene = await engine.createScene(finishContent(c), { dynamicCapacity: LIVE + CHURN });
  scene.envIntensity = 0.5;
  engine.post.dither = 0;
  const camera: Camera = engine.createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 38, 75, 0, 0, 5);

  // Integer xorshift (a double returned from a call that is not inlined would be boxed).
  const seed = new Int32Array([0x2545f491]);
  const rand30 = (): number => {
    let x = seed[0];
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    seed[0] = x;
    return x & 0x3fffffff;
  };
  const U = 1 / 1073741824;
  const options: SpawnOptions[] = PALETTE.map((tint) => ({ tint }));
  const live = new Int32Array(LIVE), kindOf = new Uint8Array(LIVE);
  // Instance i always lives in grid cell i (jittered inside it), so no two instances ever overlap: the
  // image of a churned scene can then be compared exactly with a fresh one (overlapping surfaces would
  // tie in depth along their intersections, and ties resolve by draw order).
  const side = Math.ceil(Math.sqrt(LIVE)), cell = 200 / side;
  const place = (i: number, h: number, k: number): void => {
    const s = 0.6 + rand30() * U * 0.4, yaw = rand30() * U * 6.283, room = Math.max(0, cell - 0.85) * 0.5;
    const x = ((i % side) + 0.5) * cell - 100 + (rand30() * U * 2 - 1) * room, z = (Math.floor(i / side) + 0.5) * cell - 100 + (rand30() * U * 2 - 1) * room;
    scene.setTransform(h, x, lift[k] * s, z, 0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5), s);
  };
  const spawnAt = (i: number): void => {
    const k = rand30() & 3;
    const h = scene.spawn(kinds[k], options[rand30() % options.length]);
    live[i] = h; kindOf[i] = k;
    place(i, h, k);
  };
  for (let i = 0; i < LIVE; i++) spawnAt(i);

  const dead = new Int32Array(CHURN * (CHURN_FRAMES + WARMUP + BLOCK * 3) + 16);
  let deadCount = 0;
  let variant = 2;
  const update = (): void => {
    if (variant === 2) {
      for (let k = 0; k < CHURN; k++) {
        const i = rand30() % LIVE;
        scene.despawn(live[i]);
        dead[deadCount++] = live[i];
        spawnAt(i);
      }
    } else if (variant === 1) {
      for (let k = 0; k < CHURN; k++) {
        const i = rand30() % LIVE, kind = kindOf[i];
        const t = PALETTE[rand30() % PALETTE.length];
        scene.setTint(live[i], t[0], t[1], t[2], t[3]);
        place(i, live[i], kind);
      }
    }
  };

  // Per variant: sums of update, lifecycle, render, total, shadow, transforms, upload bytes, upload calls,
  // then the renderer's split (frame, cull, sort, draw list, encode) and the GPU frame span.
  const FIELDS = 14;
  const sums = new Float64Array(3 * FIELDS), counted = new Float64Array(3);
  const st = engine.stats, dyn = scene.internal.dynamic;
  const sizes = (): number[] => [
    dyn.capacity, dyn.itemCapacity, dyn.transforms.length, dyn.records.length, dyn.sortedSolid.length, dyn.handles.length,
    dyn.uploadSorter.keys.length, dyn.list.data.length, dyn.segKey.length, st.bufferBytes,
  ];
  let sizesAfterWarmup: number[] = [];
  let frame = 0, block = 0, inBlock = 0, churnFrames = 0;
  const rebuildsAtStart = { value: 0 };
  await frames((now) => {
    // Schedule: warm-up with churn, then blocks of none / rewrite / churn until enough churn frames are counted.
    if (frame < WARMUP) variant = 2;
    else {
      if (inBlock === BLOCK) { inBlock = 0; block++; }
      variant = forced >= 0 ? forced : block % 3;
    }
    engine.frame(scene, camera, now, update);
    if (frame === WARMUP - 1) { sizesAfterWarmup = sizes(); rebuildsAtStart.value = dyn.rebuilds; }
    if (frame >= WARMUP) {
      if (inBlock >= SKIP) {
        const o = variant * FIELDS, cm = st.cpuMs;
        sums[o] += cm.update; sums[o + 1] += cm.lifecycle; sums[o + 2] += cm.render; sums[o + 3] += cm.total;
        sums[o + 4] += cm.shadow; sums[o + 5] += cm.transforms; sums[o + 6] += st.uploadBytes; sums[o + 7] += dyn.uploadWrites;
        sums[o + 8] += cm.frame; sums[o + 9] += cm.cull; sums[o + 10] += cm.sort; sums[o + 11] += cm.drawList; sums[o + 12] += cm.encode;
        sums[o + 13] += st.gpuMs.total;
        counted[variant]++;
      }
      if (variant === 2) churnFrames++;
      inBlock++;
    }
    frame++;
    harness.frame = frame;
    if (frame === 3) harness.ready = true;
    // Stop at the end of a full round once enough churn frames ran.
    return !(churnFrames >= CHURN_FRAMES && inBlock === BLOCK && block % 3 === 2);
  });
  const sizesEnd = sizes();
  const rebuilds = dyn.rebuilds - rebuildsAtStart.value;

  // Stale handles of every generation are rejected; a write through one changes nothing.
  let staleAccepted = 0;
  for (let k = 0; k < deadCount; k++) if (scene.isAlive(dead[k])) staleAccepted++;
  let probes = 0, writesLeaked = 0;
  for (let k = deadCount - 1; k >= 0 && probes < 200; k--) {
    const stale = dead[k], slot = stale & 0xfffff;
    if (dyn.handles[slot] === 0) continue;
    const before = dyn.transforms.slice(slot * 8, slot * 8 + 8);
    scene.setTransform(stale, 999, 999, 999, 0, 0, 0, 1, 9);
    scene.setTint(stale, 0, 0, 0, 0);
    scene.despawn(stale);
    const after = dyn.transforms.subarray(slot * 8, slot * 8 + 8);
    if (after.some((v, i) => v !== before[i]) || !scene.isAlive(dyn.handles[slot])) writesLeaked++;
    probes++;
  }

  // The image against a fresh scene holding exactly the live instances (image=0 skips it, for a heap
  // measurement of the churn alone: the comparison's scene and readbacks are garbage once it returns).
  variant = 0;
  const compare = async (): Promise<{ pixels: number; maxDiff: number; at: string }> => {
    let churned: Uint8ClampedArray | null = null, reference: Uint8ClampedArray | null = null, f = 0;
    await frames((now) => {
      engine.frame(scene, camera, now, update);
      harness.frame = ++frame;
      if (++f === 4) { churned = readCanvas(canvas); return false; }
      return true;
    });
    const fresh = await engine.createScene(finishContent(c), { dynamicCapacity: LIVE });
    fresh.envIntensity = scene.envIntensity;
    for (let i = 0; i < LIVE; i++) {
      const slot = scene.slotOf(live[i]), o = slot * 8, t = dyn.transforms, tint = dyn.tint;
      const h = fresh.spawn(kinds[kindOf[i]], { tint: [tint[slot * 4], tint[slot * 4 + 1], tint[slot * 4 + 2], tint[slot * 4 + 3]] });
      fresh.setTransform(h, t[o], t[o + 1], t[o + 2], t[o + 4], t[o + 5], t[o + 6], t[o + 7], t[o + 3]);
    }
    f = 0;
    await frames((now) => {
      engine.frame(fresh, camera, now);
      harness.frame = ++frame;
      if (++f === 4) { reference = readCanvas(canvas); return false; }
      return true;
    });
    return diffImages(churned!, reference!, canvas.width, 0);
  };
  const diff = params.get('image') === '0' ? null : await compare();
  // Leave the churned scene on screen for the screenshot.
  let tail = 0;
  void frames((now) => { engine.frame(scene, camera, now); harness.frame = ++frame; tail++; return true; });

  const mean = (v: number, field: number): number => sums[v * FIELDS + field] / Math.max(1, counted[v]);
  const report = (v: number): Record<string, number> => ({
    frames: counted[v], updateMs: mean(v, 0), lifecycleMs: mean(v, 1), renderMs: mean(v, 2), engineMs: mean(v, 3),
    shadowMs: mean(v, 4), transformsMs: mean(v, 5), uploadBytes: mean(v, 6), uploadCalls: mean(v, 7),
    frameMs: mean(v, 8), cullMs: mean(v, 9), sortMs: mean(v, 10), drawListMs: mean(v, 11), encodeMs: mean(v, 12), gpuMs: mean(v, 13),
  });
  const none = report(0), rewrite = report(1), churn = report(2);
  const bound = 1.2 * none.engineMs + (rewrite.engineMs - none.engineMs);
  const grew = sizesAfterWarmup.some((v, i) => v !== sizesEnd[i]);
  check('churn: no buffer or typed array grows after warm-up', !grew, { sizesAfterWarmup: sizesAfterWarmup.join(','), sizesEnd: sizesEnd.join(',') });
  check('churn: stale handles of every generation are rejected', staleAccepted === 0 && writesLeaked === 0 && probes > 0,
    { staleChecked: deadCount, staleAccepted, writesThroughStaleHandles: probes, leaked: writesLeaked });
  if (diff) {
    check('churn: the image equals a fresh scene with the final live instances', diff.pixels === 0,
      { differingPixels: diff.pixels, maxChannelDiff: diff.maxDiff, pixels: canvas.width * canvas.height, at: diff.at });
  }
  check('churn: engine CPU within 20 % of no churn plus the cost of writing the new data', churn.engineMs <= bound,
    { churnMs: churn.engineMs, noneMs: none.engineMs, rewriteMs: rewrite.engineMs, boundMs: bound, ratioToNone: churn.engineMs / none.engineMs });
  harness.stats.churn = {
    live: LIVE, churn: CHURN, churnFrames, despawned: deadCount, sortRebuilds: rebuilds, none, rewrite, churnVariant: churn, boundMs: bound,
    alive: scene.instancesAlive, slotsFree: dyn.freeCount, itemsFree: dyn.freeItems,
  };
  harness.stats.done = true;
  if (checks.some((k) => !k.pass)) console.warn(JSON.stringify(harness.stats.churn));
  finishChecks();
  void tail;
}
