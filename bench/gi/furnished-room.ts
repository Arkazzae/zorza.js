// A furnished room generated in code, for the diffuseGiMeshes gate (plan C1): an 8 × 3 × 6 m room with a parquet floor,
// striped wallpaper, a patterned rug, a bed and a sofa in fabric, and furniture painted from one palette texture, lit by
// two point lights. It returns the SceneContent a game would pass to createScene, the same triangles in world space as
// floats with their UVs and materials (what the reference traces, never the packed bytes), and a ten-box stand-in.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere } from '../../src/asset/primitives.ts';
import type { DiffuseGiLight, DiffuseGiMesh, DiffuseGiOptions } from '../../src/gi/index.ts';
import type { MaterialDesc, MeshDesc, SceneContent, StaticInstanceDesc, TexturePixels } from '../../src/scene-contract/content-types.ts';

export const TEXTURE_SIZE = 1024;
export const ROOM = { min: [-4, 0, -3], max: [4, 3, 3] } as const;

/** What the reference reads of a material: its linear factor, its texture (or −1), the UV placement and sidedness. */
export interface TruthMaterial {
  readonly factor: readonly [number, number, number];
  readonly texture: number;
  readonly uvScaleOffset: readonly [number, number, number, number];
  readonly doubleSided: boolean;
}

export interface FurnishedRoom {
  readonly content: SceneContent;
  readonly textures: readonly TexturePixels[];
  /** World-space triangles: nine floats each, then six UVs each, then a material each. */
  readonly truth: { readonly positions: Float64Array; readonly uvs: Float64Array; readonly materials: Int32Array; readonly triangles: number };
  readonly materials: readonly TruthMaterial[];
  readonly lights: readonly DiffuseGiLight[];
  readonly grid: Pick<DiffuseGiOptions, 'bounds' | 'size' | 'maxRayDistance'>;
  readonly vertices: number;
}

/** A small deterministic generator (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function texture(at: (x: number, y: number) => readonly [number, number, number]): TexturePixels {
  const n = TEXTURE_SIZE, data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const c = at(x, y), o = (y * n + x) * 4;
    data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
  }
  return { width: n, height: n, data };
}

const clamp8 = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

/** The four textures: parquet, wallpaper, fabric, palette (8 × 8 cells). sRGB bytes. */
function textures(): TexturePixels[] {
  const next = random(11), n = TEXTURE_SIZE;
  const woods: [number, number, number][] = [[156, 102, 58], [128, 82, 46], [176, 124, 76], [110, 70, 40], [190, 140, 90]];
  const plankTone = new Array(64).fill(0).map(() => woods[Math.floor(next() * woods.length)]);
  const parquet = texture((x, y) => {
    const row = y >> 7, plank = (x + row * 331) % n >> 8, tone = plankTone[(row * 4 + plank) % 64];
    const grain = 0.85 + 0.15 * Math.sin(y * 0.35 + Math.sin(x * 0.02) * 6);
    const seam = (y & 127) < 3 || ((x + row * 331) % 256) < 3 ? 0.5 : 1;
    return [clamp8(tone[0] * grain * seam), clamp8(tone[1] * grain * seam), clamp8(tone[2] * grain * seam)];
  });
  const wallpaper = texture(x => ((x >> 5) & 1 ? [120, 150, 110] : [232, 222, 196]));
  const checks: [number, number, number][] = [[180, 40, 45], [35, 50, 110], [220, 170, 50], [235, 230, 215]];
  const fabric = texture((x, y) => {
    const c = checks[((x >> 7) + 2 * ((y >> 7) & 1)) & 3], weave = ((x ^ y) & 2) ? 0.92 : 1;
    return [clamp8(c[0] * weave), clamp8(c[1] * weave), clamp8(c[2] * weave)];
  });
  const cellColors: [number, number, number][] = [];
  for (let i = 0; i < 64; i++) cellColors.push([clamp8(30 + next() * 210), clamp8(30 + next() * 210), clamp8(30 + next() * 210)]);
  const palette = texture((x, y) => cellColors[(y >> 7) * 8 + (x >> 7)]);
  return [parquet, wallpaper, fabric, palette];
}

/** Mesh parts in their own space, with UVs, split by material. */
class Part {
  readonly positions: number[] = [];
  readonly uvs: number[] = [];
  readonly byMaterial = new Map<number, number[]>();

