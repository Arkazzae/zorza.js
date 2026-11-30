// The quality suite's engine-neutral scene (bench/quality/fit.ts): bounds read
// from a GLB through node transforms, instances and skins; a camera that holds
// the whole box; lights that give every model the same irradiance; and the
// animation moment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIME, FIT_MARGIN, FOV_Y, LIGHT_MIN_DISTANCE, animationSpec, fitCamera, fitLights, fitScene, readGlb, sceneBounds,
  type Bounds, type CameraSpec,
} from '../../bench/quality/fit.ts';

/** A GLB from its JSON and the float arrays of its BIN chunk; returns the byte offset of each array. */
function glb(build: (offsets: number[]) => unknown, arrays: number[][] = []): Uint8Array {
  const offsets: number[] = [];
  let length = 0;
  for (const a of arrays) { offsets.push(length); length += a.length * 4; }
  const bin = new Uint8Array(length);
  const dv = new DataView(bin.buffer);
  arrays.forEach((a, k) => a.forEach((v, i) => dv.setFloat32(offsets[k] + i * 4, v, true)));
  let json = new TextEncoder().encode(JSON.stringify(build(offsets)));
  const padded = new Uint8Array(Math.ceil(json.length / 4) * 4).fill(0x20);
  padded.set(json);
  json = padded;
  const out = new Uint8Array(12 + 8 + json.length + (bin.length ? 8 + bin.length : 0));
  const o = new DataView(out.buffer);
  o.setUint32(0, 0x46546c67, true); o.setUint32(4, 2, true); o.setUint32(8, out.length, true);
  o.setUint32(12, json.length, true); o.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  if (bin.length) {
    o.setUint32(20 + json.length, bin.length, true); o.setUint32(24 + json.length, 0x004e4942, true);
    out.set(bin, 28 + json.length);
  }
  return out;
}

/** A unit cube mesh (−0.5 … 0.5) as accessor 0; only its declared bounds matter here. */
const CUBE = { accessors: [{ componentType: 5126, type: 'VEC3', count: 8, min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] };
const near = (a: number, b: number, tol = 1e-9): boolean => Math.abs(a - b) <= tol;
function assertBounds(b: Bounds, min: number[], max: number[], tol = 1e-6): void {
  for (let k = 0; k < 3; k++) {
    assert.ok(near(b.min[k], min[k], tol), `min[${k}] = ${b.min[k]}, want ${min[k]}`);
    assert.ok(near(b.max[k], max[k], tol), `max[${k}] = ${b.max[k]}, want ${max[k]}`);
  }
}

test('readGlb reads the JSON and BIN chunks and refuses other files', () => {
  const doc = readGlb(glb(() => ({ asset: { version: '2.0' }, nodes: [] }), [[1, 2, 3]]));
  assert.equal(doc.json.asset.version, '2.0');
  assert.equal(doc.bin?.length, 12);
  assert.equal(new DataView(doc.bin!.buffer, doc.bin!.byteOffset).getFloat32(4, true), 2);
  assert.equal(readGlb(glb(() => ({}))).bin, null);
  assert.throws(() => readGlb(new TextEncoder().encode('{"asset":{"version":"2.0"}}        ')), /not a GLB/);
});

test('sceneBounds carries the declared bounds through translation, rotation, scale and a matrix', () => {
  const s = Math.SQRT1_2;
  const doc = readGlb(glb(() => ({
    ...CUBE, scene: 0, scenes: [{ nodes: [0, 2, 3] }],
    nodes: [
      // A parent that moves and doubles its child; the child turns a quarter about Z and stretches along its own X.
      { translation: [10, 0, 0], scale: [2, 2, 2], children: [1] },
      { mesh: 0, rotation: [0, 0, s, s], scale: [3, 1, 1] },
      // The same placement as node 0 × node 1 written as one matrix, moved to z = 20.
      { mesh: 0, matrix: [0, 6, 0, 0, -2, 0, 0, 0, 0, 0, 2, 0, 10, 0, 20, 1] },
      // Not in the scene's node list through any parent: must not count.
      { translation: [0, 0, 0] },
      { mesh: 0, translation: [1000, 1000, 1000] },
    ],
  })));
  // The stretched X (±1.5) points along world Y after the turn, doubled: ±3; X and Z are ±1.
  assertBounds(sceneBounds(doc), [9, -3, -1], [11, 3, 21]);
});

test('sceneBounds takes the default scene, or every root when the file names none', () => {
  const nodes = [{ mesh: 0, translation: [0, 0, 0] }, { mesh: 0, translation: [5, 0, 0] }];
  assertBounds(sceneBounds(readGlb(glb(() => ({ ...CUBE, scene: 1, scenes: [{ nodes: [0] }, { nodes: [1] }], nodes })))), [4.5, -0.5, -0.5], [5.5, 0.5, 0.5]);
  assertBounds(sceneBounds(readGlb(glb(() => ({ ...CUBE, nodes })))), [-0.5, -0.5, -0.5], [5.5, 0.5, 0.5]);
});

test('sceneBounds counts an instanced node once per instance and not at the node itself', () => {
  const doc = readGlb(glb((o) => ({
    accessors: [
      CUBE.accessors[0],
      { bufferView: 0, componentType: 5126, type: 'VEC3', count: 2 },
      { bufferView: 1, componentType: 5126, type: 'VEC3', count: 2 },
    ],
    bufferViews: [{ buffer: 0, byteOffset: o[0], byteLength: 24 }, { buffer: 0, byteOffset: o[1], byteLength: 24 }],
    buffers: [{ byteLength: 48 }],
    meshes: CUBE.meshes,
    nodes: [{ mesh: 0, translation: [0, 100, 0], extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1, SCALE: 2 } } } }],
  }), [[10, 0, 0, 20, 0, 0], [1, 1, 1, 4, 4, 4]]));
  // Instance 0 at x = 10 (unit cube), instance 1 at x = 20 (side 4); both under the node's y = 100.
  assertBounds(sceneBounds(doc), [9.5, 98, -2], [22, 102, 2]);
});

