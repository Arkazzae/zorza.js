// The measuring fixtures of plan-0.9.0 M2: original, seeded and procedural, as plain data (bench/shared/types.ts), so
// that every engine adapter can build them. Each has a camera path (paths.ts) with a named cut and rapid turns.
//
// `size` in (0, 1] thins the small objects for quick runs. Structure (ground, towers, walls, terrain, the door) stays,
// and so does the camera path, so a small run looks at the same places.

import { createRng, srgb } from '../shared/rng.ts';
import { box, builder, cylinder, finish, grid, plane, sphere, triangleCount } from '../shared/geometry.ts';
import { checker } from '../shared/textures.ts';
import { BENCH_HEMISPHERE } from '../shared/lighting.ts';
import type { LightData, MaterialData, MeshData, Scene, TextureData } from '../shared/types.ts';
import { poseAt, type Key, type TrackPath } from './paths.ts';

export const TRACKS = ['city100k', 'interior', 'openfield', 'forest1m', 'mountains'] as const;
export type TrackName = (typeof TRACKS)[number];

/** Placements (statics plus moving instances) of each fixture at size 1. */
export const TRACK_INSTANCES: Readonly<Record<TrackName, number>> =
  { city100k: 100_000, interior: 5_000, openfield: 20_000, forest1m: 1_000_000, mountains: 20_000 };

export const TRACK_SEEDS: Readonly<Record<TrackName, number>> =
  { city100k: 0x0c171, interior: 0x1472, openfield: 0x0f1e1d, forest1m: 0xf0257, mountains: 0x307 };

const FOV = (60 * Math.PI) / 180;
const HALF = Math.PI / 2;

export interface TrackScene extends Scene {
  readonly path: TrackPath;
  readonly seed: number;
}

const MATERIALS: readonly MaterialData[] = [
  { name: 'ground', color: [1, 1, 1], roughness: 0.9, metallic: 0, map: 0 },
  { name: 'stone', color: srgb(190, 184, 172), roughness: 0.85, metallic: 0 },
  { name: 'brick', color: srgb(160, 82, 60), roughness: 0.8, metallic: 0 },
  { name: 'slate', color: srgb(95, 105, 120), roughness: 0.6, metallic: 0 },
  { name: 'ochre', color: srgb(210, 160, 70), roughness: 0.7, metallic: 0 },
  { name: 'teal', color: srgb(40, 130, 130), roughness: 0.5, metallic: 0 },
  { name: 'red', color: srgb(170, 40, 35), roughness: 0.6, metallic: 0 },
  { name: 'bark', color: srgb(100, 70, 45), roughness: 0.95, metallic: 0 },
  { name: 'leaf', color: [1, 1, 1], roughness: 0.8, metallic: 0, map: 1, alpha: { mode: 'mask', cutoff: 0.5 } },
];
const [GROUND, STONE, BRICK, SLATE, OCHRE, TEAL, RED, BARK, LEAF] = MATERIALS.keys();
const PAINTS = [STONE, BRICK, SLATE, OCHRE, TEAL, RED];

/** A leaf with a midrib and a toothed edge; alpha is 0 or 255. */
function leafTexture(size: number): TextureData {
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size * 2 - 1, v = (y + 0.5) / size * 2 - 1;
    const half = 0.72 * (1 - v * v) * (0.85 + 0.15 * Math.abs(Math.sin(v * 14)));
    const rib = Math.abs(u) < 0.04;
    const o = (y * size + x) * 4;
    pixels[o] = rib ? 150 : 60; pixels[o + 1] = rib ? 170 : 125 + Math.round(30 * v); pixels[o + 2] = rib ? 80 : 40;
    pixels[o + 3] = Math.abs(u) <= half ? 255 : 0;
  }
  return { name: 'leaf', width: size, height: size, pixels, srgb: true };
}

type Mesher = (b: ReturnType<typeof builder>) => void;

/** Meshes and static placements of one fixture, filled in a fixed order so that placement indices are stable. */
class Layout {
  readonly meshes: MeshData[] = [];
  private readonly mesh: number[] = [];
  private readonly material: number[] = [];
  private readonly trs: number[] = [];

  shape(name: string, make: Mesher): number {
    const b = builder();
    make(b);
    this.meshes.push(finish(b, name));
    return this.meshes.length - 1;
  }

