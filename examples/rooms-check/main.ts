// RFC 24's room traversal on a GPU: a corridor of rooms, each its own pack with two levels (bench/gen/rooms-check.ts),
// streamed into an editable scene (createSceneStreamTarget) by a world streamer (distancePolicy([12, 30])) as a fixed
// camera path walks in, turns back, is teleported out, walks back to the start and is teleported out again. The source
// delays every fine level (DELAY frames, twice that for the odd rooms), fails room 0's first fine load once, and for
// the odd rooms does not stop when the streamer aborts a load (a source that cannot), so their results come late. Every frame, each region the
// streamer draws has its level in the scene and no other does (coverage: the level a region has keeps drawing while
// the next loads), and while any room draws, the door texture every room shares keeps one index and one texture object.
// It checks that turning back cancels a fine level still loading, that the failed load is tried again and draws,
// that after the teleport the late results are dropped and nothing out of range draws again, and that the scene,
// once the camera has left, holds what it held when built (but for a material buffer that grew; WebGL 2 keeps the
// capacity its buffers grew to, the same after both rounds). It reports peak memory, the largest update, the p99 frame
// interval and the resident counts at the start, out and back. Run with
//   node tools/build.ts && node bench/gen/rooms-check.ts dist/examples/rooms-check
//   node tools/shot.ts --page examples/rooms-check/index.html --url-params "backend=webgpu" --frames 5 --timeout 300
// backend=webgl2 runs it on WebGL 2. A failed check sets __zorza.error.

import { openPack, packLevel, type Pack, type PackLevel } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { createWorldStreamer, distancePolicy, type StreamRegionDesc } from '../../src/scene/streaming.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend };
Object.assign(globalThis, { __zorza: harness });

