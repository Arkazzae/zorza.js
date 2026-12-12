// GPU check of baked impostors drawn in a scene (MaterialDesc.impostor; shaders/impostor-draw.wgsl.ts): each case
// draws a scene with impostors and the scene that should look the same without them, from fresh engines. The atlases
// are made here, from the same grid math the bake uses (src/core/math/impostor-grid.ts), so each oracle is exact:
//   tile view    an unlit impostor seen orthographically from exactly a tile's direction (weight 1 on that tile), against
//                an unlit textured quad showing that tile's atlas cell; tiles of distinct colours, so a wrong tile fails;
//   between      seen from between tiles: the centre pixel against a quad of the three tiles' colours blended by the
//                CPU twin's weights (selectImpostorTiles);
//   lit sphere   a lit sphere's impostor (analytic atlas: colour from the model-frame normal, the normal, the depth) on a
//                rotated instance under perspective, against the sphere mesh with the same colours as vertex colours:
//                silhouette and shading within the stated tolerance (SPHERE_TOLERANCE), near and at the LOD switch;
//   lod switch   lod.ts selectLevel on the projected height decides the level; just inside and just outside switchDown
//                the mesh and the impostor are the ones drawn;
//   batch        64 impostor instances of one material are one draw;
//   statics      impostor statics with mergeStatics on draw as the same instances spawned (never merged);
//   no cast      an impostor casts no shadow: the ground behind it matches the ground without it.
// Every frame also checks that nothing compiled late; ?keep=1 shows every frame read back and logs the checks instead
// of failing; ?backend=webgl2 draws every case on WebGL 2 (shaders/gl/impostor-draw.glsl.ts). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/impostor-draw-check/index.html --frames 3

import { impostorQuad } from '../../src/asset/impostor-mesh.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere } from '../../src/asset/primitives.ts';
import { impostorTileBasis, impostorTileDirection, selectImpostorTiles } from '../../src/core/math/impostor-grid.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createLodPolicy, projectedHeight, selectLevel, LOD_UNSET } from '../../src/scene/lod.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';
import { check as harnessCheck, finishChecks, readCanvas } from '../lifecycle/harness.ts';

