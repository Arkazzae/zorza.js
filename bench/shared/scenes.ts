// The benchmark scenes, described once and built identically for
// every engine. All randomness is seeded; all motion is driven by the frame
// index (60 frames per simulated second), so the capped run, the uncapped run
// and the screenshot see the same state at the same frame.

import { createRng, srgb } from './rng.ts';
import { box, builder, capsule, cylinder, finish, grid, plane, sphere, torus, triangleCount } from './geometry.ts';
import { checker, planks, softDot, uvGrid } from './textures.ts';
import { BENCH_HEMISPHERE } from './lighting.ts';
import { SHADOW_LIGHTING } from './shadow-lighting.ts';
import { createAnimBlendUpdate } from './animblend.ts';
import type { CameraPose, FrameArrays, LightData, MaterialData, MeshData, ParticleSet, Scene, SkinnedSet, StaticSet, TextureData } from './types.ts';

import { buildPostScene, postEffects } from './post-scene.ts';
import { buildChurn } from './churn-scene.ts';
import { buildClosedFormParticles } from './closed-form-particles.ts';

export const SCENES = ['static10k', 'instances100k', 'skinned200', 'animblend', 'lights500', 'particles100k', 'anchors', 'ambient', 'physics-render', 'blend', 'materials', 'shadows', 'post', 'churn', 'particles', 'sway', 'viewer-materials'] as const;
export type SceneName = (typeof SCENES)[number];

const FOV = (50 * Math.PI) / 180;
const CLEAR: [number, number, number] = [0.012, 0.010, 0.009];
const STEP = 1 / 60;

function setPose(out: CameraPose, ex: number, ey: number, ez: number, tx: number, ty: number, tz: number): void {
  out.eye[0] = ex; out.eye[1] = ey; out.eye[2] = ez;
  out.target[0] = tx; out.target[1] = ty; out.target[2] = tz;
}

class StaticList {
  mesh: number[] = [];
  material: number[] = [];
  trs: number[] = [];
  add(mesh: number, material: number, px: number, py: number, pz: number, yaw = 0, scale = 1): void {
    this.mesh.push(mesh); this.material.push(material);
    this.trs.push(px, py, pz, scale, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2));
  }
  done(): StaticSet {
    return { count: this.mesh.length, mesh: Int32Array.from(this.mesh), material: Int32Array.from(this.material), trs: Float32Array.from(this.trs) };
  }
}

function staticTriangles(meshes: readonly MeshData[], st: StaticSet): number {
  let t = 0;
  for (let i = 0; i < st.count; i++) t += triangleCount(meshes[st.mesh[i]]);
  return t;
}

function fixedLights(lights: LightData[], positions: number[]): Float32Array {
  return Float32Array.from(positions);
}

// ---------------------------------------------------------------------------
// static10k: 10,000 distinct static meshes over a 400 m field, flown through.

