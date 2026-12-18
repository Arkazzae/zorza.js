// Selected model nodes in streamed regions on a GPU (RFC 24 open item; plan-0.6.0's node contract: region eviction
// invalidates that placement's node handles). Two regions are levels of the door pack (bench/gen/platformer-door.ts,
// written beside this page as door.bin): packLevel leaves the door's skinned mesh unplaced, so the page adds it when
// a level shows (onShown) with an AnimInstance of its own, and removes both the scene object and the animation instance before the level's
// release is staged (beforeRelease). The camera shows region 0, then both, opens region 1's door, leaves region 0 and
// comes back. Checks: a shown region's hinge node reads at its jamb; opening one door leaves the other shut; after
// the eviction the old handle reads nothing; after the return a new placement reads while the old handle stays
// stale; the open door's leaf is drawn where its node puts it; nothing compiles inside a frame. ?backend=webgl2 runs
// it on WebGL 2. A failed check sets __zorza.error.
//   node tools/build.ts && node bench/gen/platformer-door.ts dist/examples/stream-nodes-check && node tools/shot.ts --page examples/stream-nodes-check/index.html --frames 3

import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { createAnimWorld, loadModelAnimations, nodeJoint, type AnimInstance } from '../../src/anim/index.ts';
import { quat } from '../../src/core/index.ts';
import { createEngine, createSceneStreamTarget, createWorldStreamer, distancePolicy, lookAt, nodeWorldPose, type Instance, type StreamLevelContent } from '../../src/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { DOOR_H, DOOR_HALF, WALL_Z } from '../platformer-room/room.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const ORIGINS: readonly [number, number, number][] = [[0, 0, 0], [30, 0, 0]];

