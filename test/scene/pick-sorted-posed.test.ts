// Scene.pickAll and pick of meshes of pick: 'posed', each against a brute-force test of its own over the triangles in
// the world, posed here from the mesh's bytes (morph targets, then the blend of the joint matrices, then the instance).
// The RiggedSimple and AnimatedMorphCube cases run when bench/.models holds the files (tools/fetch-models.ts).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { addMany, createMeshHit, type MeshHit, type Scene } from '../../src/index.ts';
import type { ModelInstance } from '../../src/engine-models.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { engineWith } from './engine-with.ts';
import { pickBox } from './pick-box.ts';

let seed = 1;
const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;

interface Pose {
  position?: readonly number[];
  quaternion?: readonly number[];
  scale?: readonly number[];
  /** 3×4 row-major joint matrices, 12 numbers a joint. */
  joints?: ArrayLike<number>;
  offset?: number;
  weights?: readonly number[];
}

/** Every triangle of the mesh in the world, nine numbers each. */
function triangles(mesh: MeshDesc, pose: Pose = {}): number[][] {
  const stride = mesh.layout === 'skinned' ? 32 : 24, dv = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset);
  const morph = mesh.morph, md = morph && new DataView(morph.deltas.buffer, morph.deltas.byteOffset);
  const words = morph ? [0, 2, 3, 5][morph.attributes] : 0;
  const [qx, qy, qz, qw] = pose.quaternion ?? [0, 0, 0, 1];
  const world = Array.from({ length: mesh.vertexCount }, (_, v) => {
    let p = [0, 1, 2].map((k) => mesh.aabbMin[k] + (dv.getUint16(v * stride + k * 2, true) / 65535) * (mesh.aabbMax[k] - mesh.aabbMin[k]));
    if (morph) {
      for (let t = 0; t < morph.targetCount; t++) {
        const w = pose.weights?.[t] ?? morph.weights?.[t] ?? 0;
        p = p.map((x, k) => x + w * morph.scales[t * 3] * Math.max(-1, md!.getInt16(((t * mesh.vertexCount + v) * words) * 4 + k * 2, true) / 32767));
      }
    }
    if (mesh.layout === 'skinned' && pose.joints) {
      const out = [0, 0, 0];
      for (let k = 0; k < 4; k++) {
        const w = mesh.vertices[v * 32 + 28 + k] / 255, o = ((pose.offset ?? 0) + mesh.vertices[v * 32 + 24 + k]) * 12;
        for (let r = 0; r < 3; r++) {
          out[r] += w * (pose.joints[o + r * 4] * p[0] + pose.joints[o + r * 4 + 1] * p[1] + pose.joints[o + r * 4 + 2] * p[2] + pose.joints[o + r * 4 + 3]);
        }
      }
      p = out;
    }
    const [x, y, z] = p.map((c, k) => c * (pose.scale?.[k] ?? 1));
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    const at = pose.position ?? [0, 0, 0];
    return [x + qw * tx + qy * tz - qz * ty + at[0], y + qw * ty + qz * tx - qx * tz + at[1], z + qw * tz + qx * ty - qy * tx + at[2]];
  });
  const size = mesh.indexFormat === 'uint16' ? 2 : 4, iv = new DataView(mesh.indices.buffer, mesh.indices.byteOffset);
  const index = (i: number): number => (size === 2 ? iv.getUint16(i * 2, true) : iv.getUint32(i * 4, true));
  return mesh.submeshes.flatMap((s) => Array.from({ length: s.indexCount / 3 }, (_, t) =>
    [0, 1, 2].flatMap((c) => world[index(s.firstIndex + t * 3 + c) + (s.baseVertex ?? 0)])));
}

/** The distances along the ray of every triangle it meets, nearest first. */
function brute(ray: ArrayLike<number>, tris: readonly number[][]): number[] {
  const out: number[] = [], [ox, oy, oz, dx, dy, dz] = Array.from(ray);
  for (const t of tris) {
    const e1 = [t[3] - t[0], t[4] - t[1], t[5] - t[2]], e2 = [t[6] - t[0], t[7] - t[1], t[8] - t[2]];
    const p = [dy * e2[2] - dz * e2[1], dz * e2[0] - dx * e2[2], dx * e2[1] - dy * e2[0]];
    const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
    if (det === 0) continue;
    const s = [ox - t[0], oy - t[1], oz - t[2]];
    const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det;
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = (dx * q[0] + dy * q[1] + dz * q[2]) / det;
    const d = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
    if (u >= 0 && v >= 0 && u + v <= 1 && d >= 0) out.push(d);
  }
  return out.sort((a, b) => a - b);
}