  add(mesh: number, material: number, x: number, y: number, z: number, yaw = 0, scale = 1): void {
    this.mesh.push(mesh); this.material.push(material);
    this.trs.push(x, y, z, scale, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2));
  }

  get count(): number { return this.mesh.length; }

  statics(): Scene['statics'] {
    return { count: this.count, mesh: Int32Array.from(this.mesh), material: Int32Array.from(this.material), trs: Float32Array.from(this.trs) };
  }
}

/** Placements left for small objects: the fixture's total thinned by `size`, never below what structure took. */
function room(name: TrackName, size: number, used: number, moving = 0): number {
  return Math.max(0, Math.round(TRACK_INSTANCES[name] * size) - used - moving);
}

interface Extra {
  instances?: Scene['instances'];
  update?: Scene['update'];
  lights?: { data: LightData; position: [number, number, number] }[];
}

function scene(name: TrackName, layout: Layout, path: TrackPath, textures: readonly TextureData[], extra: Extra = {}): TrackScene {
  const statics = layout.statics();
  let triangles = 0;
  for (let i = 0; i < statics.count; i++) triangles += triangleCount(layout.meshes[statics.mesh[i]]);
  const lights = extra.lights ?? [{ data: { color: [1, 0.95, 0.85], intensity: 400_000, range: 3000 }, position: [200, 300, 150] }];
  const lightPositions = Float32Array.from(lights.flatMap(l => l.position));
  return {
    name, meshes: layout.meshes, textures, materials: MATERIALS, statics,
    lights: lights.map(l => l.data), lightPositions, lightsMove: false,
    instances: extra.instances ?? null, skinned: null, ambient: BENCH_HEMISPHERE,
    fovY: FOV, near: 0.1, far: 3000, clear: [0.35, 0.45, 0.6], chunkSize: 16, triangles,
    camera(frame, out) {
      const p = poseAt(path.keys, frame);
      out.eye.set(p.eye); out.target.set(p.target);
    },
    update: extra.update ?? (() => {}),
    path, seed: TRACK_SEEDS[name],
  };
}

const textures = (): TextureData[] => [checker('checker', 256, 8, [186, 182, 172], [96, 92, 86]), leafTexture(128)];

const key = (frame: number, x: number, y: number, z: number, yaw = 0, pitch = 0): Key => ({ frame, eye: [x, y, z], yaw, pitch });

// ---------------------------------------------------------------------------
// city100k: 32 × 32 blocks of one tower each; the streets (every 20 m) are walked at eye height, so the towers hide
// the props of nearly every other street.

const BLOCKS = 32, PITCH = 20, TOWERS = [10, 14, 18, 24, 30, 38];

function city100k(size: number): TrackScene {
  const l = new Layout(), rng = createRng(TRACK_SEEDS.city100k);
  const ground = l.shape('ground', b => plane(b, 700, 700, 8, 8, 100));
  const towers = TOWERS.map(h => l.shape(`tower${h}`, b => box(b, 12, h, 12, 2)));
  const props = [
    l.shape('crate', b => box(b, 0.5, 0.5, 0.5)),
    l.shape('bollard', b => cylinder(b, 0.12, 0.9, 8)),
    l.shape('ball', b => sphere(b, 0.25, 8, 5)),
    l.shape('cart', b => box(b, 1.2, 0.8, 0.6)),
  ];
  const lift = [0.25, 0.45, 0.25, 0.4];
  l.add(ground, GROUND, 0, 0, 0);
  const centre = (i: number): number => (i - BLOCKS / 2) * PITCH + PITCH / 2;
  for (let j = 0; j < BLOCKS; j++) for (let i = 0; i < BLOCKS; i++) {
    const t = (rng() * TOWERS.length) | 0;
    l.add(towers[t], PAINTS[(rng() * 4) | 0], centre(i), TOWERS[t] / 2, centre(j));
  }
  // Props on the sidewalk ring, 6.4–8.6 m from their block's centre: the middle of each street stays clear.
  const n = room('city100k', size, l.count);
  for (let k = 0; k < n; k++) {
    const block = k % (BLOCKS * BLOCKS);
    const along = rng() * 16 - 8, out = 6.4 + rng() * 2.2, side = (rng() * 4) | 0, kind = (rng() * props.length) | 0;
    const dx = side === 0 ? along : side === 1 ? out : side === 2 ? along : -out;
    const dz = side === 0 ? out : side === 1 ? along : side === 2 ? -out : along;
    l.add(props[kind], PAINTS[(rng() * PAINTS.length) | 0],
      centre(block % BLOCKS) + dx, lift[kind], centre((block / BLOCKS) | 0) + dz, rng() * Math.PI);
  }
  const path: TrackPath = {
    frames: 120,
    keys: [
      // North along the street x = 0, a fast left turn at the crossing z = 40, west, then a jump across the city.
      key(0, 0, 1.7, 70), key(40, 0, 1.7, 40), key(48, 0, 1.7, 40, HALF), key(79, -18, 1.7, 40, HALF),
      key(80, 100, 1.7, -120, Math.PI), key(104, 100, 1.7, -103, Math.PI), key(110, 100, 1.7, -100, HALF * 3), key(119, 106, 1.7, -100, HALF * 3),
    ],
    events: [
      { name: 'turn:crossing', from: 40, to: 48 }, { name: 'cut:across-town', from: 80, to: 80 }, { name: 'turn:second-crossing', from: 104, to: 110 },
    ],
    capture: [0, 39, 44, 49, 79, 80, 119],
  };
  return scene('city100k', l, path, textures());
}

