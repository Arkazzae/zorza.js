// The quality suite's clearcoat-over-glass fixture (bench/quality/models.ts COAT_GLASS_CASES): one deterministic GLB,
// written by the suite next to the packs and loaded as it is by every engine. A grid of glass spheres in front of a
// checkered wall, so the light the glass lets through has a pattern the coat's Fresnel visibly dims.
//
// Columns sweep the coat (KHR_materials_clearcoat), rows the glass beneath it (KHR_materials_transmission, _ior and
// _volume): see COAT_COLUMNS and GLASS_ROWS. Column 0 has no coat, so each row carries its own uncoated control.
import { glbFromGltf } from '../quality/glb-from-gltf.ts';
import { box, builder, finish, grid, sphere } from '../shared/geometry.ts';
import type { MeshData } from '../shared/types.ts';

type Vec3 = [number, number, number];

/** Coat strength and roughness per column, left to right; null is the uncoated control. */
export const COAT_COLUMNS: readonly ({ factor: number; roughness: number } | null)[] = [
  null,
  { factor: 0.5, roughness: 0 },
  { factor: 1, roughness: 0 },
  { factor: 1, roughness: 0.25 },
  { factor: 1, roughness: 0.6 },
  { factor: 0.5, roughness: 0.6 },
];

/** The glass beneath, top row first: its roughness and whether it has a volume (thickness and attenuation). */
export const GLASS_ROWS: readonly { roughness: number; volume: boolean }[] = [
  { roughness: 0, volume: false },
  { roughness: 0, volume: true },
  { roughness: 0.35, volume: false },
  { roughness: 0.35, volume: true },
];

const RADIUS = 0.45;
const SPACING = 1.1;
/** The volume's thickness in mesh units (about the sphere's diameter) and its attenuation. */
const VOLUME = { thicknessFactor: 0.9, attenuationColor: [0.45, 0.78, 0.96] as Vec3, attenuationDistance: 1.2 };

const TRANSMISSION = 'KHR_materials_transmission';
const IOR = 'KHR_materials_ior';
const VOLUME_EXT = 'KHR_materials_volume';
const CLEARCOAT = 'KHR_materials_clearcoat';

function pbr(name: string, color: Vec3, roughness: number): any {
  return { name, pbrMetallicRoughness: { baseColorFactor: [...color, 1], roughnessFactor: roughness, metallicFactor: 0 } };
}

export function buildCoatGlassGlb(): Uint8Array {
  const buffers: Uint8Array[] = [];
  const bufferViews: { buffer: number; byteLength: number; target: number }[] = [];
  const accessors: object[] = [];
  const materials: any[] = [];
  const meshes: { name: string; primitives: object[] }[] = [];
  const nodes: { name: string; mesh: number; translation: Vec3 }[] = [];

  const accessor = (data: Float32Array | Uint16Array | Uint32Array, size: number, type: string, bounds?: { min: number[]; max: number[] }): number => {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    bufferViews.push({ buffer: buffers.length, byteLength: bytes.length, target: size === 1 ? 34963 : 34962 });
    buffers.push(bytes);
    const componentType = data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : 5125;
    return accessors.push({ bufferView: bufferViews.length - 1, componentType, count: data.length / size, type, ...bounds }) - 1;
  };
  const shape = (g: MeshData): { attributes: object; indices: number } => ({
    attributes: {
      POSITION: accessor(g.positions, 3, 'VEC3', { min: [...g.min], max: [...g.max] }),
      NORMAL: accessor(g.normals, 3, 'VEC3'),
      TEXCOORD_0: accessor(g.uvs, 2, 'VEC2'),
    },
    indices: accessor(g.indices, 1, 'SCALAR'),
  });
  const mesh = (material: any, geometry: ReturnType<typeof shape>): number => {
    const index = materials.push(material) - 1;
    return meshes.push({ name: material.name, primitives: [{ ...geometry, material: index }] }) - 1;
  };

  const columns = COAT_COLUMNS.length, rows = GLASS_ROWS.length;
  const width = columns * SPACING, height = rows * SPACING;
  // The wall: a thin slab behind the grid, and two interleaved tile meshes in front of it.
  const wall = builder();
  box(wall, width + 0.6, height + 0.6, 0.1);
  nodes.push({ name: 'wall', mesh: mesh(pbr('wall', [0.05, 0.05, 0.06], 0.9), shape(finish(wall, 'wall'))), translation: [0, 0, -1.6] });
  const tiles = [builder(), builder()];
  const tile = 0.3, across = Math.round((width + 0.6) / tile), down = Math.round((height + 0.6) / tile);
  for (let y = 0; y < down; y++) for (let x = 0; x < across; x++) {
    grid(tiles[(x + y) % 2], 1, 1, (u, v, out) => {
      out.p = [(x - (across - 1) / 2) * tile + (u - 0.5) * tile * 0.94, (y - (down - 1) / 2) * tile + (0.5 - v) * tile * 0.94, -1.54];
      out.n = [0, 0, 1];
    });
  }
  nodes.push({ name: 'warm tiles', mesh: mesh(pbr('warm tiles', [0.9, 0.45, 0.12], 0.8), shape(finish(tiles[0], 'warm tiles'))), translation: [0, 0, 0] });
  nodes.push({ name: 'cool tiles', mesh: mesh(pbr('cool tiles', [0.1, 0.3, 0.6], 0.8), shape(finish(tiles[1], 'cool tiles'))), translation: [0, 0, 0] });

  const ball = builder();
  sphere(ball, RADIUS, 48, 32);
  const geometry = shape(finish(ball, 'sphere'));
  for (const [r, row] of GLASS_ROWS.entries()) {
    for (const [c, coat] of COAT_COLUMNS.entries()) {
      const name = `glass r${row.roughness}${row.volume ? ' volume' : ''} ${coat ? `coat ${coat.factor} r${coat.roughness}` : 'no coat'}`;
      const material = pbr(name, [1, 1, 1], row.roughness);
      material.extensions = { [TRANSMISSION]: { transmissionFactor: 1 }, [IOR]: { ior: 1.5 } };
      if (row.volume) material.extensions[VOLUME_EXT] = { ...VOLUME, attenuationColor: [...VOLUME.attenuationColor] };
      if (coat) material.extensions[CLEARCOAT] = { clearcoatFactor: coat.factor, clearcoatRoughnessFactor: coat.roughness };
      nodes.push({ name, mesh: mesh(material, geometry), translation: [(c - (columns - 1) / 2) * SPACING, ((rows - 1) / 2 - r) * SPACING, 0] });
    }
  }

  const gltf = {
    asset: { version: '2.0', generator: 'Zorza.js quality suite, clearcoat over glass' },
    extensionsUsed: [TRANSMISSION, IOR, VOLUME_EXT, CLEARCOAT],
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews,
    buffers: buffers.map((bytes, index) => ({ uri: String(index), byteLength: bytes.length })),
  };
  return glbFromGltf(JSON.stringify(gltf), (uri) => buffers[Number(uri)]);
}