/** A ray from a random point around the box of `tris` through a random point inside it. */
function rayThrough(tris: readonly number[][]): Float32Array {
  const lo = [0, 1, 2].map((k) => Math.min(...tris.map((t) => Math.min(t[k], t[k + 3], t[k + 6]))));
  const hi = [0, 1, 2].map((k) => Math.max(...tris.map((t) => Math.max(t[k], t[k + 3], t[k + 6]))));
  const size = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const from = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2 + (random() - 0.5) * size * 3);
  const to = [0, 1, 2].map((k) => lo[k] + random() * (hi[k] - lo[k]));
  const d = to.map((x, k) => x - from[k]), len = Math.hypot(d[0], d[1], d[2]);
  return new Float32Array([...from, ...d.map((x) => x / len)]);
}

/** pick and pickAll over `rays` rays agree with the brute force over `tris`; returns the hits seen. */
function compare(scene: Scene, tris: readonly number[][], rays = 300, tolerance = 2e-4): number {
  const hits = Array.from({ length: 64 }, createMeshHit), few = [createMeshHit(), createMeshHit()], hit = createMeshHit();
  let seen = 0;
  for (let i = 0; i < rays; i++) {
    const ray = rayThrough(tris), want = brute(ray, tris);
    const found = scene.pickAll(ray, hits);
    assert.equal(found, want.length, `ray ${i}: ${found} hits, brute force ${want.length}`);
    want.forEach((t, k) => assert.ok(Math.abs(hits[k].t - t) < tolerance, `ray ${i} hit ${k}: ${hits[k].t} for ${t}`));
    assert.equal(hits[found].mesh, -1);
    // Too small a buffer keeps the nearest and reports them all.
    assert.equal(scene.pickAll(ray, few), found);
    for (let k = 0; k < Math.min(found, 2); k++) assert.equal(few[k].t, hits[k].t);
    assert.equal(scene.pick(ray, hit), found > 0);
    if (found > 0) assert.equal(hit.t, hits[0].t);
    seen += found;
  }
  return seen;
}