// ---------------------------------------------------------------------------
// interior: 8 × 3 rooms of 6 m joined by doorways, a swinging door in the doorway the track walks through.

const ROOM = 6, COLS = 8, ROWS = 3, WALL = 3, GAP = 1.2, DOOR = 2.2;

/** How far the door of `frame` has swung: 0 shut, 1 open (a quarter turn). */
export function doorOpen(frame: number): number {
  return Math.min(Math.max((frame - 30) / 24, 0), 1);
}

function interior(size: number): TrackScene {
  const l = new Layout(), rng = createRng(TRACK_SEEDS.interior);
  const piece = (ROOM - GAP) / 2;
  const floor = l.shape('floor', b => plane(b, ROOM, ROOM, 2, 2, 3));
  const ceiling = l.shape('ceiling', b => box(b, ROOM, 0.1, ROOM));
  const side = l.shape('wall', b => box(b, piece, WALL, 0.2));
  const lintel = l.shape('lintel', b => box(b, GAP, WALL - DOOR, 0.2));
  const full = l.shape('wall-full', b => box(b, ROOM, WALL, 0.2));
  const furniture = [
    l.shape('book', b => box(b, 0.08, 0.25, 0.18)),
    l.shape('jar', b => cylinder(b, 0.08, 0.2, 8)),
    l.shape('orb', b => sphere(b, 0.1, 10, 6)),
    l.shape('crate', b => box(b, 0.45, 0.45, 0.45)),
  ];
  const lift = [0.125, 0.1, 0.1, 0.225];
  const lights: { data: LightData; position: [number, number, number] }[] = [];
  // Room (c, r) spans x ∈ [c·6, c·6 + 6], z ∈ [−r·6 − 6, −r·6].
  const mid = (c: number, r: number): [number, number] => [c * ROOM + ROOM / 2, -r * ROOM - ROOM / 2];
  /** A wall between rooms, or an outer one: with a doorway when `open`, centred on (x, z), along X (yaw 0) or Z. */
  const wall = (x: number, z: number, yaw: number, open: boolean): void => {
    if (!open) { l.add(full, STONE, x, WALL / 2, z, yaw); return; }
    const off = (GAP + piece) / 2, ax = Math.cos(yaw), az = -Math.sin(yaw);
    l.add(side, STONE, x - ax * off, WALL / 2, z - az * off, yaw);
    l.add(side, STONE, x + ax * off, WALL / 2, z + az * off, yaw);
    l.add(lintel, STONE, x, DOOR + (WALL - DOOR) / 2, z, yaw);
  };
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const [x, z] = mid(c, r);
    l.add(floor, GROUND, x, 0, z);
    l.add(ceiling, SLATE, x, WALL + 0.05, z);
    wall(x, z + ROOM / 2, 0, r > 0);
    wall(x - ROOM / 2, z, HALF, c > 0);
    if (r === ROWS - 1) wall(x, z - ROOM / 2, 0, false);
    if (c === COLS - 1) wall(x + ROOM / 2, z, HALF, false);
    if (r < 2 && c < 4) lights.push({ data: { color: [1, 0.85, 0.65], intensity: 40, range: 12 }, position: [x, 2.7, z] });
  }
  // Furniture along the walls, clear of the doorways and of the middle lines the camera walks.
  const n = room('interior', size, l.count, 1);
  for (let k = 0; k < n; k++) {
    const cell = k % (COLS * ROWS), [x, z] = mid(cell % COLS, (cell / COLS) | 0);
    const sx = rng() < 0.5 ? -1 : 1, sz = rng() < 0.5 ? -1 : 1, kind = (rng() * furniture.length) | 0;
    const shelf = kind === 3 ? 0 : ((rng() * 4) | 0) * 0.55;
    l.add(furniture[kind], PAINTS[(rng() * PAINTS.length) | 0],
      x + sx * (1 + rng() * 1.6), shelf + lift[kind], z + sz * (1 + rng() * 1.6), rng() * Math.PI);
  }
  // The door's origin is its hinge: the mesh reaches from x = 0 to the doorway's width.
  const door = l.shape('door', b => {
    box(b, GAP, DOOR, 0.08);
    for (let i = 0; i < b.pos.length; i += 3) { b.pos[i] += GAP / 2; b.pos[i + 1] += DOOR / 2; }
  });
  // The doorway between rooms (0, 0) and (1, 0): on the wall x = 6, hinge at z = −3 + 0.6, swinging from +yaw 90° (shut).
  const materialOfMesh = new Int32Array(l.meshes.length).fill(-1);
  materialOfMesh[door] = BARK;
  const instances: Scene['instances'] = {
    count: 1, mesh: Int32Array.of(door), materialOfMesh, tint: Float32Array.of(1, 1, 1, 1),
    paletteIndex: Uint8Array.of(0), palette: [[1, 1, 1, 1]],
  };
  const path: TrackPath = {
    frames: 120,
    keys: [
      // Room (0, 0): look north at a wall, turn right to the doorway east, watch the door open, walk through, turn left
      // through the north doorway of room (1, 0), then jump to room (6, 1).
      key(0, 1.5, 1.6, -3), key(16, 1.8, 1.6, -3), key(24, 1.8, 1.6, -3, -HALF), key(54, 3, 1.6, -3, -HALF),
      key(78, 9, 1.6, -3, -HALF), key(86, 9, 1.6, -3, 0), key(95, 9, 1.6, -5, 0),
      key(96, 39, 1.6, -9, HALF), key(119, 35, 1.6, -9, HALF),
    ],
    events: [
      { name: 'turn:doorway', from: 16, to: 24 }, { name: 'door:opens', from: 30, to: 54 },
      { name: 'turn:next-room', from: 78, to: 86 }, { name: 'cut:far-room', from: 96, to: 96 },
    ],
    capture: [0, 15, 20, 25, 42, 60, 95, 96, 119],
  };
  return scene('interior', l, path, textures(), {
    instances, lights,
    update(frame, arrays) {
      const yaw = HALF + doorOpen(frame) * HALF, t = arrays.instanceTrs;
      t[0] = ROOM; t[1] = 0; t[2] = -ROOM / 2 + GAP / 2; t[3] = 1;
      t[4] = 0; t[5] = Math.sin(yaw / 2); t[6] = 0; t[7] = Math.cos(yaw / 2);
    },
  });
}