export function buildStatic10k(): Scene {
  const textures: TextureData[] = [
    planks('planks', 256, [170, 125, 85]),
    checker('checker', 256, 8, [200, 196, 186], [90, 86, 80]),
    uvGrid('uvgrid', 256),
  ];
  const materials: MaterialData[] = [
    { name: 'ground', color: [1, 1, 1], roughness: 0.9, metallic: 0, map: 1 },
    { name: 'wood', color: [1, 1, 1], roughness: 0.6, metallic: 0, map: 0 },
    { name: 'tiles', color: [1, 1, 1], roughness: 0.35, metallic: 0, map: 2 },
    { name: 'red', color: srgb(170, 40, 35), roughness: 0.7, metallic: 0 },
    { name: 'teal', color: srgb(40, 130, 130), roughness: 0.5, metallic: 0 },
    { name: 'ivory', color: srgb(225, 215, 190), roughness: 0.3, metallic: 0 },
    { name: 'brass', color: srgb(225, 182, 105), roughness: 0.45, metallic: 1 },
  ];
  const GRID = 100, SPACING = 4;
  const meshes: MeshData[] = [];
  const st = new StaticList();
  let b = builder(); plane(b, GRID * SPACING + 20, GRID * SPACING + 20, 8, 8, 60);
  meshes.push(finish(b, 'ground'));
  st.add(0, 0, 0, 0, 0);
  const rng = createRng(77);
  for (let i = 0; i < GRID * GRID; i++) {
    b = builder();
    const kind = (rng() * 5) | 0, j = (rng() * 6) | 0;
    const size = 0.35 + rng() * 0.9;
    if (kind === 0) sphere(b, size, 10 + j, 7 + (j >> 1));
    else if (kind === 1) torus(b, size * 0.8, size * 0.3, 12 + j, 6 + (j >> 1));
    else if (kind === 2) box(b, size * 1.6, size * (1 + rng() * 2), size * 1.6, 1 + (j & 1));
    else if (kind === 3) cylinder(b, size * 0.6, size * (1.5 + rng()), 10 + j, 1 + (j & 1));
    else capsule(b, size * 0.45, size * (2 + rng()), 10 + j, 8 + (j >> 1));
    const m = finish(b, `prop${i}`);
    meshes.push(m);
    const gx = i % GRID, gz = (i / GRID) | 0;
    st.add(meshes.length - 1, 1 + ((rng() * (materials.length - 1)) | 0),
      (gx - GRID / 2 + 0.5) * SPACING + (rng() - 0.5) * 2, -m.min[1], (gz - GRID / 2 + 0.5) * SPACING + (rng() - 0.5) * 2, rng() * Math.PI * 2);
  }
  const statics = st.done();
  const lights: LightData[] = [];
  const lp: number[] = [];
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
    lights.push({ color: k & 1 ? [1, 0.9, 0.8] : [0.85, 0.9, 1], intensity: 50000, range: 600 });
    lp.push(Math.cos(a) * 170, 90, Math.sin(a) * 170);
  }
  return {
    name: 'static10k', meshes, textures, materials, statics, lights, lightPositions: fixedLights(lights, lp), lightsMove: false,
    instances: null, skinned: null, fovY: FOV, near: 0.1, far: 1500, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      // A closed, smooth flight over the field at 5–9 m, looking ahead and slightly down.
      const t = frame / 60;
      const x = 150 * Math.sin(0.05 * t), z = 150 * Math.sin(0.034 * t + 1);
      const dx = 150 * 0.05 * Math.cos(0.05 * t), dz = 150 * 0.034 * Math.cos(0.034 * t + 1);
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      const y = 7 + 2 * Math.sin(0.3 * t);
      setPose(out, x, y, z, x + (dx / l) * 20, y - 3, z + (dz / l) * 20);
    },
    update() {},
  };
}

// ---------------------------------------------------------------------------
// instances100k: 100,000 instances of four meshes, every transform rewritten every frame.

export const INSTANCE_COUNT = 100000;

