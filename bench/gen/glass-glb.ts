// One deterministic GLB per scene variant. The reference loaders read it as
// is. The same geometry and materials go through the public packer.
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { glbFromGltf } from '../quality/glb-from-gltf.ts';
import { box, builder, finish, grid, sphere } from '../shared/geometry.ts';
import { GLASS_COUNTS, GLASS_MATERIAL_MODES } from '../shared/glass-scene.ts';
import type { MeshData } from '../shared/types.ts';

type Vec3 = [number, number, number];
type AccessorData = Float32Array | Uint16Array | Uint32Array;
type EncodeMask = (image: { width: number; height: number; rgba: Uint8Array }) => Uint8Array;
interface Material {
  name: string;
  pbrMetallicRoughness: { baseColorFactor: [number, number, number, number]; roughnessFactor: number; metallicFactor: number; baseColorTexture?: { index: number } };
  extensions?: Record<string, Record<string, number | Vec3>>;
  alphaMode?: 'MASK';
  alphaCutoff?: number;
}

const TRANSMISSION = 'KHR_materials_transmission';
const IOR = 'KHR_materials_ior';
const VOLUME = 'KHR_materials_volume';

function pbr(name: string, color: Vec3, roughness: number): Material {
  return { name, pbrMetallicRoughness: { baseColorFactor: [...color, 1], roughnessFactor: roughness, metallicFactor: 0 } };
}

function glassMaterial(name: string, color: Vec3, roughness: number, glass: boolean, thickness = 0): Material {
  const material = pbr(name, color, roughness);
  if (glass) {
    material.extensions = { [TRANSMISSION]: { transmissionFactor: 1 }, [IOR]: { ior: 1.5 } };
    if (thickness > 0) material.extensions[VOLUME] = { thicknessFactor: thickness, attenuationColor: [0.55, 0.86, 0.98], attenuationDistance: 1.5 };
  }
  return material;
}

function maskTexture(encode: EncodeMask): Uint8Array {
  const width = 32, height = 32;
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if ((x % 16 >= 8) === (y % 16 >= 8)) rgba[(y * width + x) * 4 + 3] = 0;
  }
  return encode({ width, height, rgba });
}

function cuboid(name: string, x: number, y: number, z: number): MeshData {
  const b = builder();
  box(b, x, y, z);
  return finish(b, name);
}

