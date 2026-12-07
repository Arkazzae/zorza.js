// RFC 24's outdoor grid on a GPU: a 6 × 6 grid of 20 m tiles, each its own pack (bench/gen/stream-check.ts), streamed
// into an editable scene (createSceneStreamTarget) by a world streamer as a fixed camera path flies across the grid
// and back, then away from it. Every frame, each region the streamer says it draws has its level in the scene and no
// other does (coverage), and while any tile draws, the border texture the tiles share is in the scene once. At the
// start, on the way out and back, every live texture belongs to a placed region (the counts differ: the distance
// policy keeps a region it holds out to 1.25 × its range, so more stay on the way back). Once the camera has left,
// the scene holds what it held when built, but for the material parameter buffer, which grew once the tiles' materials
// passed the room (RFC 22). It reports peak memory, the largest upload of an update, the p99 frame interval, the frame
// interval of the update that grew the materials and the resident counts. With levels=2 each tile has a coarse level
// too (the ground with the border alone) and the policy swaps between them by distance: coverage must hold through
// every swap, and the border texture keeps one index and one texture object (its handle) through every eviction
// while any tile draws. Run with
//   node tools/build.ts && node bench/gen/stream-check.ts dist/examples/stream-check
//   node tools/shot.ts --page examples/stream-check/index.html --url-params "backend=webgpu" --frames 5 --timeout 120
// backend=webgl2 runs it on WebGL 2 (src/render/gl/edit-gl.ts). A failed check sets __zorza.error.

import { openPack, packLevel, type PackLevel } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { createWorldStreamer, distancePolicy, type StreamRegionDesc } from '../../src/scene/streaming.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend };
Object.assign(globalThis, { __zorza: harness });