async function main(): Promise<void> {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = 640; canvas.height = 360;
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'high', fixedDt: 1 / 60, onError: (m) => { harness.error ??= m; } });
  const pack = await openPack(new Uint8Array(await (await fetch(new URL('./door.bin', import.meta.url))).arrayBuffer()));
  const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
  const hinge = nodeJoint(nodes, 'DoorHinge');
  const scene = await engine.createScene({ materials: [{ name: 'ground' }], meshes: [], statics: [], lights: [{ kind: 'directional', direction: [-0.3, -1, -0.5], intensity: 3 }] }, { editable: true });
  const camera = engine.createCamera();
  const anim = createAnimWorld();
  const doors = new Map<number, { object: Instance; inst: AnimInstance }>();
  const target = createSceneStreamTarget(scene, {
    onShown: (region, _level, placement) => {
      const inst = anim.add(skeleton, { sink: scene });
      doors.set(region, { object: scene.add(placement.meshes[0], { position: ORIGINS[region], jointOffset: inst.jointOffset }), inst });
    },
    beforeRelease: (region) => {
      const d = doors.get(region);
      if (d === undefined) return;
      d.object.remove();
      anim.remove(d.inst);
      doors.delete(region);
    },
  });
  const levels: StreamLevelContent[] = await Promise.all(ORIGINS.map(() => packLevel(pack, [{ model: 'door', position: [0, 0, 0] }])));
  const streamer = createWorldStreamer<StreamLevelContent>({
    regions: ORIGINS.map((o, k) => ({ name: `r${k}`, min: [o[0] - 3, -1, o[2] + WALL_Z - 3], max: [o[0] + 3, 4, o[2] + WALL_Z + 3] })),
    policy: distancePolicy([15]), target,
    source: { load: async (region) => levels[region], uploadBytes: (content) => target.uploadBytes(content) },
  });
  const pose = new Float64Array(8);
  let t = 0;
  // Async pack uploads and shader preparation may finish after a fixed count of synthetic ticks.
  // Wait for publication, then give the animation and node transforms two steps to catch up.
  const at = async (x: number, frames = 40): Promise<void> => {
    lookAt(camera, x, 2, WALL_Z + 6, x, 1, WALL_Z);
    const expected = x === 0 ? [0, -1] : x === 15 ? [0, 0] : [-1, 0];
    const start = performance.now();
    let settled = 0;
    for (let f = 0; f < frames || settled < 3; f++) {
      engine.frame(scene, camera, (t += 16), (dt) => { streamer.update(camera, canvas.height, dt); anim.update(dt); });
      harness.frame++;
      if (harness.error) throw new Error(harness.error);
      const ready = expected.every((level, region) =>
        streamer.drawn(region) === level && doors.has(region) === (level >= 0));
      settled = ready ? settled + 1 : 0;
      if (!ready && performance.now() - start > 10000) {
        const current = expected.map((_, region) => [streamer.drawn(region), streamer.pending(region)]);
        throw new Error(`Streamed door publication timed out at x=${x}, drawn/pending ${JSON.stringify(current)}`);
      }
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  const read = (d: { object: Instance; inst: AnimInstance }): Float64Array | null => (nodeWorldPose(scene, d.object, d.inst, hinge, pose) ? pose.slice() : null);
  const atJamb = (p: Float64Array | null, region: number): boolean =>
    p !== null && Math.hypot(p[0] - (ORIGINS[region][0] - DOOR_HALF), p[1] - ORIGINS[region][1], p[2] - (ORIGINS[region][2] + WALL_Z)) < 1e-4;

  await at(0);
  const first = doors.get(0)!;
  check('region 0 shows, its door\'s hinge node at its jamb', streamer.drawn(0) === 0 && first !== undefined && atJamb(read(first), 0), { drawn: streamer.drawn(0) });
  await at(15);
  const other = doors.get(1)!;
  const j = hinge * 4;
  quat.rotateY(other.inst.input.r.subarray(j, j + 4), skeleton.restR.subarray(j, j + 4), 1.2);
  other.inst.dirty = true;
  await at(15, 3);
  const opened = read(other), shut = read(first);
  check('opening region 1\'s door turns its hinge alone', opened !== null && shut !== null && Math.abs(opened[5] - Math.sin(0.6)) < 1e-5 && Math.abs(shut[5]) < 1e-6,
    { opened: opened?.[5] ?? NaN, shut: shut?.[5] ?? NaN });
  // The open leaf drawn where its node puts it: its middle, swung 1.2 rad from the jamb, in the door's brown (read in
  // the task that drew the frame: the canvas is presented after it).
  // One frame looking at region 1, the streamer not asked (so nothing is evicted by the look).
  lookAt(camera, ORIGINS[1][0], 2, WALL_Z + 6, ORIGINS[1][0], 1, WALL_Z);
  engine.frame(scene, camera, (t += 16), (dt) => { anim.update(dt); });
  const img = readCanvas(canvas), m = camera.viewProj;
  const x = ORIGINS[1][0] - DOOR_HALF + Math.cos(1.2) * DOOR_HALF, y = DOOR_H / 2, z = WALL_Z - Math.sin(1.2) * DOOR_HALF;
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const px = Math.round((cx / w * 0.5 + 0.5) * canvas.width), py = Math.round((0.5 - cy / w * 0.5) * canvas.height), o = (py * canvas.width + px) * 4;
  check('the open leaf is drawn where its node puts it', img[o] - img[o + 2] > 30, { r: img[o], g: img[o + 1], b: img[o + 2], px, py });
  await at(45);
  check('region 0 evicted: its placement\'s node handle reads nothing; region 1\'s still reads', streamer.drawn(0) === -1 && read(first) === null && atJamb(read(other), 1),
    { drawn: streamer.drawn(0) });
  await at(0);
  const again = doors.get(0);
  check('back at region 0: a new placement reads at its jamb, the old handle stays stale',
    again !== undefined && again.object !== first.object && !first.object.alive && atJamb(read(again), 0) && read(first) === null, { drawn: streamer.drawn(0) });
  check('nothing compiled inside a frame', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  finishChecks();
  const tick = (): void => { harness.frame++; engine.frame(scene, camera, performance.now()); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e) => { harness.error = String(e?.stack ?? e); });