// ---------------------------------------------------------------------------
// openfield: small objects spread over flat ground, seen from above: almost nothing hides anything.

function openfield(size: number): TrackScene {
  const l = new Layout(), rng = createRng(TRACK_SEEDS.openfield);
  const ground = l.shape('ground', b => plane(b, 420, 420, 8, 8, 60));
  const shapes = [
    l.shape('crate', b => box(b, 0.7, 0.7, 0.7)),
    l.shape('ball', b => sphere(b, 0.4, 10, 6)),
    l.shape('post', b => cylinder(b, 0.2, 1, 8)),
  ];
  const lift = [0.35, 0.4, 0.5];
  l.add(ground, GROUND, 0, 0, 0);
  const n = room('openfield', size, l.count), across = Math.max(1, Math.ceil(Math.sqrt(n))), step = 400 / across;
  for (let k = 0; k < n; k++) {
    const kind = (rng() * shapes.length) | 0;
    l.add(shapes[kind], PAINTS[(rng() * PAINTS.length) | 0],
      (k % across + 0.3 + rng() * 0.4) * step - 200, lift[kind], (((k / across) | 0) + 0.3 + rng() * 0.4) * step - 200, rng() * Math.PI);
  }
  const path: TrackPath = {
    frames: 120,
    keys: [
      key(0, 0, 60, 150, 0, -0.55), key(40, 0, 60, 110, 0, -0.55), key(50, 0, 60, 110, HALF, -0.55), key(79, -40, 60, 110, HALF, -0.55),
      key(80, -150, 90, -150, -HALF * 1.5, -0.7), key(119, -120, 90, -120, -HALF * 1.5, -0.7),
    ],
    events: [{ name: 'turn:sweep', from: 40, to: 50 }, { name: 'cut:far-corner', from: 80, to: 80 }],
    capture: [0, 45, 79, 80, 119],
  };
  return scene('openfield', l, path, textures());
}

