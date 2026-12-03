import { box, builder, finish, plane } from './geometry.ts';
import { CHURN_COUNT } from './churn.ts';
import type { Scene } from './types.ts';

export function buildChurn(): Scene {
  const columns = 250, rows = CHURN_COUNT / columns, spacing = 0.72;
  const ground = builder(), crate = builder();
  plane(ground, columns * spacing + 6, rows * spacing + 6, 1, 1, 1);
  box(crate, 0.36, 0.54, 0.36);
  return {
    name: 'churn',
    meshes: [finish(ground, 'ground'), finish(crate, 'crate')],
    materials: [
      { name: 'ground', color: [0.14, 0.16, 0.18], roughness: 0.85, metallic: 0 },
      { name: 'crate', color: [0.52, 0.31, 0.16], roughness: 0.8, metallic: 0 },
    ],
    textures: [],
    statics: { count: 1, mesh: Int32Array.of(0), material: Int32Array.of(0), trs: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1) },
    lights: [{ color: [1, 0.96, 0.9], intensity: 16500, range: 300 }],
    lightPositions: Float32Array.of(-12, 72, 35),
    lightsMove: false, instances: null, skinned: null,
    churn: {
      mesh: 1, material: 1,
      writePose(id, out) {
        const cell = id % CHURN_COUNT, wave = Math.floor(id / CHURN_COUNT);
        const col = cell % columns, row = Math.floor(cell / columns);
        const shape = (wave + col * 3 + row * 5) % 4;
        const scale = 0.76 + shape * 0.14;
        out[0] = (col - (columns - 1) / 2) * spacing + (shape - 1.5) * 0.045;
        out[1] = 0.27 * scale;
        out[2] = (row - (rows - 1) / 2) * spacing;
        out[3] = scale;
        out[4] = 0; out[5] = 0; out[6] = 0; out[7] = 1;
      },
    },
    fovY: 50 * Math.PI / 180, near: 0.3, far: 350, clear: [0.012, 0.010, 0.009], chunkSize: 16,
    triangles: 2,
    camera(frame, out) {
      const x = 25 * Math.sin(frame * 0.002);
      out.eye[0] = x; out.eye[1] = 28; out.eye[2] = 79;
      out.target[0] = x * 0.45; out.target[1] = 0; out.target[2] = 15;
    },
    update() {},
  };
}
