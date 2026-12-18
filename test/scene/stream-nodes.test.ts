// Selected model nodes in streamed regions (RFC 24 open item; plan-0.6.0's node contract: "Region eviction invalidates
// that placement's node handles"). Each of two regions is a level of the door pack (bench/gen/platformer-door.ts: a
// leaf on a selected DoorHinge node), placed at the region's origin. packLevel does not place the door's skinned mesh,
// so the game adds it when the level shows (EditStreamTargetOptions.onShown), with an AnimInstance of its own, and
// removes both the scene object and the animation instance before the level's release is staged (beforeRelease). Checked on the fake
// WebGPU device: while a region shows, its door's hinge node reads where the region placed it and turns with its
// pose alone; once the region is evicted that node handle reads nothing (nodeWorldPose false); when the camera comes
// back the region's door is a new placement whose handle reads again, while the old one stays stale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { createAnimWorld, loadModelAnimations, nodeJoint, type AnimInstance } from '../../src/anim/index.ts';
import { quat } from '../../src/core/index.ts';
import { createEngine, createSceneStreamTarget, createWorldStreamer, distancePolicy, lookAt, nodeWorldPose, type Instance, type StreamLevelContent } from '../../src/index.ts';
import { doorPack } from '../../bench/gen/platformer-door.ts';
import { DOOR_HALF, WALL_Z } from '../../examples/platformer-room/room.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

/** Where each region's door model is placed (model space puts the hinge at (−DOOR_HALF, 0, WALL_Z)). */
const ORIGINS: readonly [number, number, number][] = [[0, 0, 0], [30, 0, 0]];

test('a streamed level\'s selected node: placed with its region, independent of the other, stale after eviction, new on return', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  try {
    const pack = await openPack(doorPack());
    const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
    const hinge = nodeJoint(nodes, 'DoorHinge');
    const scene = await engine.createScene({ materials: [{ name: 'ground' }], meshes: [], statics: [] }, { editable: true });
    const camera = engine.createCamera();
    const anim = createAnimWorld();
    // Each region owns a scene object and an animation instance.
    const doors = new Map<number, { object: Instance; inst: AnimInstance }>();
    const target = createSceneStreamTarget(scene, {
      onShown: (region, _level, placement) => {
        // The level's first mesh is the door (packLevel lists the model's meshes; the skinned one is not placed).
        const inst = anim.add(skeleton, { sink: scene });
        const object = scene.add(placement.meshes[0], { position: ORIGINS[region], jointOffset: inst.jointOffset });
        doors.set(region, { object, inst });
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
    /** Frames with the camera at x (looking at its region's door), until the streamer settles. */
    const at = async (x: number, frames = 40): Promise<void> => {
      lookAt(camera, x, 2, WALL_Z + 6, x, 1, WALL_Z);
      for (let f = 0; f < frames; f++) {
        await new Promise((r) => setImmediate(r));
        engine.frame(scene, camera, (t += 16), (dt) => { streamer.update(camera, 720, dt); anim.update(dt); });
      }
    };
    const read = (d: { object: Instance; inst: AnimInstance }): Float64Array | null => (nodeWorldPose(scene, d.object, d.inst, hinge, pose) ? pose.slice() : null);
    const near = (p: Float64Array | null, region: number): boolean =>
      p !== null && Math.hypot(p[0] - (ORIGINS[region][0] - DOOR_HALF), p[1] - ORIGINS[region][1], p[2] - (ORIGINS[region][2] + WALL_Z)) < 1e-4;

    // Region 0 shows: its door's hinge reads where the region placed it.
    await at(0);
    assert.deepEqual([streamer.drawn(0), streamer.drawn(1)], [0, -1]);
    const first = doors.get(0)!;
    assert.ok(near(read(first), 0), `the hinge at region 0's jamb: ${read(first)}`);
    // Both regions show (the camera half way): opening region 1's door turns its hinge alone.
    await at(15);
    assert.deepEqual([streamer.drawn(0), streamer.drawn(1)], [0, 0]);
    const other = doors.get(1)!;
    const j = hinge * 4;
    quat.rotateY(other.inst.input.r.subarray(j, j + 4), skeleton.restR.subarray(j, j + 4), 1.2);
    other.inst.dirty = true;
    await at(15, 2);
    const opened = read(other)!, shut = read(first)!;
    assert.ok(Math.abs(opened[5] - Math.sin(0.6)) < 1e-5, `region 1's hinge turned 1.2 rad: ${opened.slice(4)}`);
    assert.ok(Math.abs(shut[5]) < 1e-6 && Math.abs(shut[7] - 1) < 1e-6, `region 0's hinge stayed shut: ${shut.slice(4)}`);
    // The camera leaves region 0: evicted, its placement's node handle reads nothing.
    await at(45);
    assert.deepEqual([streamer.drawn(0), streamer.drawn(1)], [-1, 0]);
    assert.equal(read(first), null, 'region 0\'s node handle is stale after its eviction');
    assert.ok(near(read(other), 1), 'region 1\'s node still reads');
    // And comes back: region 0's door is a new placement whose handle reads; the old handle stays stale.
    await at(0);
    assert.equal(streamer.drawn(0), 0);
    const again = doors.get(0)!;
    assert.ok(again.object !== first.object);
    assert.ok(again.object.alive && !first.object.alive);
    assert.ok(near(read(again), 0), 'the new placement\'s hinge reads at region 0\'s jamb');
    assert.equal(read(first), null, 'the old handle stays stale');
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