/** Every check's measurements also go to __zorza.stats.measured, passing or not (the tolerances are stated from them). */
function check(name: string, pass: boolean, measured: Record<string, string | number | boolean>): void {
  const h = (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza;
  ((h.stats.measured ??= {}) as Record<string, unknown>)[name] = measured;
  harnessCheck(name, pass, measured);
}

const W = 256, H = 256;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const NEAREST = { magFilter: 'nearest', minFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' } as const;
const LINEAR = { magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' } as const;

const srgbByte = (v: number): number => {
  const c = Math.min(Math.max(v, 0), 1);
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
};
const linearOf = (b: number): number => { const c = b / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };

/** Octahedral 0…1 of a unit vector (the bake's encodeOctahedral). */
function oct(x: number, y: number, z: number): [number, number] {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let u = x / s, v = y / s;
  if (z < 0) { const ou = u, ov = v; u = (1 - Math.abs(ov)) * (ou >= 0 ? 1 : -1); v = (1 - Math.abs(ou)) * (ov >= 0 ? 1 : -1); }
  return [u * 0.5 + 0.5, v * 0.5 + 0.5];
}

interface Atlas { color: { width: number; height: number; data: Uint8Array }; normal: { width: number; height: number; data: Uint8Array } }

/** grid × grid tiles of `tile` texels; `texel(i, j, px, py, out)` writes linear rgb, coverage, model normal xyz and depth01. */
function makeAtlas(grid: number, tile: number, texel: (i: number, j: number, x: number, y: number, out: Float64Array) => void): Atlas {
  const size = grid * tile, color = new Uint8Array(size * size * 4), normal = new Uint8Array(size * size * 4), t = new Float64Array(8);
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) for (let ty = 0; ty < tile; ty++) for (let tx = 0; tx < tile; tx++) {
    t.fill(0);
    // Tile-local coordinates in [−1, 1]: x right, y up (the tile camera's right and up).
    texel(i, j, ((tx + 0.5) / tile) * 2 - 1, 1 - ((ty + 0.5) / tile) * 2, t);
    const a = ((j * tile + ty) * size + i * tile + tx) * 4;
    color[a] = srgbByte(t[0]); color[a + 1] = srgbByte(t[1]); color[a + 2] = srgbByte(t[2]); color[a + 3] = Math.round(t[3] * 255);
    const [ex, ey] = oct(t[4], t[5], t[6]);
    normal[a] = Math.round(ex * 255); normal[a + 1] = Math.round(ey * 255); normal[a + 2] = Math.round(t[7] * 255); normal[a + 3] = color[a + 3];
  }
  return { color: { width: size, height: size, data: color }, normal: { width: size, height: size, data: normal } };
}

/** Tile (i, j)'s flat colour: distinct per tile. */
const tileColor = (i: number, j: number, grid: number): [number, number, number] => [(i + 0.5) / grid, (j + 0.5) / grid, ((i * 3 + j * 5) % grid + 0.5) / grid * 0.8 + 0.1];

let late = 0, draws = 0;

interface Shot {
  readonly content: SceneContent;
  readonly camera: { position: [number, number, number]; target: [number, number, number]; ortho?: number; fovY?: number };
  readonly tier?: 'low' | 'medium';
  readonly spawns?: readonly { mesh: number; position: [number, number, number]; rotation?: [number, number, number, number]; scale?: number; visible?: boolean; cast?: boolean }[];
  readonly light?: boolean;
  /** mergeStatics (default false). */
  readonly merge?: boolean;
}

async function shot(s: Shot): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { backend: BACKEND, tier: s.tier ?? 'low', fixedDt: 1 / 60, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  try {
    Object.assign(engine.post, { dither: 0, grain: 0 });
    const scene = await engine.createScene(s.content, { mergeStatics: s.merge === true });
    scene.clearColor.fill(0);
    for (const p of s.spawns ?? []) {
      const h = scene.spawn(p.mesh, { position: p.position, ...(p.rotation ? { quaternion: p.rotation } : {}), ...(p.scale ? { scale: p.scale } : {}), ...(p.cast === false ? { castShadows: false } : {}) });
      if (p.visible === false) scene.setVisible(h, false);
    }
    const c = s.camera;
    const camera = engine.createCamera(c.ortho !== undefined ? { projection: 'orthographic', height: c.ortho, near: 0.1, far: 100 } : { fovY: c.fovY ?? (40 * Math.PI) / 180, near: 0.1 });
    lookAt(camera, ...c.position, ...c.target);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < 3; f++) {
      engine.frame(scene, camera, f * 16);
      if (f === 2) pixels = readCanvas(canvas);
    }
    if (KEEP) {
      const c2 = document.createElement('canvas');
      c2.width = W; c2.height = H;
      c2.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels!), W, H), 0, 0);
      const fig = document.createElement('figure');
      fig.style.cssText = 'display:inline-block;margin:2px;color:#fff;font:12px sans-serif';
      const img = document.createElement('img');
      img.src = c2.toDataURL();
      const cap = document.createElement('figcaption');
      cap.textContent = `${shots++}: ${s.spawns?.map((p) => `m${p.mesh}${p.visible === false ? 'h' : ''}`).join(',') ?? ''} ${s.content.meshes.map((m) => m.name).join('/')}`;
      fig.append(img, cap);
      document.body.append(fig);
    }
    late = engine.stats.lateCompiles;
    draws = engine.stats.drawCalls;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

const KEEP = new URLSearchParams(location.search).has('keep');
let shots = 0;

const px = (a: Uint8ClampedArray, x: number, y: number): number[] => { const i = (y * W + x) * 4; return [a[i], a[i + 1], a[i + 2]]; };

/** Pixels differing by more than `tol` in any channel, and the largest difference. */
function diff(a: Uint8ClampedArray, b: Uint8ClampedArray, tol = 0): { pixels: number; max: number } {
  let pixels = 0, max = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > max) max = d;
    if (d > tol) pixels++;
  }
  return { pixels, max };
}

const BG = [0, 0, 0];
/** Pixels that are not the clear colour. */
function covered(a: Uint8ClampedArray): Uint8Array {
  const m = new Uint8Array(W * H);
  for (let k = 0; k < W * H; k++) m[k] = Math.max(Math.abs(a[k * 4] - BG[0]), Math.abs(a[k * 4 + 1] - BG[1]), Math.abs(a[k * 4 + 2] - BG[2])) > 2 ? 1 : 0;
  return m;
}