// ---------------------------------------------------------------------------
// forest1m: trunks with crowns of alpha-tested leaf cards and a floor of tiny tufts, walked through.

function forest1m(size: number): TrackScene {
  const l = new Layout(), rng = createRng(TRACK_SEEDS.forest1m);
  const ground = l.shape('ground', b => plane(b, 240, 240, 8, 8, 40));
  const trunk = l.shape('trunk', b => cylinder(b, 0.25, 7, 8));
  // A card with both windings: the engines cull back faces.
  const card = l.shape('leaf', b => {
    grid(b, 1, 1, (u, v, o) => { o.p = [(u - 0.5) * 0.3, (0.5 - v) * 0.3, 0]; o.n = [0, 0, 1]; });
    for (let i = b.idx.length - 3; i >= 0; i -= 3) b.idx.push(b.idx[i], b.idx[i + 2], b.idx[i + 1]);
  });
  const pebble = l.shape('pebble', b => box(b, 0.04, 0.03, 0.05));
  l.add(ground, GROUND, 0, 0, 0);
  const TREES = 2000, across = 45, step = 200 / across;
  const trees: [number, number][] = [];
  for (let k = 0; k < TREES; k++) {
    // The column x ≈ 0 is left as the path.
    let x = (k % across + 0.15 + rng() * 0.7) * step - 100;
    const z = (((k / across) | 0) + 0.15 + rng() * 0.7) * step - 100;
    if (Math.abs(x) < 1.5) x += x < 0 ? -1.8 : 1.8;
    trees.push([x, z]);
    l.add(trunk, BARK, x, 3.5, z, rng() * Math.PI);
  }
  const n = room('forest1m', size, l.count), tufts = Math.round(n * 0.1);
  for (let k = 0; k < n - tufts; k++) {
    const [x, z] = trees[k % TREES];
    const a = rng() * Math.PI * 2, r = Math.sqrt(rng()) * 2.4, h = rng();
    l.add(card, LEAF, x + Math.cos(a) * r, 2.2 + h * 5.5, z + Math.sin(a) * r, rng() * Math.PI * 2, 0.7 + rng() * 0.8);
  }
  for (let k = 0; k < tufts; k++) l.add(pebble, PAINTS[(rng() * 3) | 0], rng() * 200 - 100, 0.015, rng() * 200 - 100, rng() * Math.PI);
  const path: TrackPath = {
    frames: 120,
    keys: [
      // Forward, a fast look aside, back and forward again (distances change both ways), a jump deeper in.
      key(0, 0, 1.7, 60), key(40, 0, 1.7, 44), key(48, 0, 1.7, 44, HALF), key(60, 0, 1.7, 44, HALF, 0.3),
      key(68, 0, 1.7, 44, 0), key(79, 0, 1.7, 56, 0), key(80, 0, 1.7, -40, Math.PI), key(119, 0, 1.7, -20, Math.PI),
    ],
    events: [{ name: 'turn:aside', from: 40, to: 48 }, { name: 'turn:ahead', from: 60, to: 68 }, { name: 'cut:deeper', from: 80, to: 80 }],
    capture: [0, 44, 60, 79, 80, 119],
  };
  return scene('forest1m', l, path, textures());
}

// ---------------------------------------------------------------------------
// mountains: 16 × 16 terrain tiles of 64 m with scattered rocks and pines; the camera flies in the valleys, inside the
// terrain's bounds.

const TILES = 16, TILE = 64, QUADS = 32, RELIEF = 110;