export function buildInstances100k(): Scene {
  const textures: TextureData[] = [checker('checker', 256, 8, [190, 186, 176], [80, 76, 70])];
  const materials: MaterialData[] = [
    { name: 'ground', color: [1, 1, 1], roughness: 0.9, metallic: 0, map: 0 },
    { name: 'matte', color: [1, 1, 1], roughness: 0.55, metallic: 0 },
    { name: 'satin', color: [1, 1, 1], roughness: 0.3, metallic: 0 },
  ];
  const meshes: MeshData[] = [];
  let b = builder(); plane(b, 340, 340, 4, 4, 40); meshes.push(finish(b, 'ground'));
  b = builder(); box(b, 0.5, 0.5, 0.5, 1); meshes.push(finish(b, 'cube'));
  b = builder(); sphere(b, 0.3, 8, 5); meshes.push(finish(b, 'ball'));
  b = builder(); torus(b, 0.28, 0.1, 10, 5); meshes.push(finish(b, 'ring'));
  b = builder(); cylinder(b, 0.22, 0.5, 8, 1); meshes.push(finish(b, 'can'));
  const st = new StaticList();
  st.add(0, 0, 0, 0, 0);
  const statics = st.done();
  const palette: [number, number, number, number][] = [
    [...srgb(220, 80, 60), 1], [...srgb(60, 150, 220), 1], [...srgb(240, 200, 80), 1],
    [...srgb(90, 190, 110), 1], [...srgb(200, 200, 210), 1], [...srgb(170, 90, 200), 1],
  ];
  const N = INSTANCE_COUNT;
  // Grouped by mesh (25k each, mesh 1..4) so instanced engines get contiguous ranges.
  const mesh = new Int32Array(N), paletteIndex = new Uint8Array(N), tint = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) {
    mesh[i] = 1 + Math.floor((i * 4) / N);
    paletteIndex[i] = i % palette.length;
    tint.set(palette[paletteIndex[i]], i * 4);
  }
  const materialOfMesh = Int32Array.from([-1, 1, 2, 1, 2]);

  // Per instance: orbit radius and height, orbit angle (cos, sin) and its per-step rotation,
  // spin axis, spin half-angle (cos, sin) and its per-step rotation. Rotation
  // recurrences: no trig per instance per frame.
  const rng = createRng(5);
  const radius = new Float32Array(N), height = new Float32Array(N);
  const oc = new Float64Array(N), os = new Float64Array(N), ostepC = new Float64Array(N), ostepS = new Float64Array(N);
  const axis = new Float32Array(N * 3);
  const sc = new Float64Array(N), ss = new Float64Array(N), sstepC = new Float64Array(N), sstepS = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const r = 6 + Math.sqrt(rng()) * 150;
    radius[i] = r;
    height[i] = 0.6 + rng() * 6 + 3 * Math.exp(-r / 40);
    const a = rng() * Math.PI * 2;
    oc[i] = Math.cos(a); os[i] = Math.sin(a);
    const w = (1.4 / Math.sqrt(r)) * STEP;
    ostepC[i] = Math.cos(w); ostepS[i] = Math.sin(w);
    let ax = rng() - 0.5, ay = rng() - 0.5, az = rng() - 0.5;
    const l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    axis[i * 3] = ax / l; axis[i * 3 + 1] = ay / l; axis[i * 3 + 2] = az / l;
    const h = rng() * Math.PI;
    sc[i] = Math.cos(h); ss[i] = Math.sin(h);
    const sw = (0.5 + rng() * 2) * STEP * 0.5;
    sstepC[i] = Math.cos(sw); sstepS[i] = Math.sin(sw);
  }
  // Initial angles, to replay from frame 0 when a frame is rendered again out of order.
  const oc0 = oc.slice(), os0 = os.slice(), sc0 = sc.slice(), ss0 = ss.slice();
  let last = -1;
  const lights: LightData[] = [];
  const lp: number[] = [];
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.4;
    lights.push({ color: k & 1 ? [1, 0.88, 0.75] : [0.85, 0.9, 1], intensity: 12000, range: 400 });
    lp.push(Math.cos(a) * 80, 40, Math.sin(a) * 80);
  }
  return {
    name: 'instances100k', meshes, textures, materials, statics, lights, lightPositions: fixedLights(lights, lp), lightsMove: false,
    instances: { count: N, mesh, materialOfMesh, tint, paletteIndex, palette },
    skinned: null, fovY: FOV, near: 0.1, far: 1500, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      // Low over the disc looking across it: near shapes are readable, far ones fill the view, many are off screen.
      const a = 0.3 + frame * 0.002;
      setPose(out, Math.sin(a) * 70, 16, Math.cos(a) * 70, Math.sin(a) * 10, 2, Math.cos(a) * 10);
    },
    update(frame: number, arrays: FrameArrays) {
      // One fixed step per frame (the first call writes the initial state). An earlier frame
      // replays the recurrences from frame 0: the same operations, so the same state.
      if (last >= 0 && frame < last) { oc.set(oc0); os.set(os0); sc.set(sc0); ss.set(ss0); last = 0; }
      const steps = last < 0 ? 0 : frame - last;
      last = frame;
      const tr = arrays.instanceTrs;
      for (let i = 0; i < N; i++) {
        let c0 = oc[i], s0 = os[i], c1 = sc[i], s1 = ss[i];
        for (let k = 0; k < steps; k++) {
          const nc = c0 * ostepC[i] - s0 * ostepS[i]; s0 = s0 * ostepC[i] + c0 * ostepS[i]; c0 = nc;
          const mc = c1 * sstepC[i] - s1 * sstepS[i]; s1 = s1 * sstepC[i] + c1 * sstepS[i]; c1 = mc;
        }
        oc[i] = c0; os[i] = s0; sc[i] = c1; ss[i] = s1;
        const o = i * 8;
        tr[o] = c0 * radius[i]; tr[o + 1] = height[i]; tr[o + 2] = s0 * radius[i]; tr[o + 3] = 1;
        tr[o + 4] = axis[i * 3] * s1; tr[o + 5] = axis[i * 3 + 1] * s1; tr[o + 6] = axis[i * 3 + 2] * s1; tr[o + 7] = c1;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// skinned200: 200 characters, one capsule-like mesh (~5k triangles, 40-joint
// spine chain, 4 weights per vertex), every joint animated every frame.

export const SKINNED_COUNT = 200;
export const JOINTS = 40;
const BODY_HEIGHT = 1.8;

export function buildSkinned200(): Scene {
  return buildSpineScene('skinned200', SKINNED_COUNT, JOINTS);
}

function buildSpineScene(name: string, C: number, jointCount: number): Scene & { skinned: SkinnedSet } {
  const textures: TextureData[] = [checker('checker', 256, 8, [170, 168, 160], [95, 92, 88]), uvGrid('uvgrid', 256)];
  const materials: MaterialData[] = [
    { name: 'ground', color: [1, 1, 1], roughness: 0.9, metallic: 0, map: 0 },
    { name: 'skin', color: [1, 1, 1], roughness: 0.5, metallic: 0, map: 1 },
  ];
  const meshes: MeshData[] = [];
  let b = builder(); plane(b, 80, 60, 4, 4, 20); meshes.push(finish(b, 'ground'));
  const seg = BODY_HEIGHT / (jointCount - 1);
  // Uniform cubic B-spline weights over the four joints around the vertex height: smooth, sum 1.
  const skin = (p: [number, number, number]): { j: number[]; w: number[] } => {
    const t = Math.min(jointCount - 1 - 1e-6, Math.max(0, p[1] / seg));
    const j0 = Math.floor(t), f = t - j0;
    const w = [(1 - f) ** 3 / 6, (3 * f ** 3 - 6 * f ** 2 + 4) / 6, (-3 * f ** 3 + 3 * f ** 2 + 3 * f + 1) / 6, f ** 3 / 6];
    const acc = new Map<number, number>();
    for (let k = 0; k < 4; k++) { const j = Math.min(jointCount - 1, Math.max(0, j0 - 1 + k)); acc.set(j, (acc.get(j) ?? 0) + w[k]); }
    const js = [...acc.keys()], ws = [...acc.values()];
    while (js.length < 4) { js.push(0); ws.push(0); }
    return { j: js, w: ws };
  };
  b = builder();
  // 32 × 80 grid ≈ 5,056 triangles; a slight waist so the bends read.
  capsule(b, 0.26, BODY_HEIGHT, 32, 80, skin, y => 0.8 + 0.25 * Math.cos((y / BODY_HEIGHT) * Math.PI * 2.2));
  const body = finish(b, 'body');
  meshes.push(body);
  const st = new StaticList();
  st.add(0, 0, 0, 0, 0);
  const statics = st.done();

  const parents = new Int16Array(jointCount), rest = new Float32Array(jointCount * 3), invBind = new Float32Array(jointCount * 16);
  for (let j = 0; j < jointCount; j++) {
    parents[j] = j - 1;
    rest[j * 3 + 1] = j === 0 ? 0 : seg;
    const o = j * 16;
    invBind[o] = invBind[o + 5] = invBind[o + 10] = invBind[o + 15] = 1;
    invBind[o + 13] = -j * seg;
  }
  const COLS = 20;
  const centerRow = (Math.ceil(C / COLS) - 1) / 2;
  const cameraZ = C === SKINNED_COUNT ? 24 : 30;
  const placement = new Float32Array(C * 4);
  const phase = new Float32Array(C);
  const rng = createRng(11);
  for (let c = 0; c < C; c++) {
    const gx = c % COLS, gz = Math.floor(c / COLS);
    placement[c * 4] = (gx - (COLS - 1) / 2) * 2.0 + (rng() - 0.5) * 0.6;
    placement[c * 4 + 1] = 0;
    placement[c * 4 + 2] = (gz - centerRow) * 2.2 + (rng() - 0.5) * 0.6;
    placement[c * 4 + 3] = rng() * Math.PI * 2;
    phase[c] = rng() * Math.PI * 2;
  }
  const skinned: SkinnedSet = { mesh: 1, material: 1, count: C, jointCount, parents, restTranslation: rest, inverseBind: invBind, placement };
  const lights: LightData[] = [];
  const lp: number[] = [];
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.6;
    lights.push({ color: k & 1 ? [1, 0.85, 0.7] : [0.8, 0.88, 1], intensity: 900, range: 120 });
    lp.push(Math.cos(a) * 18, 14, Math.sin(a) * 14);
  }
  return {
    name, meshes, textures, materials, statics, lights, lightPositions: fixedLights(lights, lp), lightsMove: false,
    instances: null, skinned, fovY: FOV, near: 0.1, far: 1500, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics) + C * triangleCount(body),
    camera(frame, out) {
      const t = frame / 60;
      setPose(out, 7 * Math.sin(0.1 * t), 7, cameraZ, 0, 1.2, 0);
    },
    update(frame: number, arrays: FrameArrays) {
      const t = frame * STEP;
      const q = arrays.jointRotations;
      for (let c = 0; c < C; c++) {
        const ph = phase[c];
        for (let j = 0; j < jointCount; j++) {
          // Swaying spine: a rotation about Z then X per joint, travelling waves along the chain.
          const az = 0.5 * (0.07 * Math.sin(2.1 * t + 0.35 * j + ph));
          const ax = 0.5 * (0.05 * Math.sin(1.7 * t + 0.28 * j + 1.3 * ph));
          const cz = Math.cos(az), sz = Math.sin(az), cx = Math.cos(ax), sx = Math.sin(ax);
          // qz(az) · qx(ax)
          const o = (c * jointCount + j) * 4;
          q[o] = cz * sx; q[o + 1] = sz * sx; q[o + 2] = sz * cx; q[o + 3] = cz * cx;
        }
      }
    },
  };
}