// ---- tile view and between: flat tiles

const GRID = 4, TILE = 32, DISC = 0.8;
/**
 * Flat tiles: tile (i, j) its own colour over a disc. `marked`: darker below the tile's middle and a notch cut from its
 * top left, so a tile read mirrored in u or v draws otherwise (the tile view); else uniform (the blend).
 */
function flatAtlasOf(marked: boolean): Atlas {
  return makeAtlas(GRID, TILE, (i, j, x, y, out) => {
    const d = new Float64Array(3);
    impostorTileDirection(d, i, j, GRID, 'sphere');
    const shade = marked && y < 0 ? 0.6 : 1;
    const [r, g, b] = tileColor(i, j, GRID).map((c) => c * shade);
    const inside = x * x + y * y <= DISC * DISC && !(marked && x < -0.3 && y > 0.3) ? 1 : 0;
    out.set([r, g, b, inside, d[0], d[1], d[2], 0.5]);
  });
}
const markedAtlas = flatAtlasOf(true), uniformAtlas = flatAtlasOf(false);

function flatContent(extra: SceneContent['meshes'] = [], extraMaterials: SceneContent['materials'] = [], atlas = markedAtlas): SceneContent {
  return {
    textures: [
      { name: 'color', usage: 'baseColor', image: atlas.color, mipmaps: false },
      { name: 'normal', usage: 'orm', image: atlas.normal, mipmaps: false },
    ],
    meshes: [impostorQuad('imp', [0, 0, 0], 1, 0), ...extra],
    materials: [
      { name: 'imp', unlit: true, alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0, ormTexture: 1, sampler: NEAREST, impostor: { grid: GRID } },
      ...extraMaterials,
    ],
    statics: [], lights: [],
  } as unknown as SceneContent;
}

/** A quad facing direction d (its right and up the tile camera's), radius 1, showing atlas cell (i, j). */
function cellQuad(i: number, j: number, d: Float64Array, material: number): ReturnType<typeof buildMesh> {
  const right = new Float64Array(3), up = new Float64Array(3);
  impostorTileBasis(right, up, d[0], d[1], d[2]);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  return buildMesh({
    name: 'cell', material,
    positions: corners.flatMap(([x, y]) => [0, 1, 2].map((k) => right[k] * x + up[k] * y)),
    normals: corners.flatMap(() => [d[0], d[1], d[2]]),
    uvs: corners.flatMap(([x, y]) => [(i + (x * 0.5 + 0.5)) / GRID, (j + (0.5 - y * 0.5)) / GRID]),
    indices: [0, 1, 2, 0, 2, 3],
  });
}

async function tileView(tier: 'low' | 'medium'): Promise<void> {
  const i = 1, j = 2, d = new Float64Array(3);
  impostorTileDirection(d, i, j, GRID, 'sphere');
  const camera = { position: [d[0] * 5, d[1] * 5, d[2] * 5] as [number, number, number], target: [0, 0, 0] as [number, number, number], ortho: 2.5 };
  const hooked = await shot({ tier, content: flatContent(), camera, spawns: [{ mesh: 0, position: [0, 0, 0] }] });
  const lateImp = late;
  const plain = await shot({
    tier, camera,
    content: flatContent([cellQuad(i, j, d, 1)], [{ name: 'cell', unlit: true, alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0, sampler: NEAREST, doubleSided: true }]),
    spawns: [{ mesh: 1, position: [0, 0, 0] }],
  });
  const dd = diff(hooked, plain);
  const inside = covered(plain).reduce((n, v) => n + v, 0);
  // Nearest sampling at the disc's rim can take the texel on the other side for a uv an ulp apart: allow 1% of it.
  check(`tile view ${tier}`, dd.pixels <= inside * 0.01 + 4 && inside > 2000 && lateImp === 0, { ...dd, inside, late: lateImp });
}