  vertex(x: number, y: number, z: number, u: number, v: number): number {
    this.positions.push(x, y, z); this.uvs.push(u, v);
    return this.positions.length / 3 - 1;
  }
  triangle(material: number, a: number, b: number, c: number): void {
    let list = this.byMaterial.get(material);
    if (list === undefined) this.byMaterial.set(material, list = []);
    list.push(a, b, c);
  }
  /** A grid of nu × nv quads over corner + s·u + t·v, facing u × v. UV from the callback (default s, t). */
  grid(material: number, corner: readonly number[], u: readonly number[], v: readonly number[], nu: number, nv: number,
    uv: (s: number, t: number) => [number, number] = (s, t) => [s, t]): void {
    const first = this.positions.length / 3;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
      const s = i / nu, t = j / nv, [a, b] = uv(s, t);
      this.vertex(corner[0] + s * u[0] + t * v[0], corner[1] + s * u[1] + t * v[1], corner[2] + s * u[2] + t * v[2], a, b);
    }
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const a = first + j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
      this.triangle(material, a, b, d); this.triangle(material, a, d, c);
    }
  }
  /** An outward box from lo to hi, each face split n times along each side. */
  box(material: number, lo: readonly number[], hi: readonly number[], n = 1, uv?: (s: number, t: number) => [number, number]): void {
    for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
      const a = (axis + 1) % 3, b = (axis + 2) % 3, u = [0, 0, 0], v = [0, 0, 0], corner = [lo[0], lo[1], lo[2]];
      u[a] = hi[a] - lo[a]; v[b] = hi[b] - lo[b];
      corner[axis] = side ? hi[axis] : lo[axis];
      if (side === 1) this.grid(material, corner, u, v, n, n, uv);
      else this.grid(material, corner, v, u, n, n, uv);
    }
  }
  /** A closed vertical cylinder at (x, z) from y0 to y1. */
  cylinder(material: number, x: number, z: number, radius: number, y0: number, y1: number, segments: number, uv: [number, number]): void {
    const ring = (y: number) => {
      const first = this.positions.length / 3;
      for (let i = 0; i < segments; i++) {
        const a = i / segments * 2 * Math.PI;
        this.vertex(x + radius * Math.cos(a), y, z + radius * Math.sin(a), uv[0], uv[1]);
      }
      return first;
    };
    const bottom = ring(y0), top = ring(y1);
    const cb = this.vertex(x, y0, z, uv[0], uv[1]), ct = this.vertex(x, y1, z, uv[0], uv[1]);
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % segments;
      this.triangle(material, bottom + i, top + j, bottom + j); this.triangle(material, bottom + i, top + i, top + j);
      this.triangle(material, top + i, ct, top + j); this.triangle(material, bottom + i, bottom + j, cb);
    }
  }
  sphere(material: number, x: number, y: number, z: number, radius: number, uv: [number, number]): void {
    const g = sphere(radius, 48, 24), first = this.positions.length / 3;
    for (let i = 0; i < g.positions.length; i += 3) this.vertex(x + g.positions[i], y + g.positions[i + 1], z + g.positions[i + 2], uv[0], uv[1]);
    for (let i = 0; i < g.indices.length; i += 3) this.triangle(material, first + g.indices[i], first + g.indices[i + 1], first + g.indices[i + 2]);
  }
}

/** The UV at the centre of palette cell (column, row): every vertex of a part painted with it takes the same UV. */
const cell = (column: number, row: number): [number, number] => [(column + 0.5) / 8, (row + 0.5) / 8];

const PARQUET = 0, WALLPAPER = 1, CEILING = 2, FABRIC = 3, PALETTE = 4, LINEN = 5;