/** Frames a fine level's load takes; room 0's first fine load fails, while the room is still wanted. */
const DELAY = 150, FAILING = 0;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const index = await (await fetch('rooms.json')).json() as { count: number; room: number; width: number };
  const { count, room, width } = index;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => { harness.error ??= m; } });
  const base = buildMesh({ name: 'base', positions: [-60, -0.05, -10, 120, -0.05, -10, 120, -0.05, 10, -60, -0.05, 10], indices: [0, 2, 1, 0, 3, 2] });
  const scene = await engine.createScene({
    meshes: [base], materials: [{ name: 'base', baseColorFactor: [0.2, 0.2, 0.22, 1] }], statics: [{ mesh: 0 }],
    lights: [{ kind: 'directional', direction: [-0.3, -1, -0.4], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 40 } }],
  }, { editable: true });
  const target = createSceneStreamTarget(scene);
  const regions: StreamRegionDesc[] = Array.from({ length: count }, (_, k) => ({ name: `room${k}`, min: [k * room, 0, -width / 2], max: [(k + 1) * room, 3, width / 2], levels: 2 }));
  let frame = 0, failed = false, doorKey: string | null = null;
  const failures: string[] = [];
  // Resolves once `frames` frames have passed, or rejects when `signal` aborts if `honour`.
  const after = (frames: number, signal: AbortSignal, honour: boolean): Promise<void> => new Promise((resolve, reject) => {
    const until = frame + frames;
    const tick = (): void => {
      if (honour && signal.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
      if (frame >= until) { resolve(); return; }
      requestAnimationFrame(tick);
    };
    tick();
  });
  const packs = new Map<number, Promise<Pack>>();
  const source = {
    load: async (r: number, level: number, signal: AbortSignal): Promise<PackLevel> => {
      let p = packs.get(r);
      if (p === undefined) {
        p = (async (): Promise<Pack> => openPack(new Uint8Array(await (await fetch(`rooms/r${r}.bin`)).arrayBuffer())))();
        packs.set(r, p);
      }
      const pack = await p;
      const content = await packLevel(pack, [{ model: level === 0 ? `room${r}` : `room${r}-far`, position: [0, 0, 0] }], { compression: engine.caps });
      doorKey ??= content.textureKeys[content.textures.findIndex((t) => t.name === 'door')] ?? null;
      if (level === 0) {
        // A fine level comes late; room 3's first one not at all.
        await after(r % 2 === 0 ? DELAY : 2 * DELAY, signal, r % 2 === 0);
        if (r === FAILING && !failed) { failed = true; throw new Error('injected failure'); }
      }
      return content;
    },
    uploadBytes: (c: PackLevel) => target.uploadBytes(c),
  };
  const errors: string[] = [];
  const streamer = createWorldStreamer<PackLevel>({
    regions, policy: distancePolicy([12, 30]), target, source, retryDelay: 0.25,
    onError: (r, level, e) => errors.push(`room ${r} level ${level}: ${e instanceof Error ? e.message : String(e)}`),
  });
  const camera = engine.createCamera({ fovY: 1.1, near: 0.05, far: 200 });
  // The path, by frame: dwell at the start, walk in, turn back, teleport out, walk back to the start, teleport out.
  const DWELL = 90, IN = 300, BACK = 90, OUT = 150, RETURN = 150, HOME = 360;
  const start = 5, deepest = 55, turned = 35, outside = -45;
  const t1 = DWELL, t2 = t1 + IN, t3 = t2 + BACK, t4 = t3 + OUT, t5 = t4 + RETURN, t6 = t5 + HOME, total = t6 + OUT;
  const xAt = (f: number): number => {
    if (f < t1) return start;
    if (f < t2) return start + ((f - t1) / IN) * (deepest - start);
    if (f < t3) return deepest - ((f - t2) / BACK) * (deepest - turned);
    if (f < t4) return outside;
    if (f < t5) return outside + ((f - t4) / RETURN) * (start - outside);
    if (f < t6) return start;
    return outside;
  };
  let last = 0, peakBytes = 0, uncovered = 0, missing = 0, built = { bytes: 0, params: 0 };
  let door: { index: number; texture: unknown } | null = null, failedRoomDrawnFine = false, lateAtTeleport = -1;
  const intervals: number[] = [];
  const paramBytes = (): number => scene.internal.materials.data.byteLength;
  const live = (slots: readonly number[] | undefined): number => (slots ?? []).filter((s) => s >= 0).length;
  const placed = (): number[] => regions.flatMap((_, r) => (target.placement(r) === null ? [] : [r]));
  const resident = () => ({
    regions: placed().length, textures: scene.internal.textures.filter((t) => t !== undefined).length, materials: live(scene.internal.materialSlot),
    meshes: live(scene.internal.meshArena), bytes: engine.stats.textureBytes + engine.stats.bufferBytes,
  });
  let outward: ReturnType<typeof resident> | null = null, homeward: ReturnType<typeof resident> | null = null, gone: ReturnType<typeof resident> | null = null;
  engine.start(scene, camera, (dt) => {
    const x = xAt(frame), back = frame >= t2 && frame < t3;
    lookAt(camera, x, 1.6, 0, x + (back ? -10 : 10), 1.4, 0);
    streamer.update(camera, canvas.height, dt);
  }, () => {
    const now = performance.now();
    if (last > 0) intervals.push(now - last);
    last = now;
    peakBytes = Math.max(peakBytes, engine.stats.textureBytes + engine.stats.bufferBytes);
    let any = false;
    for (let r = 0; r < regions.length; r++) {
      const level = streamer.drawn(r), drawn = level >= 0, here = target.placement(r) !== null;
      any ||= drawn;
      if (drawn !== here) { uncovered++; if (failures.length < 8) failures.push(`frame ${frame}: room ${r} ${drawn ? 'drawn without its level in the scene' : 'in the scene but not drawn'}`); }
      if (r === FAILING && failed && level === 0) failedRoomDrawnFine = true;
    }
    // The door every room shares: one index and one texture object while any room draws (one frame of lag allowed,
    // when the last room's release publishes before the streamer hears of it).
    if (any && doorKey !== null && target.shared.has(doorKey)) {
      const index = target.shared.get(doorKey)!, texture = scene.internal.textures[index];
      door ??= { index, texture };
      missing = texture === undefined ? missing + 1 : 0;
      if (index !== door.index || (texture !== undefined && texture !== door.texture) || missing > 2) failures.push(`frame ${frame}: the door is texture ${index}, not texture ${door.index} as when first drawn`);
    } else if (any && doorKey !== null) failures.push(`frame ${frame}: rooms draw without the shared door texture`);
    else if (!any) door = null;
    // After the teleport: once the streamer has caught up, nothing past the room range draws again.
    if (frame === t3) lateAtTeleport = streamer.stats.lateResults;
    if (frame > t3 + 60 && frame < t4) for (let r = 0; r < regions.length; r++) {
      if (streamer.drawn(r) >= 0 && failures.length < 8) failures.push(`frame ${frame}: room ${r} draws at ${outside} m, out of range`);
    }
    if (frame === 0) built = { bytes: engine.stats.textureBytes + engine.stats.bufferBytes, params: paramBytes() };
    if (frame === t1 - 1) outward = resident();
    if (frame === t4 - 1) gone = resident();
    if (frame === t6 - 1) homeward = resident();
    harness.frame = ++frame;
    if (frame === total) {
      engine.stop();
      const again = resident(), grown = paramBytes() - built.params, s = streamer.stats;
      for (const [when, r] of [['after the teleport', gone], ['after the second teleport', again]] as const) {
        if (r === null || r.regions + r.textures > 0 || r.meshes !== 1 || r.materials !== 1) failures.push(`${when}: ${JSON.stringify(r)}`);
      }
      if (gone !== null && again.bytes !== gone.bytes) failures.push(`after the second teleport: ${again.bytes} bytes, ${gone.bytes} after the first`);
      if (backend === 'webgpu' && gone !== null && gone.bytes - built.bytes !== grown) failures.push(`after the teleport: ${gone.bytes} bytes against ${built.bytes} built, ${grown} of them a grown material buffer`);
      if (s.loadsCancelled === 0) failures.push('turning back cancelled no fine level');
      if (!failed || s.failures === 0 || !failedRoomDrawnFine) failures.push(`the injected failure: failed ${failed}, failures ${s.failures}, room ${FAILING} drawn fine after ${failedRoomDrawnFine}`);
      if (s.lateResults <= Math.max(0, lateAtTeleport)) failures.push(`no late result dropped after the teleport (${s.lateResults}, ${lateAtTeleport} before it)`);
      if (errors.some((e) => !e.includes('injected failure'))) failures.push(...errors.filter((e) => !e.includes('injected failure')).slice(0, 4));
      if (engine.stats.lateCompiles > 0) failures.push(`${engine.stats.lateCompiles} late compiles`);
      const sorted = [...intervals].sort((a, b) => a - b);
      harness.stats = {
        backend, frames: frame, uncovered, peakBytes, worstUpdateBytes: s.worstUpdateBytes, peakDrawnBytes: s.peakDrawnBytes, published: s.published,
        loadsStarted: s.loadsStarted, loadsCancelled: s.loadsCancelled, publishesCancelled: s.publishesCancelled, lateResults: s.lateResults,
        failures: s.failures, failedRoomDrawnFine, built, outward, homeward, gone, again, kept: gone === null ? null : gone.bytes - built.bytes, grownParamBytes: grown,
        intervalP50: sorted[Math.floor(sorted.length * 0.5)], intervalP99: sorted[Math.floor(sorted.length * 0.99)], intervalMax: sorted.at(-1),
        lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors, checks: failures.length === 0 ? 'pass' : failures,
      };
      if (failures.length > 0) harness.error = failures.join('; ');
      harness.ready = true;
      const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }
  });
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  harness.ready = true;
});