/** Seeded value noise of the integer lattice, smooth between points, in [0, 1). */
function noise(x: number, z: number): number {
  const lattice = (i: number, j: number): number => {
    let h = (Math.imul(i, 374761393) + Math.imul(j, 668265263) + TRACK_SEEDS.mountains) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const i = Math.floor(x), j = Math.floor(z), u = x - i, v = z - j;
  const su = u * u * (3 - 2 * u), sv = v * v * (3 - 2 * v);
  const a = lattice(i, j) + (lattice(i + 1, j) - lattice(i, j)) * su;
  const b = lattice(i, j + 1) + (lattice(i + 1, j + 1) - lattice(i, j + 1)) * su;
  return a + (b - a) * sv;
}

/** Terrain height at (x, z): four octaves, steepened so that valleys are wide and ridges stand. */
export function terrainHeight(x: number, z: number): number {
  let sum = 0, amp = 0.55, f = 1 / 220;
  for (let o = 0; o < 4; o++) { sum += amp * noise(x * f + 31, z * f + 17); amp *= 0.45; f *= 2.1; }
  return sum * sum * RELIEF;
}

function mountains(size: number): TrackScene {
  const l = new Layout(), rng = createRng(TRACK_SEEDS.mountains);
  const half = TILES * TILE / 2;
  for (let j = 0; j < TILES; j++) for (let i = 0; i < TILES; i++) {
    const x0 = i * TILE - half, z0 = j * TILE - half;
    const tile = l.shape(`tile${i}-${j}`, b => grid(b, QUADS, QUADS, (u, v, o) => {
      // Positions are local to the tile's origin, heights and normals the world field's, so that neighbours meet.
      const x = x0 + u * TILE, z = z0 + v * TILE;
      o.p = [u * TILE, terrainHeight(x, z), v * TILE];
      o.n = [terrainHeight(x - 1, z) - terrainHeight(x + 1, z), 2, terrainHeight(x, z - 1) - terrainHeight(x, z + 1)];
    }, (u, v) => [u * 8, v * 8]));
    l.add(tile, GROUND, x0, 0, z0);
  }
  const rock = l.shape('rock', b => sphere(b, 1, 7, 4));
  const pine = l.shape('pine', b => grid(b, 8, 1, (u, v, o) => {
    const a = u * Math.PI * 2, r = v * 1.4;
    o.p = [r * Math.sin(a), 5 * (1 - v), r * Math.cos(a)];
    o.n = [Math.sin(a), 0.28, Math.cos(a)];
  }));
  const n = room('mountains', size, l.count);
  for (let k = 0; k < n; k++) {
    const x = rng() * 2 * half - half, z = rng() * 2 * half - half, y = terrainHeight(x, z), s = 0.4 + rng() * 1.2;
    if (k % 3 === 0) l.add(rock, SLATE, x, y, z, rng() * Math.PI, s);
    else l.add(pine, TEAL, x, y - 0.3, z, rng() * Math.PI, s);
  }
  const fly = (frame: number, x: number, z: number, yaw: number, pitch = -0.08): Key => key(frame, x, terrainHeight(x, z) + 6, z, yaw, pitch);
  const keys: Key[] = [];
  // Many keys: the eye follows the ground.
  for (let f = 0; f <= 40; f += 5) keys.push(fly(f, -40, 200 - f * 2.5, 0));
  keys.push(fly(48, -40, 100, -HALF));
  for (let f = 55; f <= 75; f += 5) keys.push(fly(f, -40 + (f - 48) * 3, 100, -HALF));
  keys.push(fly(79, 53, 100, -HALF));
  for (let f = 80; f <= 119; f += 5) keys.push(fly(f, 220, -260 + (f - 80) * 2.5, Math.PI));
  keys.push(fly(119, 220, -162.5, Math.PI));
  const path: TrackPath = {
    frames: 120, keys,
    events: [{ name: 'turn:valley', from: 40, to: 48 }, { name: 'cut:other-valley', from: 80, to: 80 }],
    capture: [0, 44, 60, 79, 80, 119],
  };
  return scene('mountains', l, path, textures(), {
    lights: [{ data: { color: [1, 0.95, 0.85], intensity: 1_500_000, range: 4000 }, position: [300, 600, 200] }],
  });
}

const BUILDERS: Readonly<Record<TrackName, (size: number) => TrackScene>> = { city100k, interior, openfield, forest1m, mountains };

export function buildTrackScene(name: TrackName, size = 1): TrackScene {
  if (!TRACKS.includes(name)) throw new Error(`unknown track ${String(name)}: ${TRACKS.join(', ')}`);
  if (!(size > 0 && size <= 1)) throw new Error(`track size must be in (0, 1], not ${size}`);
  return BUILDERS[name](size);
}