test('sceneBounds places a skinned mesh by its joints, not by its own node', () => {
  // One joint whose world transform is a translation by (0, 7, 0) and whose inverse bind matrix is the identity.
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const doc = readGlb(glb((o) => ({
    accessors: [CUBE.accessors[0], { bufferView: 0, componentType: 5126, type: 'MAT4', count: 1 }],
    bufferViews: [{ buffer: 0, byteOffset: o[0], byteLength: 64 }], buffers: [{ byteLength: 64 }],
    meshes: CUBE.meshes, skins: [{ joints: [1], inverseBindMatrices: 1 }],
    nodes: [{ mesh: 0, skin: 0, translation: [500, 0, 0] }, { translation: [0, 7, 0] }],
  }), [identity]));
  assertBounds(sceneBounds(doc), [-0.5, 6.5, -0.5], [0.5, 7.5, 0.5]);
});

test('sceneBounds fails clearly when nothing has bounds', () => {
  assert.throws(() => sceneBounds(readGlb(glb(() => ({ nodes: [{ translation: [1, 2, 3] }] })))), /no mesh with POSITION bounds/);
});

/** Normalised device coordinates of a point, for a camera with the world's +Y up. */
function project(c: CameraSpec, aspect: number, p: number[]): { x: number; y: number; depth: number } {
  const back = [c.eye[0] - c.target[0], c.eye[1] - c.target[1], c.eye[2] - c.target[2]];
  const l = Math.hypot(back[0], back[1], back[2]);
  for (let k = 0; k < 3; k++) back[k] /= l;
  const right = [back[2], 0, -back[0]], rl = Math.hypot(right[0], right[2]);
  right[0] /= rl; right[2] /= rl;
  const up = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
  const d = [p[0] - c.eye[0], p[1] - c.eye[1], p[2] - c.eye[2]];
  const depth = -(d[0] * back[0] + d[1] * back[1] + d[2] * back[2]);
  const t = Math.tan(c.fovY / 2);
  return { x: (d[0] * right[0] + d[1] * right[1] + d[2] * right[2]) / (depth * t * aspect), y: (d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / (depth * t), depth };
}
const corners = (b: Bounds): number[][] => Array.from({ length: 8 }, (_, k) => [k & 1 ? b.max[0] : b.min[0], k & 2 ? b.max[1] : b.min[1], k & 4 ? b.max[2] : b.min[2]]);

test('fitCamera holds all eight corners inside the frame and comes as close as the margin allows', () => {
  const boxes: Bounds[] = [
    { min: [-1, -1, -1], max: [1, 1, 1] },
    { min: [-8, 0, -0.01], max: [8, 3, 0.01] }, // a wide, flat test card
    { min: [100, -50, 20], max: [100.02, -49.9, 20.05] }, // small and far from the origin
    { min: [-0.2, 0, -0.2], max: [0.2, 30, 0.2] }, // a tall pole
  ];
  for (const b of boxes) for (const aspect of [4 / 3, 16 / 9, 0.6]) for (const [yaw, pitch] of [[0, 0], [25, 12], [-140, 40], [90, -20]]) {
    const c = fitCamera(b, aspect, yaw, pitch);
    // The same camera without the margin: there the outermost corner must touch the frame's edge.
    const touching: CameraSpec = { ...c, eye: [0, 1, 2].map((k) => c.target[k] + (c.eye[k] - c.target[k]) / FIT_MARGIN) as [number, number, number] };
    let reach = 0, tight = 0;
    for (const p of corners(b)) {
      const n = project(c, aspect, p), t = project(touching, aspect, p);
      assert.ok(n.depth > c.near && n.depth < c.far, `a corner at depth ${n.depth} lies outside ${c.near} … ${c.far}`);
      reach = Math.max(reach, Math.abs(n.x), Math.abs(n.y));
      tight = Math.max(tight, Math.abs(t.x), Math.abs(t.y));
    }
    assert.ok(reach < 1, `a corner at ${reach} of the half-frame is outside`);
    assert.ok(near(tight, 1, 1e-9), `without the margin the outermost corner is at ${tight}, not on the edge`);
    assert.equal(c.fovY, FOV_Y);
    assert.deepEqual(c.target, [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2]);
  }
});

test('fitCamera looks from the direction asked for', () => {
  const b: Bounds = { min: [-1, -1, -1], max: [1, 1, 1] };
  const front = fitCamera(b, 1, 0, 0);
  assert.ok(near(front.eye[0], 0) && near(front.eye[1], 0) && front.eye[2] > 1, 'yaw 0, pitch 0 looks down −Z from +Z');
  const side = fitCamera(b, 1, 90, 0);
  assert.ok(side.eye[0] > 1 && near(side.eye[2], 0, 1e-9), 'yaw 90 stands on +X');
  assert.ok(fitCamera(b, 1, 0, 30).eye[1] > 0, 'positive pitch is above the horizon');
});

test('fitCamera gives a degenerate model a camera with a positive near plane', () => {
  const c = fitCamera({ min: [3, 3, 3], max: [3, 3, 3] }, 4 / 3);
  assert.ok(c.near > 0 && c.far > c.near && Number.isFinite(c.eye[2]));
});

test('fitLights gives a model of any size the same irradiance at its centre, from the same side of the camera', () => {
  const rig = (scale: number): ReturnType<typeof fitLights> => {
    const b: Bounds = { min: [-scale, -scale, -scale], max: [scale, scale, scale] };
    return fitLights(b, fitCamera(b, 4 / 3, 25, 12));
  };
  const big = rig(50), small = rig(0.01), unit = rig(1);
  for (const lights of [big, small, unit]) {
    assert.equal(lights.length, 3);
    for (const [k, l] of lights.entries()) {
      const d = Math.hypot(l.position[0], l.position[1], l.position[2]);
      assert.ok(d >= LIGHT_MIN_DISTANCE - 1e-12, `light ${k} stands ${d} away`);
      // Irradiance at the centre, facing the light: intensity / d².
      assert.ok(near(l.intensity / (d * d), unit[k].intensity / Math.hypot(...unit[k].position) ** 2, 1e-9), `light ${k} irradiance`);
      assert.ok(near(l.range / d, 25, 1e-9));
    }
  }
  // A large model is lit from four radii; a small one from the minimum distance.
  assert.ok(near(Math.hypot(...big[0].position), 4 * 50 * Math.sqrt(3), 1e-6));
  assert.ok(near(Math.hypot(...small[0].position), LIGHT_MIN_DISTANCE, 1e-12));

  // Camera-relative: the key light is to the camera's right and above, on the camera's side; the rim is behind the model.
  const b: Bounds = { min: [-1, -1, -1], max: [1, 1, 1] };
  for (const yaw of [0, 90, 200]) {
    const c = fitCamera(b, 1, yaw, 0);
    const [key, fill, rim] = fitLights(b, c);
    const back = [c.eye[0] / Math.hypot(...c.eye), 0, c.eye[2] / Math.hypot(...c.eye)], right = [back[2], 0, -back[0]];
    const along = (p: number[], axis: number[]): number => p[0] * axis[0] + p[1] * axis[1] + p[2] * axis[2];
    assert.ok(along(key.position, right) > 0 && key.position[1] > 0 && along(key.position, back) > 0, `key at yaw ${yaw}`);
    assert.ok(along(fill.position, right) < 0 && along(fill.position, back) > 0, `fill at yaw ${yaw}`);
    assert.ok(along(rim.position, back) < 0, `rim at yaw ${yaw}`);
  }
});

test('animationSpec names clips as the packer does and reads lengths from the sampler inputs', () => {
  const doc = readGlb(glb((o) => ({
    accessors: [
      { componentType: 5126, type: 'SCALAR', count: 2, min: [0], max: [2.5] },
      { componentType: 5126, type: 'SCALAR', count: 2, min: [0], max: [4] },
      // No declared maximum: the length must come from the data.
      { bufferView: 0, componentType: 5126, type: 'SCALAR', count: 3 },
    ],
    bufferViews: [{ buffer: 0, byteOffset: o[0], byteLength: 12 }], buffers: [{ byteLength: 12 }],
    animations: [
      { name: 'Walk', samplers: [{ input: 0, output: 9 }], channels: [] },
      { samplers: [{ input: 0, output: 9 }, { input: 1, output: 9 }], channels: [] },
      { name: '', samplers: [{ input: 2, output: 9 }], channels: [] },
    ],
  }), [[0, 3, 6]]));
  assert.deepEqual(animationSpec(doc), { indices: [0], names: ['Walk'], duration: 2.5, time: DEFAULT_TIME * 2.5 });
  assert.deepEqual(animationSpec(doc, 1, 0.5), { indices: [1], names: ['animation1'], duration: 4, time: 2 });
  assert.deepEqual(animationSpec(doc, 2, 1), { indices: [2], names: ['animation2'], duration: 6, time: 6 });
  assert.deepEqual(animationSpec(doc, 'all', 0.5), { indices: [0, 1, 2], names: ['Walk', 'animation1', 'animation2'], duration: 6, time: 3 });
  assert.throws(() => animationSpec(doc, 7), /no animation 7/);
  assert.equal(animationSpec(readGlb(glb(() => ({ ...CUBE, nodes: [{ mesh: 0 }] })))), null);
});

test('fitScene puts the three together', () => {
  const s = fitScene(readGlb(glb(() => ({ ...CUBE, nodes: [{ mesh: 0, translation: [2, 0, 0] }] }))), 4 / 3, [0, 0]);
  assertBounds(s.bounds, [1.5, -0.5, -0.5], [2.5, 0.5, 0.5]);
  assert.deepEqual(s.camera.target, [2, 0, 0]);
  assert.equal(s.lights.length, 3);
  assert.equal(s.animation, null);
});