function buildAnimBlend(): Scene {
  const scene = buildSpineScene('animblend', 300, 60);
  return { ...scene, update: createAnimBlendUpdate(scene.skinned) };
}

// ---------------------------------------------------------------------------
// lights500: a modest static scene lit only by 500 moving point lights of limited range.

export const LIGHT_COUNT = 500;

export function buildLights500(): Scene {
  const textures: TextureData[] = [checker('checker', 256, 8, [200, 196, 190], [120, 116, 110])];
  const materials: MaterialData[] = [
    { name: 'ground', color: [1, 1, 1], roughness: 0.8, metallic: 0, map: 0 },
    { name: 'plaster', color: srgb(220, 214, 204), roughness: 0.6, metallic: 0 },
    { name: 'glaze', color: srgb(200, 205, 215), roughness: 0.25, metallic: 0 },
  ];
  const meshes: MeshData[] = [];
  const st = new StaticList();
  let b = builder(); plane(b, 100, 100, 10, 10, 25); meshes.push(finish(b, 'ground'));
  st.add(0, 0, 0, 0, 0);
  const rng = createRng(500);
  const G = 20, S = 4.5;
  for (let i = 0; i < G * G; i++) {
    b = builder();
    const gx = i % G, gz = Math.floor(i / G);
    const x = (gx - (G - 1) / 2) * S, z = (gz - (G - 1) / 2) * S;
    if ((gx + gz) & 1) { box(b, 1, 2.5, 1, 1); meshes.push(finish(b, `pillar${i}`)); st.add(meshes.length - 1, 1, x, 1.25, z, rng() * Math.PI); }
    else { sphere(b, 0.7, 16, 10); meshes.push(finish(b, `ball${i}`)); st.add(meshes.length - 1, 2, x, 0.7, z); }
  }
  const statics = st.done();
  const L = LIGHT_COUNT;
  const lights: LightData[] = [];
  const cx = new Float32Array(L), cz = new Float32Array(L), cy = new Float32Array(L), orbit = new Float32Array(L), speed = new Float32Array(L), ph = new Float32Array(L);
  const lp = new Float32Array(L * 3);
  for (let i = 0; i < L; i++) {
    cx[i] = (rng() - 0.5) * 92; cz[i] = (rng() - 0.5) * 92; cy[i] = 0.5 + rng() * 1.5;
    orbit[i] = 1 + rng() * 3; speed[i] = (0.3 + rng() * 0.8) * (rng() < 0.5 ? -1 : 1); ph[i] = rng() * Math.PI * 2;
    // Saturated hue, unit-ish luminance.
    const h = rng() * 6, k = h - Math.floor(h), sector = Math.floor(h) % 6;
    const rgb: [number, number, number] = [[1, k, 0], [1 - k, 1, 0], [0, 1, k], [0, 1 - k, 1], [k, 0, 1], [1, 0, 1 - k]][sector] as [number, number, number];
    lights.push({ color: [0.15 + 0.85 * rgb[0], 0.15 + 0.85 * rgb[1], 0.15 + 0.85 * rgb[2]], intensity: 6, range: 5 + rng() * 3 });
    lp[i * 3] = cx[i] + orbit[i] * Math.cos(ph[i]); lp[i * 3 + 1] = cy[i]; lp[i * 3 + 2] = cz[i] + orbit[i] * Math.sin(ph[i]);
  }
  return {
    name: 'lights500', meshes, textures, materials, statics, lights, lightPositions: lp, lightsMove: true,
    instances: null, skinned: null, fovY: FOV, near: 0.1, far: 1500, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      const a = 0.2 + frame * 0.001;
      setPose(out, Math.sin(a) * 55, 38, Math.cos(a) * 55, 0, 0, 0);
    },
    update(frame: number, arrays: FrameArrays) {
      const t = frame * STEP;
      const p = arrays.lightPositions;
      for (let i = 0; i < L; i++) {
        const a = ph[i] + speed[i] * t;
        p[i * 3] = cx[i] + orbit[i] * Math.cos(a);
        p[i * 3 + 1] = cy[i] + 0.3 * Math.sin(2 * a);
        p[i * 3 + 2] = cz[i] + orbit[i] * Math.sin(a);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// particles100k: four fountains of 25,000 live particles each over a lit ground, under a slowly turning camera.

export function buildParticles100k(): Scene {
  const textures: TextureData[] = [checker('checker', 256, 8, [150, 146, 140], [90, 86, 80])];
  const materials: MaterialData[] = [{ name: 'ground', color: [1, 1, 1], roughness: 0.8, metallic: 0, map: 0 }];
  const meshes: MeshData[] = [];
  const st = new StaticList();
  const b = builder(); plane(b, 60, 60, 4, 4, 10); meshes.push(finish(b, 'ground'));
  st.add(0, 0, 0, 0, 0);
  const statics = st.done();
  const lights: LightData[] = [{ color: [1, 0.95, 0.9], intensity: 400, range: 60 }];
  // 12,500 a second living 1.6–2.4 s (2 s on average): 25,000 alive per fountain, 100,000 in all.
  const particles: ParticleSet = {
    count: 4, positions: Float32Array.from([-7, 0.2, -4, 7, 0.2, -4, -7, 0.2, 6, 7, 0.2, 6]),
    rate: 12500, capacity: 31000, life: [1.6, 2.4], speed: [6, 9], spread: 0.35, gravity: [0, -9.81, 0],
    size: [0.14, 0.05], colorStart: [1, 0.55, 0.15, 1], colorEnd: [0.25, 0.08, 0.9, 0],
    sprite: softDot('dot', 64),
  };
  return {
    name: 'particles100k', meshes, textures, materials, statics, lights, lightPositions: Float32Array.from([0, 12, 0]), lightsMove: false,
    instances: null, skinned: null, particles, fovY: FOV, near: 0.1, far: 500, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      const a = 0.25 * Math.sin(frame / 600);
      setPose(out, 30 * Math.sin(a), 11, 30 * Math.cos(a), 0, 3.5, 1);
    },
    update() {
      // The particles move inside each engine: their simulation is engine work.
    },
  };
}

function buildMaterials(): Scene {
  const count = 256, size = 1024, stride = 17;
  // Offset views give each upload a distinct 1024² pattern. Sharing source storage keeps the
  // fixture's JS backing buffer at 4 MiB while every adapter creates all 256 GPU textures.
  const backing = new Uint8Array((size * size + (count - 1) * stride) * 4);
  for (let p = 0; p < backing.length / 4; p++) {
    const x = p % size, y = Math.floor(p / size) % size;
    const stripe = ((x >>> 5) ^ (y >>> 5)) & 1;
    backing[p * 4] = 60 + (x * 3 + y) % 120 + 60 * stripe;
    backing[p * 4 + 1] = 70 + (x + y * 2) % 132;
    backing[p * 4 + 2] = 75 + (x + y) % 108 + 48 * (1 - stripe);
    backing[p * 4 + 3] = 255;
  }
  const textures: TextureData[] = [], materials: MaterialData[] = [];
  for (let i = 0; i < count; i++) {
    const pixels = backing.subarray(i * stride * 4, (i * stride + size * size) * 4);
    textures.push({ name: `map-${i}`, width: size, height: size, pixels, srgb: true });
    materials.push({ name: `material-${i}`, color: [0.35 + (i % 5) * 0.15, 0.4 + (i % 7) * 0.1, 0.3 + (i % 3) * 0.25],
      roughness: 0.35 + (i % 8) * 0.08, metallic: (i % 4) * 0.15, map: i });
  }
  const b = builder(); box(b, 0.7, 0.7, 0.7);
  const tile = finish(b, 'tile');
  const meshes = [tile, { ...tile, name: 'swatch' }];
  const list = new StaticList();
  for (let i = 0; i < 4000; i++) list.add(0, i % count, (i % 80 - 39.5) * 1.1, 0, (Math.floor(i / 80) - 24.5) * 1.1);
  const statics = list.done();
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) positions.set([(i % 16 - 7.5) * 1.55, 1.5, (Math.floor(i / 16) - 7.5) * 1.55], i * 3);
  return {
    name: 'materials', meshes, materials, textures, statics, materialSwaps: { mesh: 1, positions },
    lights: [{ color: [1, 1, 1], intensity: 6200, range: 160 }], lightPositions: new Float32Array([-8, 39, 12]), lightsMove: false,
    instances: null, skinned: null, fovY: FOV, near: 0.1, far: 180, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) { const a = frame * 0.0015; setPose(out, 41 * Math.sin(a), 29, 41 * Math.cos(a), 0, 0, 0); },
    update() {},
  };
}