export function furnishedRoom(): FurnishedRoom {
  const pixels = textures();
  const materials: MaterialDesc[] = [
    { name: 'parquet', baseColorTexture: 0, uvScaleOffset: [4, 3, 0, 0] },
    { name: 'wallpaper', baseColorTexture: 1, uvScaleOffset: [6, 1, 0, 0] },
    { name: 'ceiling', baseColorFactor: [0.82, 0.82, 0.8, 1] },
    { name: 'fabric', baseColorTexture: 2 },
    { name: 'palette', baseColorTexture: 3 },
    { name: 'linen', baseColorTexture: 2, baseColorFactor: [0.9, 0.9, 0.95, 1], doubleSided: true },
  ];
  const parts: { part: Part; name: string }[] = [];
  const statics: StaticInstanceDesc[] = [];
  const add = (name: string, part: Part, placements: { position?: number[]; angle?: number; scale?: number[] }[]) => {
    const mesh = parts.length;
    parts.push({ part, name });
    for (const p of placements) {
      const half = (p.angle ?? 0) / 2;
      statics.push({ mesh, position: p.position ?? [0, 0, 0], rotation: [0, Math.sin(half), 0, Math.cos(half)], ...(p.scale ? { scale: p.scale } : {}) });
    }
  };

  // Shell, inward: floor up, ceiling down, walls toward the centre. The floor's UVs span [0, 1]: uvScaleOffset tiles it.
  const shell = new Part();
  shell.grid(PARQUET, [-4, 0, 3], [8, 0, 0], [0, 0, -6], 160, 120);
  shell.grid(CEILING, [-4, 3, -3], [8, 0, 0], [0, 0, 6], 80, 60);
  shell.grid(WALLPAPER, [-4, 0, -3], [8, 0, 0], [0, 3, 0], 80, 30, (s, t) => [s, 1 - t]);
  shell.grid(WALLPAPER, [4, 0, 3], [-8, 0, 0], [0, 3, 0], 80, 30, (s, t) => [s, 1 - t]);
  shell.grid(WALLPAPER, [-4, 0, 3], [0, 0, -6], [0, 3, 0], 60, 30, (s, t) => [s, 1 - t]);
  shell.grid(WALLPAPER, [4, 0, -3], [0, 0, 6], [0, 3, 0], 60, 30, (s, t) => [s, 1 - t]);
  add('shell', shell, [{}]);

  const rug = new Part();
  rug.grid(FABRIC, [-1.5, 0.01, 1], [3, 0, 0], [0, 0, -2], 60, 40);
  add('rug', rug, [{ position: [0.3, 0, 0.4] }]);

  const bed = new Part();
  bed.box(PALETTE, [-1, 0, -0.8], [1, 0.35, 0.8], 24, () => cell(1, 2));
  bed.box(FABRIC, [-0.95, 0.35, -0.75], [0.95, 0.55, 0.75], 40);
  bed.box(PALETTE, [-1.05, 0, -0.85], [-0.97, 1.1, 0.85], 8, () => cell(1, 2));
  // A thin double-sided cover over the mattress.
  bed.grid(LINEN, [-0.6, 0.57, 0.78], [1.5, 0, 0], [0, 0, -1.56], 30, 30);
  bed.sphere(LINEN, -0.75, 0.65, -0.4, 0.14, [0.5, 0.5]);
  bed.sphere(LINEN, -0.75, 0.65, 0.4, 0.14, [0.5, 0.5]);
  add('bed', bed, [{ position: [-2.6, 0, -1.6], angle: 0 }]);

  const sofa = new Part();
  sofa.box(FABRIC, [-1.1, 0.1, -0.45], [1.1, 0.45, 0.45], 32);
  sofa.box(FABRIC, [-1.1, 0.45, 0.25], [1.1, 0.95, 0.45], 32);
  sofa.box(FABRIC, [-1.3, 0.1, -0.45], [-1.1, 0.7, 0.45], 8);
  sofa.box(FABRIC, [1.1, 0.1, -0.45], [1.3, 0.7, 0.45], 8);
  for (const x of [-1.2, 1.2]) for (const z of [-0.35, 0.35]) sofa.cylinder(PALETTE, x, z, 0.04, 0, 0.1, 24, cell(0, 0));
  add('sofa', sofa, [{ position: [1.8, 0, 2.3], angle: Math.PI }]);

  const table = new Part();
  table.box(PALETTE, [-0.8, 0.72, -0.5], [0.8, 0.77, 0.5], 12, () => cell(3, 1));
  for (const x of [-0.7, 0.7]) for (const z of [-0.4, 0.4]) table.cylinder(PALETTE, x, z, 0.035, 0, 0.72, 32, cell(3, 1));
  table.sphere(PALETTE, 0.2, 0.9, 0.1, 0.12, cell(6, 5));
  add('table', table, [{ position: [1.2, 0, -0.6] }]);

  const chair = new Part();
  chair.box(PALETTE, [-0.22, 0.43, -0.22], [0.22, 0.47, 0.22], 6, () => cell(5, 3));
  chair.box(PALETTE, [-0.22, 0.47, 0.18], [0.22, 0.95, 0.22], 6, () => cell(5, 3));
  for (const x of [-0.19, 0.19]) for (const z of [-0.19, 0.19]) chair.cylinder(PALETTE, x, z, 0.02, 0, 0.43, 16, cell(2, 6));
  add('chair', chair, [
    { position: [0.3, 0, -0.6], angle: Math.PI / 2 }, { position: [2.1, 0, -0.6], angle: -Math.PI / 2 },
    { position: [1.2, 0, -1.35] }, { position: [1.2, 0, 0.15], angle: Math.PI },
    // A mirrored copy, as a placement with a negative axis.
    { position: [3.4, 0, 0.6], angle: 0.4, scale: [-1, 1, 1] },
  ]);

  const shelf = new Part(), next = random(5);
  shelf.box(PALETTE, [-1, 0, -0.18], [1, 2.2, -0.15], 10, () => cell(7, 0));
  for (let level = 0; level < 5; level++) {
    const y = 0.02 + level * 0.44;
    shelf.box(PALETTE, [-1, y, -0.18], [1, y + 0.03, 0.18], 6, () => cell(7, 0));
    // Books in palette colours.
    let x = -0.95;
    while (x < 0.9) {
      const w = 0.03 + next() * 0.04, h = 0.22 + next() * 0.14;
      const book = cell(Math.floor(next() * 8), 4 + Math.floor(next() * 4));
      shelf.box(PALETTE, [x, y + 0.03, -0.14], [x + w, y + 0.03 + h, 0.12], 2, () => book);
      x += w + 0.004;
    }
  }
  add('shelf', shelf, [{ position: [3.75, 0, -1.5], angle: -Math.PI / 2 }, { position: [-1.2, 0, -2.8] }]);

  const wardrobe = new Part();
  wardrobe.box(PALETTE, [-0.6, 0, -0.3], [0.6, 2.2, 0.3], 40, () => cell(4, 0));
  add('wardrobe', wardrobe, [{ position: [-3.6, 0, 1.6], angle: Math.PI / 2 }]);

  const meshes: MeshDesc[] = [];
  let vertices = 0;
  for (const { part, name } of parts) {
    const indices: number[] = [], submeshes: { firstIndex: number; indexCount: number; material: number }[] = [];
    for (const [material, list] of [...part.byMaterial].sort((a, b) => a[0] - b[0])) {
      submeshes.push({ firstIndex: indices.length, indexCount: list.length, material });
      indices.push(...list);
    }
    const desc = buildMesh({ name, positions: part.positions, uvs: part.uvs, indices, submeshes, wideIndices: true });
    meshes.push(desc);
    vertices += desc.vertexCount;
  }

  // The same triangles placed by this file's own transform.
  const tri: number[] = [], triUv: number[] = [], triMaterial: number[] = [];
  for (const s of statics) {
    const { part } = parts[s.mesh], q = s.rotation!, p = s.position!, sc = (s.scale ?? [1, 1, 1]) as number[];
    const angle = 2 * Math.atan2(q[1], q[3]), c = Math.cos(angle), sn = Math.sin(angle), mirror = sc[0] * sc[1] * sc[2] < 0;
    const world = (i: number) => {
      const x = part.positions[i * 3] * sc[0], y = part.positions[i * 3 + 1] * sc[1], z = part.positions[i * 3 + 2] * sc[2];
      return [p[0] + c * x + sn * z, p[1] + y, p[2] - sn * x + c * z];
    };
    for (const [material, list] of part.byMaterial) {
      for (let t = 0; t < list.length; t += 3) {
        const corners = mirror ? [list[t], list[t + 2], list[t + 1]] : [list[t], list[t + 1], list[t + 2]];
        for (const v of corners) { tri.push(...world(v)); triUv.push(part.uvs[v * 2], part.uvs[v * 2 + 1]); }
        triMaterial.push(material);
      }
    }
  }
  const truthMaterials: TruthMaterial[] = materials.map(m => ({
    factor: [m.baseColorFactor?.[0] ?? 1, m.baseColorFactor?.[1] ?? 1, m.baseColorFactor?.[2] ?? 1],
    texture: m.baseColorTexture ?? -1,
    uvScaleOffset: [m.uvScaleOffset?.[0] ?? 1, m.uvScaleOffset?.[1] ?? 1, m.uvScaleOffset?.[2] ?? 0, m.uvScaleOffset?.[3] ?? 0],
    doubleSided: m.doubleSided === true,
  }));
  return {
    content: { meshes, materials, statics, textures: pixels.map(image => ({ usage: 'baseColor', image })) },
    textures: pixels,
    truth: { positions: Float64Array.from(tri), uvs: Float64Array.from(triUv), materials: Int32Array.from(triMaterial), triangles: triMaterial.length },
    materials: truthMaterials,
    lights: [
      { kind: 'point', position: [0, 2.7, 0], intensity: 18, color: [1, 0.92, 0.8] },
      { kind: 'point', position: [-3.2, 1.5, 2.4], intensity: 6, color: [0.9, 0.95, 1] },
    ],
    // The grid reaches the shell: GridLookup.sample returns zero outside the bounds, so a floor, wall or ceiling
    // outside the grid would reflect no bounced light. The inset of 1e-4 m keeps every probe off the shell, where the
    // reference traces differently, and stays below the gather's lift (1e-3 of the smallest spacing, about 3.7e-4 m
    // here), so a hit on the shell gathers from inside the grid. furnished.ts checks both.
    grid: { bounds: { min: [-3.9999, 0.0001, -2.9999], max: [3.9999, 2.9999, 2.9999] }, size: [15, 9, 15], maxRayDistance: 12 },
    vertices,
  };
}