async function between(): Promise<void> {
  // A direction between tiles: the CPU twin's three tiles and weights.
  const v = [0.3, 0.5, 0.81], l = Math.hypot(v[0], v[1], v[2]), d = v.map((x) => x / l);
  const tiles = new Int32Array(6), w = new Float64Array(3);
  selectImpostorTiles(tiles, w, d[0], d[1], d[2], GRID, 'sphere');
  const blend = [0, 1, 2].map((k) => [0, 1, 2].reduce((sum, s) => sum + w[s] * linearOf(srgbByte(tileColor(tiles[s * 2], tiles[s * 2 + 1], GRID)[k])), 0));
  const camera = { position: [d[0] * 5, d[1] * 5, d[2] * 5] as [number, number, number], target: [0, 0, 0] as [number, number, number], ortho: 2.5 };
  const hooked = await shot({ content: flatContent([], [], uniformAtlas), camera, spawns: [{ mesh: 0, position: [0, 0, 0] }] });
  const lateImp = late;
  const dv = Float64Array.from(d);
  const plain = await shot({
    camera,
    content: { ...flatContent([cellQuad(0, 0, dv, 1)], [{ name: 'flat', unlit: true, baseColorFactor: [...blend, 1], doubleSided: true }]) } as SceneContent,
    spawns: [{ mesh: 1, position: [0, 0, 0] }],
  });
  let worst = 0;
  for (let y = H / 2 - 4; y < H / 2 + 4; y++) for (let x = W / 2 - 4; x < W / 2 + 4; x++) {
    const a = px(hooked, x, y), b = px(plain, x, y);
    worst = Math.max(worst, ...a.map((c, k) => Math.abs(c - b[k])));
  }
  check('between tiles', worst <= 1 && lateImp === 0, { worst, weights: Array.from(w).map((x) => x.toFixed(3)).join(' '), tiles: Array.from(tiles).join(' '), got: px(hooked, W / 2, H / 2).join(' '), want: px(plain, W / 2, H / 2).join(' '), late: lateImp });
}

// ---- lit sphere: analytic atlas against the mesh

const SG = 8, ST = 64;
const sphereColor = (nx: number, ny: number, nz: number): [number, number, number] => [0.25 + 0.6 * (nx * 0.5 + 0.5), 0.2 + 0.6 * (ny * 0.5 + 0.5), 0.25 + 0.6 * (nz * 0.5 + 0.5)];
const sphereAtlas = makeAtlas(SG, ST, (i, j, x, y, out) => {
  const d = new Float64Array(3), right = new Float64Array(3), up = new Float64Array(3);
  impostorTileDirection(d, i, j, SG, 'sphere');
  impostorTileBasis(right, up, d[0], d[1], d[2]);
  const r2 = x * x + y * y;
  // Outside the disc: the rim's normal and colour (as the bake dilates), coverage 0.
  const k = r2 > 1 ? 1 / Math.sqrt(r2) : 1, xs = x * k, ys = y * k, z = Math.sqrt(Math.max(0, 1 - xs * xs - ys * ys));
  const n = [0, 1, 2].map((c) => right[c] * xs + up[c] * ys + d[c] * z);
  out.set([...sphereColor(n[0], n[1], n[2]), r2 <= 1 ? 1 : 0, n[0], n[1], n[2], z * 0.5 + 0.5]);
});
const ball = sphere(1, 64, 48);
const sphereMesh = buildMesh({
  name: 'ball', positions: ball.positions, normals: ball.normals, uvs: ball.uvs, indices: ball.indices, material: 1,
  colors: Array.from({ length: ball.positions.length / 3 }, (_, v) => [...sphereColor(ball.normals[v * 3], ball.normals[v * 3 + 1], ball.normals[v * 3 + 2]), 1]).flat(),
});

function sphereContent(): SceneContent {
  return {
    textures: [
      { name: 'color', usage: 'baseColor', image: sphereAtlas.color, mipmaps: false },
      { name: 'normal', usage: 'orm', image: sphereAtlas.normal, mipmaps: false },
    ],
    meshes: [impostorQuad('imp', [0, 0, 0], 1, 0), sphereMesh],
    materials: [
      { name: 'imp', alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0, ormTexture: 1, sampler: LINEAR, roughnessFactor: 0.6, metallicFactor: 0, impostor: { grid: SG } },
      { name: 'ball', roughnessFactor: 0.6, metallicFactor: 0 },
    ],
    statics: [],
    lights: [{ kind: 'directional', direction: [-0.4, -0.8, -0.45], color: [1, 0.97, 0.92], intensity: 3, castShadows: false }],
  } as unknown as SceneContent;
}

