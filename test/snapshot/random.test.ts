// Seeded random scenes through save, restore and save: the text must not change, which holds only if every number
// comes back bit for bit (float32 slots, per-axis ratios, attachment offsets, group poses, light slots with holes).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRng } from '../../src/core/math/scalar.ts';
import type { Instance } from '../../src/scene/instance.ts';
import type { Light } from '../../src/scene/light-object.ts';
import type { SceneNode } from '../../src/scene/groups.ts';
import type { Scene } from '../../src/engine.ts';
import { restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { content, frame, options, resolve, rig } from './world.ts';

/** What a frame draws of each instance: its visibility and its slot, ratios and tint; in an order the slots do not set. */
function drawn(scene: Scene, objects: Iterable<Instance>): string[] {
  return [...objects].filter(o => o.alive).map(o => {
    const s = o.slot, seen = scene.internal.dynamic.visible[s];
    const words = [...scene.transforms.subarray(s * 8, s * 8 + 8), ...scene.stretch.subarray(s * 4, s * 4 + 3), o.tint.r, o.tint.a];
    return [seen, ...words.map(x => (Math.round(x * 1e3) / 1e3 || 0).toFixed(3))].join(' ');
  }).sort();
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: thirty random scenes give the same text after a restore`, async (t) => {
    const b = await rig(backend);
    t.after(b.close);
    for (let seed = 1; seed <= 30; seed++) {
      const rng = createRng(seed);
      const f = (): number => (rng() - 0.5) * 20;
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rng() * list.length)];
      const v3 = (): [number, number, number] => [f(), f(), f()];
      const turn = (o: Instance | SceneNode): void => {
        if (rng() < 0.5) o.rotation.set(f(), f(), f(), pick(['XYZ', 'YXZ', 'ZYX'] as const));
        else {
          const q = [f(), f(), f(), f()], l = Math.hypot(...q);
          o.quaternion.set(q[0] / l, q[1] / l, q[2] / l, q[3] / l);
        }
      };
      const scene = await b.engine.createScene(content(), { ...options(), maxLights: 16 });
      const groups: SceneNode[] = [scene.createGroup({ scale: rng() * 3 + 0.1 })];
      for (let i = 0; i < 5; i++) {
        const g = scene.createGroup({ parent: rng() < 0.7 ? pick(groups) : null, position: v3(), scale: rng() * 2 + 0.1 });
        turn(g);
        g.visible = rng() < 0.8;
        groups.push(g);
      }
      const objects: Instance[] = [];
      for (let i = 0; i < 25; i++) {
        const stretched = rng() < 0.4;
        const o = scene.add(stretched ? 'stretchy' : 'tri');
        o.position.set(f(), f(), f());
        turn(o);
        o.scale = stretched ? v3() : rng() * 4 + 0.01;
        o.tint = [rng(), rng(), rng(), rng()];
        o.visible = rng() < 0.8;
        const parents = objects.filter(p => (p.scale.x === p.scale.y && p.scale.y === p.scale.z) || stretched);
        const roll = rng();
        if (roll < 0.3) pick(groups).add(o);
        // Attachment chains are at most 8 deep, and a stretched parent takes stretched children only.
        else if (roll < 0.55 && parents.length > 0) {
          try { o.parent = pick(parents); } catch (error) { assert.match((error as Error).message, /deep|stretch|group/); }
          if (o.parent !== null) { o.position.set(f(), f(), f()); turn(o); o.scale = stretched ? v3() : rng() + 0.1; }
        }
        objects.push(o);
      }
      for (let i = 0; i < 5; i++) pick(objects).remove();
      const lights: Light[] = [];
      for (let i = 0; i < 6; i++) {
        const l = scene.addLight({ kind: 'spot', position: v3(), direction: v3(), range: rng() * 9 + 1, innerAngle: 0.1, outerAngle: 0.5 });
        if (rng() < 0.4) pick(groups).add(l);
        lights.push(l);
      }
      if (rng() < 0.5) scene.lights[0].remove();
      for (let i = 0; i < 3; i++) pick(lights).remove();
      frame(b.engine, scene);
      const first = snapshotToJson(saveScene(scene));
      const r = await restoreScene(b.engine, first, { resolve });
      frame(b.engine, r.scene);
      assert.deepEqual(drawn(r.scene, r.instances.values()), drawn(scene, objects), `seed ${seed}: the drawn instances`);
      assert.equal(snapshotToJson(saveScene(r.scene)), first, `seed ${seed}`);
      r.scene.destroy();
      scene.destroy();
    }
  });
}
