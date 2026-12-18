// mode=churn: the steady-churn measurement (ARCHITECTURE §15). A field of
// LIVE instances of four kinds (one with two submeshes, one blended), with or
// without a shadow-casting sun (sun=0). After a warm-up the page runs short
// blocks of three variants in rotation, so all of them see the same machine
// state:
//   none     nothing changes;
//   rewrite  CHURN random instances get everything a spawn would write
//            (rewriteDynamic: per-instance state, sort keys, every record word,
//            uploads) plus a new transform: the unavoidable cost of new data;
//   churn    CHURN random instances are despawned and CHURN new ones spawned
//            and placed.
// The bound: churn ≤ 1.2 × none + (rewrite − none), engine CPU being update +
// lifecycle + render. Each round of three blocks gives one ratio
// churn / bound; the result is the median ratio of the comparable rounds.
//
// Making the variants comparable on a shared machine:
//   - every frame is padded with a busy wait to the same main-thread time
//     (pad=ms, default 12), so the CPU's clock state cannot differ between a
//     light and a heavy variant;
//   - every block starts and ends with a fixed reference loop (the slower of
//     the two is the block's speed); a round counts only when its three blocks
//     ran at the same speed, within 10 %, so its variants are compared on equal
//     terms (on a shared machine the thread's speed moves 2–5× between blocks:
//     core type, other load, clocks);
//   - the medians, and the median of the rounds' ratios, over those rounds.
// Each part is also timed per operation: despawn, spawn, the flush per
// removed instance, the full rewrite, the placement (position, quaternion and scale).
//
// It also checks that nothing grew after the warm-up, that each sampled object
// is rejected (and a write through one changes nothing), and that the image
// equals a fresh scene holding only the final live instances (image=0 skips
// that comparison).
//
// The frame loop is allocation-free, the page's own code included (an
// integer random generator, preallocated tables), so the heap growth
// tools/shot.ts reports is the engine's.

import type { Instance } from '../../src/scene/instance.ts';
import { lookAt, type Camera, type Engine, type Scene } from '../../src/engine.ts';
import { rewriteDynamic } from '../../src/render/dynamic-draws.ts';
import { box, builder, beginSubmesh, cylinder, finish, plane, sphere } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb } from '../shared/content.ts';
import { check, checks, diffImages, finishChecks, frames, harness, readCanvas } from './harness.ts';

const PALETTE = [srgb(220, 90, 70), srgb(70, 150, 220), srgb(235, 200, 90), srgb(100, 190, 120), srgb(200, 200, 210)];
const BLOCK = 24, SKIP = 4, WARMUP = 240;
/** Per block and variant: engine, update, lifecycle, render, shadow, cull; despawn, spawn, place, rewrite loops (ms per frame). */
const F_ENGINE = 0, F_UPDATE = 1, F_LIFE = 2, F_RENDER = 3, F_SHADOW = 4, F_CULL = 5, F_DESPAWN = 6, F_SPAWN = 7, F_PLACE = 8, F_REWRITE = 9;
const FIELDS = 10;

/** A fixed arithmetic loop: how fast the main thread runs right now (ms). */
let refSink = 0;
function referenceLoop(): number {
  const t0 = performance.now();
  let x = 1.000001, acc = 0;
  for (let i = 0; i < 600000; i++) { x = x * 1.0000001 + 1e-9; acc += x * 0.5 - (i & 7); }
  refSink += acc;
  return performance.now() - t0;
}