function buildBlend(): Scene {
  const b = builder();
  grid(b, 1, 1, (u, v, out) => { out.p = [u - 0.5, 0.5 - v, 0]; out.n = [0, 0, 1]; });
  const meshes = [finish(b, 'card')];
  const size = 64, pixels = new Uint8Array(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const distance = Math.abs(u - 0.5);
    const leaf = distance < Math.sin(Math.PI * v) * (0.25 + 0.08 * Math.cos(v * 24)) || distance < 0.026;
    pixels[(y * size + x) * 4 + 3] = leaf ? 255 : 0;
  }
  const list = new StaticList();
  for (let row = 0; row < 25; row++) for (let column = 0; column < 40; column++) {
    const x = (column - 19.5) * 1.15, y = (row - 12) * 1.15;
    for (let layer = 0; layer < 5; layer++) {
      list.add(0, layer % 2, x + 0.06 * layer, y + 0.03 * layer, -1.6 + layer * 0.55, 0, 0.8);
    }
    list.add(0, 2, x - 0.35, y, -0.75, 0, 0.9);
    list.add(0, 2, x + 0.34, y + 0.14, 0.3, 0, 0.75);
  }
  const statics = list.done();
  return {
    name: 'blend', meshes, statics, textures: [{ name: 'leaf', width: size, height: size, pixels, srgb: true }],
    materials: [
      { name: 'amber', color: [0.85, 0.44, 0.17], metallic: 0, roughness: 0.55, alpha: { mode: 'blend', opacity: 0.36 } },
      { name: 'blue', color: [0.17, 0.44, 0.85], metallic: 0, roughness: 0.55, alpha: { mode: 'blend', opacity: 0.46 } },
      { name: 'foliage', color: [0.24, 0.54, 0.13], metallic: 0, roughness: 0.9, map: 0, alpha: { mode: 'mask', cutoff: 0.5 } },
    ],
    lights: [{ color: [1, 1, 1], intensity: 2700, range: 120 }], lightPositions: new Float32Array([-8, 8, 28]), lightsMove: false,
    instances: null, skinned: null, fovY: FOV, near: 0.1, far: 140, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) { setPose(out, 10 * Math.sin(frame / 180), 3 * Math.cos(frame / 240), 30, 0, 0, 0); },
    update() {},
  };
}