export function buildGlassAssets(count: (typeof GLASS_COUNTS)[number], glass: boolean, encodeMask: EncodeMask): { full: Uint8Array; room: Uint8Array; objects: Uint8Array } {
  const buffers: Uint8Array[] = [];
  const bufferViews: { buffer: number; byteLength: number; target: number }[] = [];
  const accessors: object[] = [];
  const materials: Material[] = [];
  const meshes: { name: string; primitives: object[] }[] = [];
  const nodes: { name: string; mesh: number; translation: Vec3 }[] = [];

  function accessor(data: AccessorData, size: number, type: string, bounds?: { min: number[]; max: number[] }): number {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    bufferViews.push({ buffer: buffers.length, byteLength: bytes.length, target: size === 1 ? 34963 : 34962 });
    buffers.push(bytes);
    const componentType = data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : 5125;
    return accessors.push({ bufferView: bufferViews.length - 1, componentType, count: data.length / size, type, ...bounds }) - 1;
  }
  function shape(geometry: MeshData): { attributes: object; indices: number } {
    return {
      attributes: {
        POSITION: accessor(geometry.positions, 3, 'VEC3', { min: [...geometry.min], max: [...geometry.max] }),
        NORMAL: accessor(geometry.normals, 3, 'VEC3'),
        TEXCOORD_0: accessor(geometry.uvs, 2, 'VEC2'),
      },
      indices: accessor(geometry.indices, 1, 'SCALAR'),
    };
  }
  function mesh(material: Material, geometry: ReturnType<typeof shape>): number {
    const index = materials.push(material) - 1;
    return meshes.push({ name: material.name, primitives: [{ ...geometry, material: index }] }) - 1;
  }
  function place(meshIndex: number, name: string, translation: Vec3): void {
    nodes.push({ name, mesh: meshIndex, translation });
  }

  const room = pbr('room', [0.26, 0.28, 0.31], 0.96);
  place(mesh(room, shape(cuboid('back wall', 32, 17, 0.3))), 'back wall', [0, 5.6, -2.35]);
  place(mesh(pbr('floor', [0.15, 0.16, 0.17], 0.82), shape(cuboid('floor', 24, 0.25, 16))), 'floor', [0, -0.65, 0.2]);
  const tiles = [builder(), builder()];
  // Two backdrop meshes keep the geometry and draw workload the same for all adapters.
  for (let y = 0; y < 16; y++) for (let x = 0; x < 20; x++) {
    grid(tiles[(x + y) % 2], 1, 1, (u, v, out) => {
      out.p = [(x - 9.5) * 0.7 + (u - 0.5) * 0.66, (y - 7.5) * 0.7 + 5.3 + (0.5 - v) * 0.66, -2.16];
      out.n = [0, 0, 1];
    });
  }
  place(mesh(pbr('warm tiles', [0.85, 0.42, 0.16], 0.85), shape(finish(tiles[0], 'warm tiles'))), 'warm tiles', [0, 0, 0]);
  place(mesh(pbr('cool tiles', [0.12, 0.28, 0.53], 0.8), shape(finish(tiles[1], 'cool tiles'))), 'cool tiles', [0, 0, 0]);
  const firstObject = nodes.length;

  const volumeBuilder = builder();
  sphere(volumeBuilder, 0.53, 32, 20);
  const volume = shape(finish(volumeBuilder, 'sphere'));
  const clear = mesh(glassMaterial('attenuating sphere', [1, 0.99, 0.97], 0, glass, 1.0), volume);
  if (count === 1) {
    place(clear, 'glass-0', [0, 5.3, 0]);
  } else {
    const pane = shape(cuboid('pane', 1.02, 1.02, 0.045));
    const thin = mesh(glassMaterial('thin pane', [0.88, 0.97, 1], 0, glass), pane);
    const mask = glassMaterial('masked pane', [0.95, 1, 0.88], 0, glass);
    if (glass) {
      mask.alphaMode = 'MASK';
      mask.alphaCutoff = 0.5;
      mask.pbrMetallicRoughness.baseColorTexture = { index: 0 };
    }
    const masked = mesh(mask, pane);
    const rough = Array.from({ length: 16 }, (_, i) =>
      mesh(glassMaterial(`rough sphere ${i + 1}`, [1, 0.99, 0.97], 0.3 + i / 30, glass, 1.0), volume));
    for (let i = 0; i < count; i++) {
      const meshIndex = i < 16 ? thin : i < 32 ? clear : i < 48 ? rough[i - 32] : masked;
      place(meshIndex, `glass-${i}`, [((i % 8) - 3.5) * 1.35, (Math.floor(i / 8) - 3.5) * 1.34 + 5.3, 0]);
    }
  }

  const hasMask = glass && count === 64;
  const gltf = {
    asset: { version: '2.0', generator: 'Zorza.js glass benchmark' },
    scene: 0, nodes, meshes, materials, accessors, bufferViews,
    buffers: buffers.map((bytes, index) => ({ uri: String(index), byteLength: bytes.length })),
    ...(glass ? { extensionsUsed: [TRANSMISSION, IOR, VOLUME] } : {}),
    ...(hasMask ? { images: [{ uri: 'mask.png' }], textures: [{ source: 0 }] } : {}),
  };
  const ids = nodes.map((_, i) => i);
  const image = hasMask ? maskTexture(encodeMask) : new Uint8Array(0);
  const encode = (roots: number[]): Uint8Array => glbFromGltf(
    JSON.stringify({ ...gltf, scenes: [{ nodes: roots }] }), uri => uri === 'mask.png' ? image : buffers[Number(uri)]);
  return { full: encode(ids), room: encode(ids.slice(0, firstObject)), objects: encode(ids.slice(firstObject)) };
}

export async function prepareGlassData(dir: string, packer: string, encodeMask: EncodeMask): Promise<void> {
  await mkdir(dir, { recursive: true });
  const args = [packer, '--out-dir', dir];
  for (const count of GLASS_COUNTS) for (const material of GLASS_MATERIAL_MODES) {
    const name = `${material}-${count}`;
    const parts = [join(dir, `${name}-room.glb`), join(dir, `${name}-objects.glb`)];
    const assets = buildGlassAssets(count, material === 'glass', encodeMask);
    await Promise.all([
      writeFile(join(dir, `${name}.glb`), assets.full),
      writeFile(parts[0], assets.room),
      writeFile(parts[1], assets.objects),
    ]);
    // Keep room geometry eligible for ordinary static bundles even when the objects are glass.
    args.push('--group', name, ...parts);
  }
  const pack = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (pack.status !== 0) throw new Error(`glass pack failed:\n${pack.error?.message ?? pack.stderr}`);
}