/** Each hit's point and unit normal are those of a triangle: the point on the ray at t. */
function sound(hit: MeshHit, ray: ArrayLike<number>): void {
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(hit.point[k] - (ray[k] + ray[k + 3] * hit.t)) < 1e-3);
  assert.ok(Math.abs(Math.hypot(hit.normal[0], hit.normal[1], hit.normal[2]) - 1) < 1e-4);
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`pickAll gives every hit of statics, objects and bulk instances, nearest first (${backend})`, async () => {
    const mesh = { ...pickBox(), pick: true, stretch: true };
    await engineWith(backend, async (engine, frame) => {
      const statics = Array.from({ length: 6 }, (_, i) => ({ mesh: 0, position: [i * 1.5 - 4, (i % 2) * 0.5, 0], scale: [1, i % 2 ? -1 : 1, 0.5] }));
      const scene = await engine.createScene({ meshes: [mesh], materials: [{}], statics }, { maxInstances: 64 });
      const tris = statics.flatMap((s) => triangles(mesh, { position: s.position, scale: s.scale }));
      const objects: Instance[] = [];
      for (let i = 0; i < 6; i++) {
        const position = [random() * 8 - 4, random() * 4 - 2, random() * 6 - 3], scale = [0.3 + random(), 0.5, i % 2 ? -0.7 : 0.7];
        const a = random() * 6, quaternion = [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
        objects.push(scene.add(0, { position, quaternion, scale }));
        tris.push(...triangles(mesh, { position, quaternion, scale }));
      }
      const many = addMany(scene, 0, 3);
      for (let i = 0; i < 3; i++) {
        many.transforms.set([i * 2 - 2, 2.5, 0, 0.5, 0, 0, 0, 1], i * 8);
        tris.push(...triangles(mesh, { position: [i * 2 - 2, 2.5, 0], scale: [0.5, 0.5, 0.5] }));
      }
      many.changed();
      frame(scene);
      assert.ok(compare(scene, tris) > 400);
      // Who was hit, in order: two boxes in a row, the nearer first.
      const hits = Array.from({ length: 8 }, createMeshHit);
      objects[0].position.set(20, 20, 0); objects[1].position.set(23, 20, 0);
      objects[0].rotation.set(0, 0, 0); objects[1].rotation.set(0, 0, 0);
      const ray = [30, 20.01, 0.02, -1, 0, 0];
      assert.equal(scene.pickAll(ray, hits), 4);
      assert.deepEqual(hits.slice(0, 4).map((h) => h.object), [objects[1], objects[1], objects[0], objects[0]]);
      hits.slice(0, 4).forEach((h) => sound(h, ray));
      objects[1].visible = false;
      assert.equal(scene.pickAll(ray, hits), 2);
      assert.equal(hits[0].object, objects[0]);
      objects[0].remove();
      assert.equal(scene.pickAll(ray, hits), 0);
      assert.equal(hits[0].object, null);
      assert.equal(scene.pickAll(ray, []), 0);
      assert.equal(scene.pickAll([-10, 2.51, 0.02, 1, 0, 0], []), 6);
      assert.equal(scene.pickAll([-10, 2.51, 0.02, 1, 0, 0], hits), 6);
      assert.deepEqual(hits.slice(0, 6).map((h) => h.blockIndex), [0, 0, 1, 1, 2, 2]);
    });
  });

  test(`a bending, morphing mesh of pick: 'posed' is hit where its joints and weights put it (${backend})`, async () => {
    // A strip along x of two joints, the weight shifting from one to the other, with a morph target that lifts it.
    const positions: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
    for (let i = 0; i <= 16; i++) {
      const w = i / 16;
      for (const z of [-1, 1]) { positions.push(i / 4, w * 0.1, z); joints.push(0, 1, 0, 0); weights.push(1 - w, w, 0, 0); }
      if (i < 16) indices.push(i * 2, i * 2 + 1, i * 2 + 3, i * 2, i * 2 + 3, i * 2 + 2);
    }
    const built = buildMesh({ name: 'arm', positions, joints, weights, indices });
    const deltas = new Int16Array(34 * 4);
    for (let v = 0; v < 34; v++) deltas[v * 4 + 1] = Math.round(32767 * Math.sin((v >> 1) / 3));
    const morph = { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [0.8, 1, 1] };
    const mesh: MeshDesc = { ...built, morph, pick: 'posed' };
    assert.equal(built.layout, 'skinned');
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene({ meshes: [mesh], materials: [{}], statics: [{ mesh: 0, position: [0, -6, 0], morphWeights: [-0.5] }] });
      const offset = scene.allocateJoints(2);
      const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
      scene.joints.set(identity, offset * 12);
      scene.joints.set(identity, offset * 12 + 12);
      scene.markJoints(offset, 2);
      const pose = { position: [1, 2, 0], scale: [2, 2, 2], weights: [1], offset };
      const arm = scene.add(0, { position: pose.position, scale: 2, jointOffset: offset, morphWeights: [1] });
      const still = triangles(mesh, { position: [0, -6, 0], weights: [-0.5] });
      frame(scene);
      const at = (): number[][] => [...still, ...triangles(mesh, { ...pose, joints: scene.joints })];
      assert.ok(compare(scene, at()) > 60);
      // Bend the second joint up by a right angle about (2, 0, 0), then change the weight.
      scene.joints.set([0, -1, 0, 2, 1, 0, 0, -2, 0, 0, 1, 0], offset * 12 + 12);
      scene.markJoints(offset + 1, 1);
      frame(scene);
      assert.ok(compare(scene, at()) > 60);
      arm.setMorphWeights([-1]);
      pose.weights = [-1];
      assert.ok(compare(scene, at()) > 60);
      assert.ok(scene.pickBytes > 34 * (12 + 12 + 8 + 6));
      // Where only the pose has it.
      const hit = createMeshHit(), tip = triangles(mesh, { ...pose, joints: scene.joints }).at(-1)!;
      const centre = [0, 1, 2].map((k) => (tip[k] + tip[k + 3] + tip[k + 6]) / 3);
      const ray = [centre[0] - 10, centre[1], centre[2], 1, 0, 0];
      assert.ok(scene.pick(ray, hit) && hit.object === arm);
      sound(hit, ray);
    });
  });
}