function buildAnchors(): Scene {
  const b = builder();
  box(b, 0.7, 0.7, 0.7);
  const meshes = [finish(b, 'marker')];
  const list = new StaticList();
  const anchors = new Float32Array(500 * 3);
  for (let i = 0; i < 500; i++) {
    const x = (i % 25 - 12) * 2, z = (Math.floor(i / 25) - 9.5) * 2;
    list.add(0, 0, x, 0, z);
    anchors.set([x, 0.55, z], i * 3);
  }
  const statics = list.done();
  return {
    name: 'anchors', anchors, meshes, statics, textures: [],
    materials: [{ name: 'marker', color: [0.4, 0.5, 0.6], roughness: 0.8, metallic: 0 }],
    lights: [{ color: [1, 1, 1], intensity: 4000, range: 120 }],
    lightPositions: new Float32Array([0, 28, 12]), lightsMove: false,
    instances: null, skinned: null, fovY: FOV, near: 0.1, far: 150, clear: CLEAR, chunkSize: 16,
    triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      const angle = frame * 0.003;
      setPose(out, 27 * Math.sin(angle), 19, 27 * Math.cos(angle), 0, 0, 0);
    },
    update() {},
  };
}

function buildShadows(): Scene {
  const floor = builder(), boxProp = builder(), pillar = builder();
  plane(floor, 220, 220, 8, 8, 1);
  box(boxProp, 1.65, 1.1, 1.25);
  box(pillar, 0.9, 2.8, 0.85);
  const meshes = [finish(floor, 'ground'), finish(boxProp, 'block'), finish(pillar, 'pillar')];
  const materials: MaterialData[] = [
    { name: 'ground', color: [0.48, 0.46, 0.42], roughness: 0.95, metallic: 0 },
    { name: 'stone', color: [0.54, 0.57, 0.58], roughness: 0.85, metallic: 0 },
    { name: 'terracotta', color: [0.52, 0.25, 0.14], roughness: 0.87, metallic: 0 },
  ];
  const placement = new StaticList();
  placement.add(0, SHADOW_LIGHTING.groundMaterial, 0, 0, 0);
  const rng = createRng(31);
  for (let z = 0; z < 40; z++) for (let x = 0; x < 50; x++) {
    const mesh = rng() < 0.65 ? 1 : 2;
    const scale = 0.8 + rng() * 0.5;
    placement.add(mesh, mesh, (x - 24.5) * 2.8 + rng() - 0.5, -meshes[mesh].min[1] * scale,
      (z - 19.5) * 2.8 + rng() - 0.5, rng() * 2 * Math.PI, scale);
  }
  const statics = placement.done();
  return {
    name: 'shadows', meshes, materials, statics, textures: [], instances: null, skinned: null,
    lights: [], lightPositions: new Float32Array(0), lightsMove: false, shadowLighting: SHADOW_LIGHTING,
    // The full receiving floor fits inside the finite far plane used by the reference cameras.
    fovY: FOV, near: 0.3, far: 260, clear: CLEAR, chunkSize: 16, triangles: staticTriangles(meshes, statics),
    camera(frame, out) {
      const angle = frame * 0.0035;
      setPose(out, 56 * Math.sin(angle), 15 + 3 * Math.cos(2 * angle), 56 * Math.cos(angle), 0, 1.3, 0);
    },
    update() {},
  };
}