/** A rotation about (1, 1, 0) by 80°, so the atlas's model-frame normals must be turned to light the sphere. */
const ROT: [number, number, number, number] = (() => { const a = (80 * Math.PI) / 360, s = Math.sin(a) / Math.SQRT2; return [s, s, 0, Math.cos(a)]; })();

async function sphereAt(distance: number, impostor: boolean): Promise<Uint8ClampedArray> {
  const dir = [0.35, 0.3, 0.89], l = Math.hypot(...dir);
  return shot({
    tier: 'medium', content: sphereContent(),
    camera: { position: [dir[0] / l * distance, dir[1] / l * distance, dir[2] / l * distance], target: [0, 0, 0] },
    spawns: [{ mesh: impostor ? 0 : 1, position: [0, 0, 0], rotation: ROT }],
  });
}

/**
 * The stated tolerance of an impostor against its mesh, for the analytic sphere of an 8 × 8 grid of 64-texel tiles:
 * silhouette IoU (the blended tiles' coverage is ragged at the rim), and the mean and 95th percentile of the largest
 * channel difference in 8-bit display units over the pixels both cover.
 */
const SPHERE_TOLERANCE = { iou: 0.9, mean: 8, p95: 28 };

function sphereAgrees(c: { iou: number; mean: number; p95: number; pixels: number }, minPixels: number): boolean {
  return c.iou >= SPHERE_TOLERANCE.iou && c.mean <= SPHERE_TOLERANCE.mean && c.p95 <= SPHERE_TOLERANCE.p95 && c.pixels > minPixels && late === 0;
}