const DWELL = 90, FLY = 300, SETTLE = 120, LEAVE = 120;
const LEVELS = params.get('levels') === '2' ? 2 : 1;

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 960; canvas.height = 540;
  const index = await (await fetch('tiles.json')).json() as { size: number; tile: number; count: number };
  const { size, tile } = index;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => { harness.error ??= m; } });
  const base = buildMesh({ name: 'base', positions: [-10, -0.1, -10, 10, -0.1, -10, 10, -0.1, 10, -10, -0.1, 10], indices: [0, 2, 1, 0, 3, 2] });
  const scene = await engine.createScene({
    meshes: [base], materials: [{ name: 'base', baseColorFactor: [0.2, 0.2, 0.22, 1] }], statics: [{ mesh: 0 }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 80 } }],
  }, { editable: true });
  const target = createSceneStreamTarget(scene);
  const regions: StreamRegionDesc[] = Array.from({ length: size * size }, (_, k) => {
    const x = (k % size) * tile, z = Math.floor(k / size) * tile;
    return { name: `t${k}`, min: [x, 0, z], max: [x + tile, 3, z + tile], levels: LEVELS };
  });
  let borderKey: string | null = null;
  const packs = new Map<number, Promise<PackLevel>>();
  const load = (r: number, lod: number): Promise<PackLevel> => {
    let p = packs.get(r * 2 + lod);
    if (p === undefined) {
      p = (async () => {
        const pack = await openPack(new Uint8Array(await (await fetch(`tiles/t${r}.bin`)).arrayBuffer()));
        const model = lod === 0 ? `tile${r}` : `tile${r}-far`;
        const level = await packLevel(pack, [{ model, position: [(r % size) * tile, 0, Math.floor(r / size) * tile] }], { compression: engine.caps });
        borderKey ??= level.textureKeys[level.textures.findIndex((t) => t.name === 'border')] ?? null;
        return level;
      })();
      packs.set(r * 2 + lod, p);
    }
    return p;
  };
  const failures: string[] = [];
  const streamer = createWorldStreamer<PackLevel>({
    regions, policy: distancePolicy(LEVELS === 2 ? [25, 60] : [45]), target,
    source: { load: (r, lod) => load(r, lod), uploadBytes: (c) => target.uploadBytes(c) },
    onError: (r, level, e) => failures.push(`region ${r} level ${level}: ${e instanceof Error ? e.message : String(e)}`),
  });
  const camera = engine.createCamera({ fovY: 1, near: 0.1, far: 400 });
  // Past the far end, back to the start, then away: 150 m before the grid, beyond every region's kept range.
  const span = size * tile, mid = span / 2, start = 10, end = span + 20, away = start - 150;
  // Then once more: back to the start, a dwell, and away again, so that what the scene keeps after one round (WebGL 2's
  // buffers and tables keep their grown capacity) must equal what it keeps after two.
  const back = DWELL + 2 * FLY + SETTLE, left = back + LEAVE + SETTLE, total = left + 2 * LEAVE + 2 * SETTLE;
  const xAt = (f: number): number => {
    if (f < DWELL) return start;
    if (f < DWELL + FLY) return start + ((f - DWELL) / FLY) * (end - start);
    if (f < DWELL + 2 * FLY) return end - ((f - DWELL - FLY) / FLY) * (end - start);
    if (f < back) return start;
    if (f < back + LEAVE) return start + ((f - back) / LEAVE) * (away - start);
    if (f < left) return away;
    if (f < left + LEAVE) return away + ((f - left) / LEAVE) * (start - away);
    if (f < left + LEAVE + SETTLE) return start;
    if (f < left + 2 * LEAVE + SETTLE) return start + ((f - left - LEAVE - SETTLE) / LEAVE) * (away - start);
    return away;
  };
  let frame = 0, last = 0, peakBytes = 0, uncovered = 0, peakMaterials = 0, peakRegions = 0, growths = 0, slots = scene.internal.materials.count;
  let swaps = 0, evictions = 0, border: { index: number; texture: unknown; evictions: number } | null = null, borderEvictions = 0;
  const lastLevel = new Int32Array(size * size).fill(-1);
  let missing = 0;
  const intervals: number[] = [], growthIntervals: number[] = [];
  const paramBytes = (): number => scene.internal.materials.data.byteLength;
  // What the scene holds as built, read after the first frame (before any level can have published).
  let built = { bytes: 0, params: 0 };
  const live = (slotsOf: readonly number[] | undefined): number => (slotsOf ?? []).filter((s) => s >= 0).length;
  const placed = (): number[] => regions.flatMap((_, r) => (target.placement(r) === null ? [] : [r]));
  const resident = () => ({
    regions: placed().length, textures: scene.internal.textures.filter((t) => t !== undefined).length, materials: live(scene.internal.materialSlot),
    meshes: live(scene.internal.meshArena), bytes: engine.stats.textureBytes + engine.stats.bufferBytes, drawn: streamer.stats.drawnBytes,
  });
  // Every live texture is a placed region's (the border once among them), and nothing is retained.
  const owned = (when: string): void => {
    const held = new Set(placed().flatMap((r) => target.placement(r)!.textures));
    const orphans = scene.internal.textures.flatMap((t, i) => (t !== undefined && !held.has(i) ? [i] : []));
    if (orphans.length > 0) failures.push(`${when}: textures ${orphans.join(', ')} belong to no placed region`);
    const kept = target.retained;
    if (kept.meshes.length + kept.textures.length + kept.materials.length > 0) failures.push(`${when}: retained ${JSON.stringify(kept)}`);
  };
  let outward: ReturnType<typeof resident> | null = null, homeward: ReturnType<typeof resident> | null = null, gone: ReturnType<typeof resident> | null = null;
  engine.start(scene, camera, (dt) => {
    lookAt(camera, xAt(frame), 12, mid, xAt(frame) + 30, 0, mid);
    streamer.update(camera, canvas.height, dt);
  }, () => {
    const now = performance.now();
    if (last > 0) intervals.push(now - last);
    // The frame an edit that grew the materials published in.
    if (scene.internal.materials.count !== slots) { growths++; slots = scene.internal.materials.count; if (last > 0) growthIntervals.push(now - last); }
    last = now;
    peakBytes = Math.max(peakBytes, engine.stats.textureBytes + engine.stats.bufferBytes);
    peakMaterials = Math.max(peakMaterials, live(scene.internal.materialSlot));
    peakRegions = Math.max(peakRegions, placed().length);
    let any = false;
    for (let r = 0; r < regions.length; r++) {
      const level = streamer.drawn(r), drawn = level >= 0, placed = target.placement(r) !== null;
      any ||= drawn;
      if (drawn !== placed) { uncovered++; if (failures.length < 8) failures.push(`frame ${frame}: region ${r} ${drawn ? 'drawn without its level in the scene' : 'in the scene but not drawn'}`); }
      // A swap: drawn at one level, then at another; an eviction: drawn, then not.
      if (level >= 0 && lastLevel[r] >= 0 && level !== lastLevel[r]) swaps++;
      if (level < 0 && lastLevel[r] >= 0) evictions++;
      lastLevel[r] = level;
    }
    if (any && borderKey !== null && !target.shared.has(borderKey)) failures.push(`frame ${frame}: tiles draw without the shared border texture`);
    // The border's handle: one index and one texture object while any tile draws, evictions included.
    if (any && borderKey !== null && target.shared.has(borderKey)) {
      const index = target.shared.get(borderKey)!, texture = scene.internal.textures[index];
      border ??= { index, texture, evictions };
      // The edit releasing the last tile publishes inside a frame and the streamer and the target hear of it after it:
      // for that frame the border may be gone while they still count a tile. Longer than that is a bug.
      missing = texture === undefined ? missing + 1 : 0;
      if (index !== border.index || (texture !== undefined && texture !== border.texture) || missing > 2) {
        failures.push(`frame ${frame}: the border is texture ${index} (${texture === undefined ? 'released' : 'another object'}), not texture ${border.index} as when first drawn`);
      }
      // The regions evicted while it stayed.
      borderEvictions = Math.max(borderEvictions, evictions - border.evictions);
    } else if (!any) border = null;
    if (frame === 0) built = { bytes: engine.stats.textureBytes + engine.stats.bufferBytes, params: paramBytes() };
    if (frame === DWELL - 1) { outward = resident(); owned('at the start'); }
    if (frame === back - 1) { homeward = resident(); owned('back at the start'); }
    if (frame === left - 1) gone = resident();
    harness.frame = ++frame;
    if (frame === total) {
      engine.stop();
      const again = resident(), grown = paramBytes() - built.params;
      if (gone === null) throw new Error('the first leave was not measured');
      for (const [when, r] of [['after leaving', gone], ['after leaving again', again]] as const) {
        if (r.regions + r.textures > 0 || r.meshes !== 1 || r.materials !== 1) failures.push(`${when}: ${JSON.stringify(r)}`);
      }
      // Nothing kept per round; on WebGPU the scene's bytes are its build's but for the grown material buffer (WebGL 2
      // keeps its grown vertex, index and table capacity: `kept`).
      if (again.bytes !== gone.bytes) failures.push(`after leaving again: ${again.bytes} bytes, ${gone.bytes} after the first round`);
      if (backend === 'webgpu' && gone.bytes - built.bytes !== grown) failures.push(`after leaving: ${gone.bytes} bytes against ${built.bytes} built, ${grown} of them the grown material buffer`);
      if (engine.stats.lateCompiles > 0) failures.push(`${engine.stats.lateCompiles} late compiles`);
      if (LEVELS === 2 && swaps === 0) failures.push('no level swap');
      if (evictions === 0 || borderEvictions === 0) failures.push('no eviction while the border stayed');
      const sorted = [...intervals].sort((a, b) => a - b);
      harness.stats = {
        backend, frames: frame, uncovered, peakBytes, worstUpdateBytes: streamer.stats.worstUpdateBytes, peakDrawnBytes: streamer.stats.peakDrawnBytes,
        published: streamer.stats.published, loadsStarted: streamer.stats.loadsStarted, peakRegions, peakMaterials, growths,
        materialSlots: slots, growthIntervals, levels: LEVELS, swaps, evictions, borderEvictions, built, outward, homeward, gone, again,
        kept: gone.bytes - built.bytes, grownParamBytes: grown,
        intervalP50: sorted[Math.floor(sorted.length * 0.5)], intervalP99: sorted[Math.floor(sorted.length * 0.99)], intervalMax: sorted.at(-1),
        lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors, checks: failures.length === 0 ? 'pass' : failures,
      };
      if (failures.length > 0) harness.error = failures.join('; ');
      harness.ready = true;
      // The harness counts frames after ready.
      const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }
  });
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  harness.ready = true;
});