export async function buildScene(name: string, params = new URLSearchParams()): Promise<Scene> {
  switch (name) {
    case 'particles100k': return buildParticles100k();
    case 'particles': return buildClosedFormParticles(params.get('soft') !== '0', params.get('wall') === 'shifted');
    case 'static10k': return buildStatic10k();
    case 'post': return buildPostScene(buildStatic10k(), postEffects(params));
    case 'ambient': return {
      ...buildStatic10k(), name: 'ambient', ambient: BENCH_HEMISPHERE,
      lights: [], lightPositions: new Float32Array(0),
    };
    case 'instances100k': return buildInstances100k();
    case 'churn': return buildChurn();
    case 'skinned200': return buildSkinned200();
    case 'animblend': return buildAnimBlend();
    case 'lights500': return buildLights500();
    case 'anchors': return buildAnchors();
    case 'blend': return buildBlend();
    case 'materials': return buildMaterials();
    case 'physics-render': return (await import('./physics-render.ts')).buildPhysicsRender();
    case 'shadows': return buildShadows();
    case 'sway': return (await import('./sway-scene.ts')).buildSway(params);
    case 'viewer-materials': return viewerScene('materials');
    default: throw new Error(`unknown scene ${name} (have ${SCENES.join(', ')})`);
  }
}