/** The half widths of the covered pixels' bounding box, in pixels. */
function extent(a: Uint8ClampedArray): { x: number; y: number } {
  const m = covered(a);
  let x0 = W, x1 = -1, y0 = H, y1 = -1;
  for (let k = 0; k < W * H; k++) if (m[k]) { const x = k % W, y = (k / W) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  return { x: (x1 - x0 + 1) / 2, y: (y1 - y0 + 1) / 2 };
}

/** Silhouette IoU and the mean and 95th percentile colour difference over the pixels both cover. */
function compareSpheres(a: Uint8ClampedArray, b: Uint8ClampedArray): { iou: number; mean: number; p95: number; pixels: number } {
  const ma = covered(a), mb = covered(b);
  let both = 0, either = 0;
  const ds: number[] = [];
  for (let k = 0; k < W * H; k++) {
    if (ma[k] || mb[k]) either++;
    if (ma[k] && mb[k]) {
      both++;
      ds.push(Math.max(Math.abs(a[k * 4] - b[k * 4]), Math.abs(a[k * 4 + 1] - b[k * 4 + 1]), Math.abs(a[k * 4 + 2] - b[k * 4 + 2])));
    }
  }
  ds.sort((x, y) => x - y);
  const mean = ds.reduce((s, x) => s + x, 0) / Math.max(ds.length, 1);
  return { iou: both / Math.max(either, 1), mean: +mean.toFixed(2), p95: ds[Math.floor(ds.length * 0.95)] ?? 0, pixels: both };
}

// ---- lod: switch at the declared height

const POLICY = createLodPolicy({ switchDown: [60], switchUp: [70] });

async function lodSwitch(): Promise<void> {
  // The distance at which the sphere (radius 1) projects to switchDown pixels: projectedHeight is H / tan(fov / 2) × r / √(d² − r²).
  const fov = (40 * Math.PI) / 180, k = H / (Math.tan(fov / 2) * POLICY.down[0]), dSwitch = Math.sqrt(k * k + 1);
  const camera = createCamera({ fovY: fov, near: 0.1 });
  const level = (distance: number): number => {
    lookAt(camera, 0, 0, distance, 0, 0, 0);
    return selectLevel(POLICY, LOD_UNSET, projectedHeight(camera, H, 0, 0, 0, 1));
  };
  const inside = level(dSwitch * 0.98), outside = level(dSwitch * 1.02);
  // The drawn content follows the level: the mesh at level 0, the impostor at 1 (the other hidden).
  const drawAt = async (distance: number): Promise<{ pixels: Uint8ClampedArray; draws: number }> => {
    const lv = level(distance);
    const pixels = await shot({
      tier: 'medium', content: sphereContent(), camera: { position: [0, 0, distance], target: [0, 0, 0], fovY: fov },
      spawns: [{ mesh: 1, position: [0, 0, 0], rotation: ROT, visible: lv === 0 }, { mesh: 0, position: [0, 0, 0], rotation: ROT, visible: lv === 1 }],
    });
    return { pixels, draws };
  };
  const near = await drawAt(dSwitch * 0.98), far = await drawAt(dSwitch * 1.02);
  const meshNear = await shot({ tier: 'medium', content: sphereContent(), camera: { position: [0, 0, dSwitch * 0.98], target: [0, 0, 0], fovY: fov }, spawns: [{ mesh: 1, position: [0, 0, 0], rotation: ROT }] });
  const impFar = await shot({ tier: 'medium', content: sphereContent(), camera: { position: [0, 0, dSwitch * 1.02], target: [0, 0, 0], fovY: fov }, spawns: [{ mesh: 0, position: [0, 0, 0], rotation: ROT }] });
  const nearIsMesh = diff(near.pixels, meshNear).pixels === 0, farIsImpostor = diff(far.pixels, impFar).pixels === 0;
  check('lod switch', inside === 0 && outside === 1 && nearIsMesh && farIsImpostor, { inside, outside, nearIsMesh, farIsImpostor, dSwitch: +dSwitch.toFixed(3) });
  // At the switch itself the two levels must agree (the stated tolerance, SPHERE_TOLERANCE).
  const meshAt = await shot({ tier: 'medium', content: sphereContent(), camera: { position: [0, 0, dSwitch], target: [0, 0, 0], fovY: fov }, spawns: [{ mesh: 1, position: [0, 0, 0], rotation: ROT }] });
  const impAt = await shot({ tier: 'medium', content: sphereContent(), camera: { position: [0, 0, dSwitch], target: [0, 0, 0], fovY: fov }, spawns: [{ mesh: 0, position: [0, 0, 0], rotation: ROT }] });
  const at = compareSpheres(meshAt, impAt);
  check('lod transition', sphereAgrees(at, 400), { ...at, dSwitch: +dSwitch.toFixed(3) });
}

// ---- batch and no cast

async function batch(): Promise<void> {
  const spawns = (n: number) => Array.from({ length: n }, (_, k) => ({ mesh: 0, position: [((k % 8) - 3.5) * 1.1, Math.floor(k / 8) * 1.1 - 3.5, 0] as [number, number, number] }));
  const camera = { position: [0, 0, 20] as [number, number, number], target: [0, 0, 0] as [number, number, number], fovY: (40 * Math.PI) / 180 };
  await shot({ content: flatContent(), camera, spawns: spawns(1) });
  const one = draws;
  const pix = await shot({ content: flatContent(), camera, spawns: spawns(64) });
  const many = draws, lateMany = late;
  check('batch', many === one && one >= 1 && covered(pix).reduce((n, v) => n + v, 0) > 4000 && lateMany === 0, { one, many, late: lateMany });
}

/**
 * Impostor statics (mergeStatics on) draw as the same instances spawned: never merged. A mesh placed once is what the
 * merge would take (static-merge.ts staysInstanced), so each static here has an impostor quad of its own.
 */
async function statics(): Promise<void> {
  const camera = { position: [0, 3, 14] as [number, number, number], target: [0, 0, 0] as [number, number, number], fovY: (40 * Math.PI) / 180 };
  const at = Array.from({ length: 3 }, (_, k) => [(k - 1) * 2.5, 0, (k % 2) * 1.5] as [number, number, number]);
  const base = sphereContent();
  const quads = at.map((_, k) => impostorQuad(`imp${k}`, [0, 0, 0], 1, 0));
  const content = { ...base, meshes: [...base.meshes, ...quads] } as unknown as SceneContent;
  const placed = await shot({ tier: 'medium', camera, content: { ...content, statics: at.map((p, k) => ({ mesh: 2 + k, position: p, rotation: ROT })) } as unknown as SceneContent, merge: true });
  const lateStatic = late;
  const spawned = await shot({ tier: 'medium', camera, content, spawns: at.map((p, k) => ({ mesh: 2 + k, position: p, rotation: ROT })) });
  const d = diff(placed, spawned);
  check('statics', d.pixels === 0 && covered(placed).reduce((n, v) => n + v, 0) > 3000 && lateStatic === 0, { ...d, late: lateStatic });
}

async function noCast(): Promise<void> {
  const base = sphereContent();
  const ground = buildMesh({ name: 'ground', positions: [-8, -1.2, -8, 8, -1.2, -8, 8, -1.2, 8, -8, -1.2, 8], indices: [0, 2, 1, 0, 3, 2], material: 1 });
  // A low light from −x: the mesh's shadow falls on the ground towards +x, away from the sphere's own pixels.
  const content = { ...base, meshes: [...base.meshes, ground], lights: [{ kind: 'directional', direction: [0.8, -0.5, 0.1], color: [1, 1, 1], intensity: 3, castShadows: true }] } as SceneContent;
  const camera = { position: [0, 6, 8] as [number, number, number], target: [1, -1, 0] as [number, number, number] };
  const g = { mesh: 2, position: [0, 0, 0] as [number, number, number] };
  const groundOnly = await shot({ tier: 'medium', content, camera, spawns: [g] });
  const withImp = await shot({ tier: 'medium', content, camera, spawns: [g, { mesh: 0, position: [0, 0, 0] }] });
  const lateImp = late;
  const meshNoCast = await shot({ tier: 'medium', content, camera, spawns: [g, { mesh: 1, position: [0, 0, 0], cast: false }] });
  const meshCast = await shot({ tier: 'medium', content, camera, spawns: [g, { mesh: 1, position: [0, 0, 0] }] });
  const changed = (a: Uint8ClampedArray, k: number, tol: number): boolean => [0, 1, 2].some((c) => Math.abs(a[k * 4 + c] - groundOnly[k * 4 + c]) > tol);
  // The sphere's own pixels: where the non-casting mesh changes the ground frame, grown by 3 pixels.
  const own = new Uint8Array(W * H);
  for (let k = 0; k < W * H; k++) if (changed(meshNoCast, k, 0)) {
    const x = k % W, y = (k / W) | 0;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H) own[yy * W + xx] = 1;
    }
  }
  let shadow = 0, impostorOff = 0;
  for (let k = 0; k < W * H; k++) {
    if (own[k]) continue;
    if (changed(meshCast, k, 8)) shadow++;
    if (changed(withImp, k, 0)) impostorOff++;
  }
  check('no cast', shadow > 200 && impostorOff === 0 && lateImp === 0, { shadow, impostorOff, late: lateImp });
}