const median = (v: number[]): number => {
  if (v.length === 0) return NaN;
  const s = v.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export async function runChurn(engine: Engine, canvas: HTMLCanvasElement, params: URLSearchParams): Promise<void> {
  const LIVE = Number(params.get('live') ?? 50000), CHURN = Number(params.get('churn') ?? 2000);
  const CHURN_FRAMES = Number(params.get('churnframes') ?? 1200);
  const PAD = Number(params.get('pad') ?? 12);
  // Profiling aid: variant=0|1|2 runs only that variant (the comparison then means nothing).
  const forced = Number(params.get('variant') ?? -1);
  const c = contentBuilder();
  const tChecker = addTexture(c, await bitmapTexture('ground', 'color', 256, checker(16, 256, [150, 146, 138], [104, 100, 94])));
  const ground = addMaterial(c, { name: 'ground', colorTexture: tChecker, roughness: 0.9 });
  const matte = addMaterial(c, { name: 'matte', roughness: 0.6 });
  const metal = addMaterial(c, { name: 'metal', color: '#e1e1e6', metallic: 1, roughness: 0.35 });
  const glow = addMaterial(c, { name: 'glow', color: '#282828', emissive: [2.5, 1.8, 0.8], roughness: 0.5 });
  const glass = params.get('blend') === '0'
    ? addMaterial(c, { name: 'glass', color: [0.7, 0.85, 1], roughness: 0.1 })
    : addMaterial(c, { name: 'glass', color: [0.7, 0.85, 1], alpha: 0.45, alphaMode: 'blend', roughness: 0.1 });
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
  // sun=0: the sun casts no shadows.
  const shadows = params.get('sun') !== '0';
  c.lights.push({ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 0.95, 0.88], intensity: 3, layer: 0, castShadows: shadows, shadow: { cascades: 3, distance: 90 } });
  c.lights.push({ kind: 'point', position: [0, 8, 20], color: [0.6, 0.7, 1], intensity: 300, range: 60, layer: 0 });
  const scene: Scene = await engine.createScene(finishContent(c), { dynamicCapacity: LIVE + CHURN });
  scene.envIntensity = 0.5;
  engine.post.dither = 0;
  const camera: Camera = engine.createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 38, 75, 0, 0, 5);
  const dyn = scene.internal.dynamic, arena = scene.internal.arena, materials = scene.internal.materials;

  // Integer xorshift (a double returned from a call that is not inlined would be boxed).
  const seed = new Int32Array([0x2545f491]);
  const rand30 = (): number => {
    let x = seed[0];
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    seed[0] = x;
    return x & 0x3fffffff;
  };
  const U = 1 / 1073741824;
  const options = PALETTE.map((tint) => ({ tint }));
  const live = new Array<Instance>(LIVE), kindOf = new Uint8Array(LIVE), picks = new Int32Array(CHURN);
  // CHURN distinct instances per frame (a stamp per instance marks this frame's picks).
  const picked = new Int32Array(LIVE);
  let stamp = 0;
  const pick = (): void => {
    stamp++;
    for (let k = 0; k < CHURN;) { const i = rand30() % LIVE; if (picked[i] !== stamp) { picked[i] = stamp; picks[k++] = i; } }
  };
  // Instance i always lives in grid cell i (jittered inside it), so no two instances ever overlap: the
  // image of a churned scene can then be compared exactly with a fresh one (overlapping surfaces would
  // tie in depth along their intersections, and ties resolve by draw order).
  const side = Math.ceil(Math.sqrt(LIVE)), cell = 200 / side;
  const place = (i: number, h: Instance, k: number): void => {
    const s = 0.6 + rand30() * U * 0.4, yaw = rand30() * U * 6.283, room = Math.max(0, cell - 0.85) * 0.5;
    const x = ((i % side) + 0.5) * cell - 100 + (rand30() * U * 2 - 1) * room, z = (Math.floor(i / side) + 0.5) * cell - 100 + (rand30() * U * 2 - 1) * room;
    h.position.set(x, lift[k] * s, z);
    h.quaternion.set(0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5));
    h.scale = s;
  };
  for (let i = 0; i < LIVE; i++) {
    const k = rand30() & 3;
    live[i] = scene.add(kinds[k], options[rand30() % options.length]);
    kindOf[i] = k;
    place(i, live[i], k);
  }

  // Retain a bounded sample across slot reuse without keeping every removed object alive.
  const dead = new Array<Instance>(CHURN), slots = new Int32Array(CHURN);
  let deadCount = 0;
  let variant = 2;
  // Section timings of the current frame (ms), read after the frame.
  const sec = new Float64Array(4);
  const update = (): void => {
    sec[0] = 0; sec[1] = 0; sec[2] = 0; sec[3] = 0;
    if (variant === 0) return;
    pick();
    if (variant === 2) {
      // Despawn, spawn and placement in separate loops, each timed.
      const t0 = performance.now();
      for (let k = 0; k < CHURN; k++) {
        const h = live[picks[k]];
        if (deadCount < CHURN) { slots[k] = h.slot; dead[k] = h; }
        h.remove();
        deadCount++;
      }
      const t1 = performance.now();
      for (let k = 0; k < CHURN; k++) {
        const i = picks[k], kind = rand30() & 3;
        live[i] = scene.add(kinds[kind], options[rand30() % options.length]);
        kindOf[i] = kind;
      }
      const t2 = performance.now();
      for (let k = 0; k < CHURN; k++) { const i = picks[k]; place(i, live[i], kindOf[i]); }
      sec[0] = t1 - t0; sec[1] = t2 - t1; sec[2] = performance.now() - t2;
    } else {
      // Everything a spawn writes, into existing instances, then the same placement.
      const t0 = performance.now();
      for (let k = 0; k < CHURN; k++) rewriteDynamic(dyn, arena, materials, live[picks[k]].slot, options[rand30() % options.length]);
      const t1 = performance.now();
      for (let k = 0; k < CHURN; k++) { const i = picks[k]; place(i, live[i], kindOf[i]); }
      sec[3] = t1 - t0; sec[2] = performance.now() - t1;
    }
  };

  // Blocks: round r runs none, rewrite, churn (order rotating per round); per block the mean of each field (preallocated).
  const MAX_BLOCKS = 3 * (Math.ceil(CHURN_FRAMES / (BLOCK - SKIP)) + 4) * (forced >= 0 ? 3 : 1);
  const blockVariant = new Int8Array(MAX_BLOCKS), blockRound = new Int32Array(MAX_BLOCKS), blockRef = new Float64Array(MAX_BLOCKS);
  const blockMeans = new Float64Array(MAX_BLOCKS * FIELDS);
  let blocks = 0;
  const st = engine.stats;
  const sizes = (): number[] => [
    dyn.capacity, dyn.itemCapacity, dyn.transforms.length, dyn.records.length, dyn.sortedSolid.length, dyn.handles.length,
    dyn.uploadSorter.keys.length, dyn.list.data.length, dyn.segKey.length, st.bufferBytes,
  ];
  let sizesAfterWarmup: number[] = [];
  let frame = 0, inBlock = 0, round = 0, slot = 0, churnFrames = 0, accFrames = 0;
  const rebuildsAtStart = { value: 0 };
  await frames((now) => {
    const t0 = performance.now();
    if (frame < WARMUP) variant = 2;
    else if (inBlock === 0) {
      // A new block: the reference loop first, outside the measured frames.
      blockRef[blocks] = referenceLoop();
      variant = forced >= 0 ? forced : (slot + round) % 3;
      accFrames = 0;
    }
    engine.frame(scene, camera, now, update);
    if (frame === WARMUP - 1) { sizesAfterWarmup = sizes(); rebuildsAtStart.value = dyn.rebuilds; }
    if (frame >= WARMUP) {
      if (inBlock >= SKIP && blocks < MAX_BLOCKS) {
        const cm = st.cpuMs, acc = blockMeans, o = blocks * FIELDS;
        if (accFrames === 0) acc.fill(0, o, o + FIELDS);
        acc[o + F_ENGINE] += cm.total; acc[o + F_UPDATE] += cm.update; acc[o + F_LIFE] += cm.lifecycle; acc[o + F_RENDER] += cm.render;
        acc[o + F_SHADOW] += cm.shadow; acc[o + F_CULL] += cm.cull;
        acc[o + F_DESPAWN] += sec[0]; acc[o + F_SPAWN] += sec[1]; acc[o + F_PLACE] += sec[2]; acc[o + F_REWRITE] += sec[3];
        accFrames++;
      }
      if (variant === 2) churnFrames++;
      inBlock++;
      if (inBlock === BLOCK) {
        if (blocks < MAX_BLOCKS) {
          // The block's speed: the slower of its two reference loops.
          blockRef[blocks] = Math.max(blockRef[blocks], referenceLoop());
          for (let k = 0; k < FIELDS; k++) blockMeans[blocks * FIELDS + k] /= Math.max(1, accFrames);
          blockVariant[blocks] = variant; blockRound[blocks] = round; blocks++;
        }
        inBlock = 0;
        slot++;
        if (slot === 3) { slot = 0; round++; }
      }
    }
    frame++;
    harness.frame = frame;
    // Equal main-thread time every frame (the clock state then cannot differ between variants).
    while (performance.now() - t0 < PAD) { /* busy */ }
    // Stop at the end of a full round once enough churn frames were measured.
    return !(churnFrames >= CHURN_FRAMES && inBlock === 0 && slot === 0 && frame > WARMUP);
  });
  const sizesEnd = sizes();
  const rebuilds = dyn.rebuilds - rebuildsAtStart.value;

  // Removed objects reject writes after slot reuse; a write through one changes nothing.
  const sampled = Math.min(deadCount, CHURN);
  let staleAccepted = 0;
  for (let k = 0; k < sampled; k++) if (dead[k].alive) staleAccepted++;
  let probes = 0, writesLeaked = 0;
  for (let k = sampled - 1; k >= 0 && probes < 200; k--) {
    const stale = dead[k], s = slots[k];
    if (dyn.handles[s] === 0) continue;
    const before = dyn.transforms.slice(s * 8, s * 8 + 8);
    const owner = dyn.handles[s];
    try { stale.position.set(999, 999, 999); writesLeaked++; } catch { /* removed */ }
    try { stale.tint = [0, 0, 0, 0]; writesLeaked++; } catch { /* removed */ }
    if (stale.remove()) writesLeaked++;
    const after = dyn.transforms.subarray(s * 8, s * 8 + 8);
    if (after.some((v, i) => v !== before[i]) || dyn.handles[s] !== owner) writesLeaked++;
    probes++;
  }

  // The image against a fresh scene holding exactly the live instances (the comparison's scene and
  // readbacks are garbage once it returns).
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
      const s = live[i].slot, o = s * 8, t = dyn.transforms, tint = dyn.tint;
      const h = fresh.add(kinds[kindOf[i]], { tint: [tint[s * 4], tint[s * 4 + 1], tint[s * 4 + 2], tint[s * 4 + 3]] });
      h.position.set(t[o], t[o + 1], t[o + 2]);
      h.quaternion.set(t[o + 4], t[o + 5], t[o + 6], t[o + 7]);
      h.scale = t[o + 3];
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
  void frames((now) => { engine.frame(scene, camera, now); harness.frame = ++frame; return true; });

  // Comparable rounds: all three blocks present, their reference loops within 10 % of each other.
  const refs = Array.from(blockRef.subarray(0, blocks));
  const refMedian = median(refs);
  const roundLo = new Map<number, number>(), roundHi = new Map<number, number>(), roundN = new Map<number, number>();
  for (let k = 0; k < blocks; k++) {
    const r = blockRound[k];
    roundLo.set(r, Math.min(roundLo.get(r) ?? Infinity, blockRef[k]));
    roundHi.set(r, Math.max(roundHi.get(r) ?? 0, blockRef[k]));
    roundN.set(r, (roundN.get(r) ?? 0) + 1);
  }
  const roundClean = new Map<number, boolean>();
  for (const [r, n] of roundN) roundClean.set(r, (forced >= 0 || n === 3) && roundHi.get(r)! <= roundLo.get(r)! * 1.1);
  const rounds = [...roundClean.entries()].filter(([, ok]) => ok).map(([r]) => r);
  // Per comparable round: churn / (1.2 × none + rewrite − none).
  const ratios: number[] = [];
  for (const r of rounds) {
    const e = [NaN, NaN, NaN];
    for (let k = 0; k < blocks; k++) if (blockRound[k] === r) e[blockVariant[k]] = blockMeans[k * FIELDS + F_ENGINE];
    ratios.push(e[2] / (1.2 * e[0] + e[1] - e[0]));
  }
  const take = (v: number, field: number): number[] => {
    const out: number[] = [];
    for (let k = 0; k < blocks; k++) if (blockVariant[k] === v && roundClean.get(blockRound[k])) out.push(blockMeans[k * FIELDS + field]);
    return out;
  };
  const report = (v: number): Record<string, number> => ({
    blocks: take(v, F_ENGINE).length, engineMs: median(take(v, F_ENGINE)), updateMs: median(take(v, F_UPDATE)), lifecycleMs: median(take(v, F_LIFE)),
    renderMs: median(take(v, F_RENDER)), shadowMs: median(take(v, F_SHADOW)), cullMs: median(take(v, F_CULL)),
  });
  const none = report(0), rewrite = report(1), churn = report(2);
  // Nanoseconds per operation (medians of the blocks' per-frame means, over CHURN operations).
  const ns = (v: number, field: number): number => (median(take(v, field)) * 1e6) / CHURN;
  const perOp = {
    despawn: ns(2, F_DESPAWN), spawn: ns(2, F_SPAWN), flushPerRemoval: (churn.lifecycleMs - none.lifecycleMs) * 1e6 / CHURN,
    rewrite: ns(1, F_REWRITE), placeAfterSpawn: ns(2, F_PLACE), placeAfterRewrite: ns(1, F_PLACE),
  };
  const bound = 1.2 * none.engineMs + (rewrite.engineMs - none.engineMs);
  const ratioMedian = median(ratios);
  const grew = sizesAfterWarmup.some((v, i) => v !== sizesEnd[i]);
  check('churn: no buffer or typed array grows after warm-up', !grew, { sizesAfterWarmup: sizesAfterWarmup.join(','), sizesEnd: sizesEnd.join(',') });
  check('churn: removed objects reject writes after slot reuse', staleAccepted === 0 && writesLeaked === 0 && probes > 0,
    { staleChecked: sampled, staleAccepted, writesThroughStaleHandles: probes, leaked: writesLeaked });
  if (diff) {
    check('churn: the image equals a fresh scene with the final live instances', diff.pixels === 0,
      { differingPixels: diff.pixels, maxChannelDiff: diff.maxDiff, pixels: canvas.width * canvas.height, at: diff.at });
  }
  check('churn: engine CPU within 20 % of no churn plus the cost of writing the new data', ratioMedian <= 1 && rounds.length >= 5,
    { ratioMedianOfRounds: ratioMedian, churnMs: churn.engineMs, noneMs: none.engineMs, rewriteMs: rewrite.engineMs, boundMs: bound, comparableRounds: rounds.length });
  harness.stats.churn = {
    live: LIVE, churn: CHURN, churnFrames, despawned: deadCount, sortRebuilds: rebuilds, shadows, pad: PAD,
    none, rewrite, churnVariant: churn, boundMs: bound, ratio: churn.engineMs / bound, ratioMedianOfRounds: ratioMedian,
    ratioRange: [Math.min(...ratios), Math.max(...ratios)], nsPerOp: perOp,
    rounds: roundClean.size, cleanRounds: rounds.length, referenceMs: { median: refMedian, min: Math.min(...refs), max: Math.max(...refs) },
    alive: scene.instancesAlive, slotsFree: dyn.freeCount, itemsFree: dyn.freeItems, generationWraps: dyn.wraps, refSink,
  };
  harness.stats.done = true;
  if (checks.some((k) => !k.pass)) console.warn(JSON.stringify(harness.stats.churn));
  finishChecks();
}
