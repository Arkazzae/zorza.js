import { createAdapter } from '../physics/adapters/engine.ts';
import { buildPhysicsScene, type PBody } from '../physics/scenes.ts';
import { box, builder, finish } from './geometry.ts';
import type { MeshData, Scene } from './types.ts';

function boxMesh(name: string, body: PBody): MeshData {
  const shape = body.shape;
  if (shape.kind !== 'box') throw new Error(`pile1000: expected a box for ${name}`);
  const b = builder();
  box(b, shape.hx * 2, shape.hy * 2, shape.hz * 2);
  return finish(b, name);
}

/** Each renderer consumes the same live pile and its own engine's instance upload path. */
export function buildPhysicsRender(): Scene {
  const fixture = buildPhysicsScene('pile1000', 1);
  const solver = createAdapter();
  solver.build(fixture, {});
  const bodyIds: number[] = [];
  const statics = fixture.bodies.filter(b => !b.dynamic);
  for (let i = 0; i < fixture.bodies.length; i++) if (fixture.bodies[i].dynamic) bodyIds.push(i);
  const count = bodyIds.length;
  const meshes = [boxMesh('crate', fixture.bodies[bodyIds[0]]), ...statics.map((b, i) => boxMesh(`container-${i}`, b))];
  const containerTrs = new Float32Array(statics.length * 8);
  for (let i = 0; i < statics.length; i++) containerTrs.set([...statics[i].p, 1, ...statics[i].q], i * 8);
  const materialOfMesh = new Int32Array(meshes.length).fill(-1);
  materialOfMesh[0] = 0;
  const pose = new Float64Array(7);
  let tick = 0;
  return {
    name: 'physics-render', meshes, textures: [],
    materials: [
      { name: 'crate', color: [0.62, 0.3, 0.14], roughness: 0.9, metallic: 0 },
      { name: 'pen', color: [0.25, 0.31, 0.33], roughness: 1, metallic: 0 },
    ],
    statics: {
      count: statics.length, mesh: Int32Array.from(statics, (_, i) => i + 1),
      material: new Int32Array(statics.length).fill(1), trs: containerTrs,
    },
    instances: {
      count, mesh: new Int32Array(count), materialOfMesh, tint: new Float32Array(count * 4).fill(1),
      paletteIndex: new Uint8Array(count), palette: [[1, 1, 1, 1]],
    },
    lights: [{ color: [1, 1, 1], intensity: 760, range: 70 }], lightPositions: new Float32Array([-7, 15, 6]), lightsMove: false,
    skinned: null, fovY: 50 * Math.PI / 180, near: 0.1, far: 100, clear: [0.012, 0.010, 0.009], chunkSize: 16,
    triangles: statics.length * 12,
    camera(frame, out) {
      const angle = 0.55 + frame * 0.001;
      out.eye[0] = 16 * Math.sin(angle); out.eye[1] = 16; out.eye[2] = 16 * Math.cos(angle);
      out.target[0] = 0; out.target[1] = 2.5; out.target[2] = 0;
    },
    update(frame, arrays) {
      // The verification screenshot can revisit an earlier frame after timing finishes.
      if (frame < tick) { solver.build(fixture, {}); tick = 0; }
      while (tick < frame) { solver.step(); tick++; }
      const tr = arrays.instanceTrs;
      for (let i = 0; i < count; i++) {
        solver.pose(bodyIds[i], pose);
        const o = i * 8;
        tr[o] = pose[0]; tr[o + 1] = pose[1]; tr[o + 2] = pose[2]; tr[o + 3] = 1;
        tr[o + 4] = pose[3]; tr[o + 5] = pose[4]; tr[o + 6] = pose[5]; tr[o + 7] = pose[6];
      }
    },
  };
}