/** Mean linear colour of a whole texture: what a careful hand picks for a box. */
export function meanColor(image: TexturePixels): [number, number, number] {
  const lin = (b: number) => { const c = b / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  let r = 0, g = 0, b = 0;
  const n = image.width * image.height;
  for (let i = 0; i < n; i++) { r += lin(image.data[i * 4]); g += lin(image.data[i * 4 + 1]); b += lin(image.data[i * 4 + 2]); }
  return [r / n, g / n, b / n];
}

/**
 * The hand-made stand-in of today: ten boxes, the room shell and the four largest pieces, coloured with the mean of
 * the texture each one shows (and the palette cell of the painted ones).
 */
export function tenBoxes(room: FurnishedRoom): DiffuseGiMesh[] {
  const [parquet, wallpaper, fabric, palette] = room.textures.map(meanColor);
  const cellColor = (column: number, row: number): [number, number, number] => {
    const lin = (b: number) => { const c = b / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const o = ((row * 128 + 64) * TEXTURE_SIZE + column * 128 + 64) * 4, d = room.textures[3].data;
    return [lin(d[o]), lin(d[o + 1]), lin(d[o + 2])];
  };
  void palette;
  const boxMesh = (lo: number[], hi: number[], albedo: readonly number[]): DiffuseGiMesh => {
    const part = new Part();
    part.box(0, lo, hi);
    return { positions: part.positions, indices: part.byMaterial.get(0)!, albedo: [albedo[0], albedo[1], albedo[2]] };
  };
  return [
    boxMesh([-4.2, -0.2, -3.2], [4.2, 0, 3.2], parquet),
    boxMesh([-4.2, 3, -3.2], [4.2, 3.2, 3.2], [0.82, 0.82, 0.8]),
    boxMesh([-4.2, 0, -3.2], [4.2, 3, -3], wallpaper),
    boxMesh([-4.2, 0, 3], [4.2, 3, 3.2], wallpaper),
    boxMesh([-4.2, 0, -3], [-4, 3, 3], wallpaper),
    boxMesh([4, 0, -3], [4.2, 3, 3], wallpaper),
    boxMesh([-3.65, 0, -2.45], [-1.55, 0.6, -0.75], fabric),
    boxMesh([0.5, 0, 1.85], [3.1, 0.95, 2.75], fabric),
    boxMesh([0.4, 0, -1.1], [2.0, 0.77, -0.1], cellColor(3, 1)),
    boxMesh([-3.9, 0, 1.0], [-3.3, 2.2, 2.2], cellColor(4, 0)),
  ];
}
