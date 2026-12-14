// A probe exactly on the edge where two faces of double meshes meet, at coordinates f32 cannot hold. The records keep
// the faces in f32, which moves each face's plane and edges by a rounding, so a ray leaving the probe near a face can
// see it at distance 0, pass it, or meet it a rounding off its authored plane. None of these is the right answer, and
// the double tracer the core replaced, for which the probe lay on both faces, answered many of these rays differently.
// What the core guarantees is checked here: a face through the probe is a front hit at exactly 0, passed, or met within
// the f32 rounding of the probe's coordinates from its authored plane; and every answer is a function of the scene and
// the ray alone, the same from a fresh scene, in any ray order and after a mesh moves away and back, so a grid with
// such a probe is the same in every bake and an incremental solve equals a fresh one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';
import type { DiffuseGiMesh } from '../../src/gi/types.ts';

/** Single-sided quads facing into the box [lo, hi], one mesh per face, in the order −x, +x, −y, +y, −z, +z. */
function room(lo: readonly number[], hi: readonly number[]): DiffuseGiMesh[] {
  const faces: DiffuseGiMesh[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3;
    const corner = (i: number, j: number) => {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      return p;
    };
    faces.push({ positions: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)].flat(),
      indices: side ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3], albedo: [0.8, 0.8, 0.8] });
  }
  return faces;
}

// The probe lies on the edge of the −x wall (mesh 0, x = 1.2) and the ceiling (mesh 3, y = 1.1), planes that f32
// moves by up to 5e-8. Each face's records hold the probe's rounded position or miss it by a rounding at the edge.
const inputs = room([1.2, -1, -1], [3.2, 1.1, 1]), probe = [1.2, 1.1, 0.3], RAYS = 4096;
/** The faces through the probe: mesh, axis of its plane, the plane's authored coordinate. */
const faces = [[0, 0, 1.2], [3, 1, 1.1]] as const;
// Half an f32 step at 1.2 is 6e-8: a face's records lie within this of its authored plane.
const ROUNDING = 2 ** -23 * 1.2;

/** Golden-angle directions over the sphere, as the solver's. */
function directions(count: number): Float64Array {
  const values = new Float64Array(count * 3), golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - 2 * (i + 0.5) / count, radial = Math.sqrt(1 - y * y), angle = i * golden;
    values[i * 3] = radial * Math.cos(angle); values[i * 3 + 1] = y; values[i * 3 + 2] = radial * Math.sin(angle);
  }
  return values;
}

/** Each ray's answer from the probe, as [mesh (−1 for a miss), triangle, front, distance], traced in the order given. */
function answers(meshes: readonly DiffuseMesh[], scene: ProbeScene, order: readonly number[]): (readonly number[])[] {
  const query = new ProbeRayQuery(scene, meshes.length), ray = new Float64Array([...probe, 0, 0, 0, 6, 0]), rays = directions(RAYS);
  query.preparePrimary(meshes, ray);
  const out: (readonly number[])[] = [];
  for (const i of order) {
    ray[3] = rays[i * 3]; ray[4] = rays[i * 3 + 1]; ray[5] = rays[i * 3 + 2];
    out[i] = query.trace(meshes, ray, false) ? [query.mesh, query.triangle, query.front ? 1 : 0, query.distance] : [-1, -1, 0, Infinity];
  }
  return out;
}

test('a probe on an edge of meshes f32 rounds meets each face through it at 0, a rounding away or not at all', () => {
  const meshes = inputs.map(input => new DiffuseMesh(input)), scene = new ProbeScene(meshes, inputs);
  for (const [mesh] of faces) assert.equal(scene.exact[mesh], 0, `mesh ${mesh}'s records differ from its double triangles`);
  const forward = [...Array(RAYS).keys()], first = answers(meshes, scene, forward), rays = directions(RAYS);
  // Rays that stop on a face through the probe at 0, rays that meet one a rounding off its plane, and rays into the
  // front of one (+x for the wall, −y for the ceiling) that pass both.
  let atZero = 0, nearby = 0, passed = 0;
  for (let i = 0; i < RAYS; i++) {
    const [mesh, , front, distance] = first[i], face = faces.find(([m]) => m === mesh);
    if (face !== undefined) {
      if (distance === 0) {
        assert.equal(front, 1, `ray ${i}: a hit at 0 is on a front face`);
        atZero++;
      } else {
        const offPlane = Math.abs(distance * rays[i * 3 + face[1]]);
        assert.ok(offPlane <= ROUNDING, `ray ${i}: mesh ${mesh} met ${offPlane} off its plane`);
        nearby++;
      }
    } else if (rays[i * 3] > 0 || rays[i * 3 + 1] > 0) {
      passed++;
    }
  }
  console.log(`${atZero} rays stop at 0, ${nearby} meet a face a rounding off its plane, ${passed} into a face's front pass both`);
  assert.ok(atZero > 0 && nearby > 0 && passed > 0, 'all three answers occur');

  const fresh = inputs.map(input => new DiffuseMesh(input));
  assert.deepEqual(answers(fresh, new ProbeScene(fresh, inputs), forward.toReversed()), first, 'a fresh scene, rays in reverse order');
  meshes[0].setTransform([-5, 0, 0]);
  scene.sync();
  assert.notDeepEqual(answers(meshes, scene, forward), first, 'the moved wall changes the answers');
  meshes[0].setTransform([0, 0, 0]);
  scene.sync();
  assert.deepEqual(answers(meshes, scene, forward), first, 'the wall moved away and back');
});

test('a grid with a probe on that edge is the same in every bake, and incrementally as in a fresh bake', () => {
  // Probe 6 of the 3 × 3 × 2 grid is the probe above; a crate moves inside the room.
  const crate = { ...box(0.3, 0.3, 0.3), albedo: [0.9, 0.5, 0.1] as const, position: [2.2, -0.6, 0.2] };
  const scene = (position: readonly number[]): DiffuseGiOptions => ({
    bounds: { min: [1.2, -0.9, 0.3], max: [3, 1.1, 0.9] }, size: [3, 3, 2], maxRayDistance: 6, raysPerProbe: 128,
    meshes: [...inputs, { ...crate, position }], lights: [{ kind: 'point', position: [2.4, 0.6, -0.3], intensity: 3 }], bounces: 1,
  });
  const first = createDiffuseGi(scene(crate.position)).bake();
  assert.deepEqual(createDiffuseGi(scene(crate.position)).bake(), first, 'two bakes');
  const gi = createDynamicDiffuseGi(scene(crate.position));
  assert.deepEqual(gi.bake(), first, 'the spatial producer\'s bake');
  for (const position of [[1.6, -0.6, 0.6], crate.position]) {
    gi.setMeshTransform(inputs.length, position);
    while (gi.pendingProbes > 0) gi.update(4);
    assert.deepEqual(gi.grid, createDiffuseGi(scene(position)).bake(), `the crate at ${position}`);
  }
  assert.deepEqual(gi.grid, first, 'the crate back where it started');
});