async function main(): Promise<void> {
  for (const tier of ['low', 'medium'] as const) await tileView(tier);
  await between();
  // At 4 the quad grows 3 % past the radius to hold the silhouette under perspective.
  for (const distance of [4, 6, 9]) {
    const mesh = await sphereAt(distance, false), imp = await sphereAt(distance, true);
    const lateImp = late;
    const c = compareSpheres(mesh, imp);
    check(`lit sphere at ${distance}`, sphereAgrees(c, 1500) && lateImp === 0, { ...c, late: lateImp });
  }
  {
    // The stated limit close in: an impostor's coverage lies on the tile plane through the sphere's centre, so under
    // perspective its silhouette is the sphere's radius on that plane, short of the mesh's tangent silhouette by about
    // r² / 2D² of the radius (0.5 % at ten radii). At 3.2 radii, 40°, 256 pixels: 109.9 against 115.6 pixels.
    const D = 3.2, t = Math.tan((20 * Math.PI) / 180);
    const wantImp = (H / 2) * (1 / D) / t, wantMesh = (H / 2) * Math.tan(Math.asin(1 / D)) / t;
    const mesh = await sphereAt(D, false), imp = await sphereAt(D, true);
    const lateImp = late, em = extent(mesh), ei = extent(imp);
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1.5;
    check('silhouette at 3.2', near(em.x, wantMesh) && near(em.y, wantMesh) && near(ei.x, wantImp) && near(ei.y, wantImp) && lateImp === 0,
      { meshX: em.x, meshY: em.y, impX: ei.x, impY: ei.y, wantMesh: +wantMesh.toFixed(1), wantImp: +wantImp.toFixed(1), late: lateImp });
  }
  await lodSwitch();
  await batch();
  await statics();
  await noCast();
  // ?keep=1: every frame shown as an image for a screenshot, the checks logged instead of failing the run.
  if (KEEP) (globalThis as unknown as { __zorza: { ready: boolean } }).__zorza.ready = true;
  else finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