test("a deforming mesh is refused without pick: 'posed', and a wrong value is refused", async () => {
  const built = buildMesh({ name: 'arm', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], joints: [0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0], weights: [0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0] });
  await engineWith('webgpu', async (engine) => {
    await assert.rejects(engine.createScene({ meshes: [{ ...built, pick: true }] }), (e: unknown) => e instanceof EngineError && /pick: 'posed'/.test(e.message));
    await assert.rejects(engine.createScene({ meshes: [{ ...built, pick: 'pose' as 'posed' }] }), (e: unknown) => e instanceof EngineError && /true, false or 'posed'/.test(e.message));
  });
});

const fileModel = async (name: string) => {
  const bytes = new Uint8Array(readFileSync(`bench/.models/${name}/${name}.glb`));
  const pack = await openPack(buildPack([{ file: `${name}.glb`, bytes }], { codecs: nodeCodecs }).bytes);
  return { pack, name, events: [], warnings: [], pick: 'posed' as const };
};
const partsOf = (o: ModelInstance): Instance[] => (o as unknown as { _modelParts: Instance[] })._modelParts;

test('RiggedSimple posed by its clip is hit on the triangles it draws', { skip: !existsSync('bench/.models/RiggedSimple/RiggedSimple.glb') }, async () => {
  const hero = await fileModel('RiggedSimple');
  const content = await hero.pack.content();
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ models: { hero } });
    const source = scene.add('hero', { position: [1, 0, 2] }) as ModelInstance;
    source.play(source.clips[0]);
    for (let i = 0; i < 25; i++) frame(scene);
    const set = scene.internal.dynamic;
    const at = (): number[][] => partsOf(source).flatMap((part, i) => {
      const slot = part.slot, t = set.transforms, b = slot * 8;
      const jointOffset = (source as unknown as { _anim: { jointOffset: number } })._anim.jointOffset;
      return triangles(content.meshes[i], {
        position: [t[b], t[b + 1], t[b + 2]], quaternion: [t[b + 4], t[b + 5], t[b + 6], t[b + 7]], scale: [t[b + 3], t[b + 3], t[b + 3]],
        joints: scene.joints, offset: jointOffset,
      });
    });
    const posed = at();
    assert.ok(compare(scene, posed) > 300);
    // The clip bent it: the rest pose would be hit elsewhere.
    const rest = content.meshes.flatMap((m) => triangles(m, { position: [1, 0, 2] }));
    assert.ok(posed.some((t, i) => Math.hypot(t[0] - rest[i][0], t[1] - rest[i][1], t[2] - rest[i][2]) > 0.05));
    const hits = [createMeshHit()];
    const tip = posed[0], centre = [0, 1, 2].map((k) => (tip[k] + tip[k + 3] + tip[k + 6]) / 3);
    assert.ok(scene.pickAll([centre[0], centre[1], centre[2] + 20, 0, 0, -1], hits) > 0);
    assert.equal(hits[0].object, source);
  });
});

test('AnimatedMorphCube is hit where its weights put it', { skip: !existsSync('bench/.models/AnimatedMorphCube/AnimatedMorphCube.glb') }, async () => {
  const cube = await fileModel('AnimatedMorphCube');
  const content = await cube.pack.content();
  await engineWith('webgl2', async (engine, frame) => {
    const scene = await engine.createScene({ models: { cube } });
    const source = scene.add('cube') as ModelInstance;
    for (const weights of [[0, 0], [1, 0], [0.3, 0.8]]) {
      source.setMorphWeights(weights);
      frame(scene);
      const set = scene.internal.dynamic;
      const tris = partsOf(source).flatMap((part, i) => {
        const b = part.slot * 8, t = set.transforms;
        const jointOffset = (source as unknown as { _anim: { jointOffset: number } | null })._anim?.jointOffset ?? 0;
        return triangles(content.meshes[i], {
          position: [t[b], t[b + 1], t[b + 2]], quaternion: [t[b + 4], t[b + 5], t[b + 6], t[b + 7]], scale: [t[b + 3], t[b + 3], t[b + 3]],
          weights, joints: content.meshes[i].layout === 'skinned' ? scene.joints : undefined, offset: jointOffset,
        });
      });
      assert.ok(compare(scene, tris, 150, 2e-3) > 100, `weights ${weights}`);
    }
  });
});