/**
 * A viewer demo scene (examples/shared): Zorza's adapter builds it and flies its own deterministic camera
 * (DemoScene.shotCamera), so this record carries nothing but the marker; the harness's pose is unused.
 */
function viewerScene(viewer: 'materials'): Scene {
  return {
    name: `viewer-${viewer}`, viewer, meshes: [], textures: [], materials: [],
    statics: { count: 0, mesh: new Int32Array(0), material: new Int32Array(0), trs: new Float32Array(0) },
    lights: [], lightPositions: new Float32Array(0), lightsMove: false, instances: null, skinned: null,
    fovY: FOV, near: 0.1, far: 1500, clear: CLEAR, chunkSize: 16, triangles: 0,
    camera(_frame, out) { out.eye[0] = 0; out.eye[1] = 2; out.eye[2] = 6; out.target[0] = 0; out.target[1] = 0.5; out.target[2] = 0; },
    update() {},
  };
}

/** Neutral per-frame arrays sized for a scene. */
export function frameArrays(scene?: Scene): FrameArrays {
  return {
    instanceTrs: new Float32Array((scene?.instances?.count ?? 0) * 8),
    jointRotations: new Float32Array((scene?.skinned ? scene.skinned.count * scene.skinned.jointCount : 0) * 4),
    lightPositions: scene ? Float32Array.from(scene.lightPositions) : new Float32Array(0),
  };
}
