// Neighbouring road sections use the same world coordinates in every asset.
// Each asset can be activated by itself, including on an engine with
// immutable scene geometry, while all loaders read equivalent geometry.
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { glbFromGltf } from '../quality/glb-from-gltf.ts';
import { box, builder, finish } from '../shared/geometry.ts';
import { createRng } from '../shared/rng.ts';
import { STREAM_TILE_COUNT, STREAM_TILE_LENGTH, streamTileName } from '../shared/stream-scene.ts';

const PALETTE = [
  [0.028, 0.036, 0.048], // asphalt
  [0.14, 0.15, 0.17],   // sidewalks
  [0.49, 0.32, 0.06],   // markings
  [0.076, 0.24, 0.25],  // sea-green roofs
  [0.29, 0.10, 0.08],   // terracotta roofs
  [0.29, 0.21, 0.094], // ochre roofs
] as const;

export function makeStreamGlb(tile: number): Uint8Array {
  const groups = PALETTE.map(() => builder());

  function cuboid(material: number, x: number, y: number, z: number, w: number, h: number, depth: number): void {
    const mesh = groups[material];
    const start = mesh.pos.length;
    box(mesh, w, h, depth);
    for (let i = start; i < mesh.pos.length; i += 3) {
      mesh.pos[i] += x; mesh.pos[i + 1] += y; mesh.pos[i + 2] += z;
    }
  }

  for (let strip = tile - 2; strip <= tile + 2; strip++) {
    const start = strip * STREAM_TILE_LENGTH;
    const center = start + STREAM_TILE_LENGTH * 0.5;
    const random = createRng((strip + 64) * 0x9e3779b1);
    cuboid(0, 0, -0.15, center, 26, 0.24, STREAM_TILE_LENGTH);
    for (const side of [-1, 1]) {
      cuboid(1, side * 8.2, -0.02, center, 7.4, 0.14, STREAM_TILE_LENGTH);
      for (let row = 0; row < 8; row++) {
        const z = start + (row + 0.5) * 2;
        cuboid(2, side * 4.65, 0.075, z, 0.10, 0.046, 1.4);
        for (let col = 0; col < 4; col++) {
          const x = side * (5.8 + col * 1.57);
          const height = 0.45 + random() * 2.4;
          const material = 3 + Math.floor(random() * 3);
          cuboid(1, x, height * 0.5, z, 1.19, height, 1.55);
          cuboid(material, x, height + 0.03, z, 1.24, 0.12, 1.62);
          cuboid(material, x + side * 0.24, height + 0.16, z + 0.1, 0.27, 0.16, 0.42);
        }
      }
    }
  }

  const bytes: Uint8Array[] = [];
  const bufferViews: { buffer: number; byteLength: number; target: number }[] = [];
  const accessors: object[] = [];
  function accessor(data: Float32Array | Uint16Array | Uint32Array, size: number, bounds?: { min: number[]; max: number[] }): number {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    bufferViews.push({ buffer: bytes.length, byteLength: view.byteLength, target: size === 1 ? 34963 : 34962 });
    bytes.push(view);
    return accessors.push({
      bufferView: bytes.length - 1, count: data.length / size,
      componentType: data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : 5125,
      type: size === 1 ? 'SCALAR' : size === 2 ? 'VEC2' : 'VEC3', ...bounds,
    }) - 1;
  }

  const meshes = groups.map((group, material) => {
    const mesh = finish(group, `street-${material}`);
    return { name: mesh.name, primitives: [{
      attributes: {
        POSITION: accessor(mesh.positions, 3, { min: [...mesh.min], max: [...mesh.max] }),
        NORMAL: accessor(mesh.normals, 3),
        TEXCOORD_0: accessor(mesh.uvs, 2),
      },
      indices: accessor(mesh.indices, 1),
      material,
    }] };
  });
  const nodes = meshes.map((mesh, index) => ({ name: mesh.name, mesh: index }));
  const materials = PALETTE.map(color => ({
    emissiveFactor: color, pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 1], metallicFactor: 0, roughnessFactor: 1 },
  }));
  const gltf = {
    asset: { version: '2.0', generator: 'Zorza.js stream benchmark' },
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], meshes, nodes, materials,
    accessors, bufferViews, buffers: bytes.map((view, index) => ({ uri: String(index), byteLength: view.byteLength })),
  };
  return glbFromGltf(JSON.stringify(gltf), uri => bytes[Number(uri)]);
}

export async function prepareStreamData(dir: string, packers: readonly { directory: string; packer: string }[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  const groups: string[] = [];
  for (let i = 0; i < STREAM_TILE_COUNT; i++) {
    const name = streamTileName(i);
    const file = join(dir, name + '.glb');
    await writeFile(file, makeStreamGlb(i));
    groups.push('--group', name, file);
  }
  for (const { directory, packer } of packers) {
    await mkdir(directory, { recursive: true });
    const pack = spawnSync(process.execPath, [packer, '--out-dir', directory, ...groups], { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error(`stream pack failed:\n${pack.error?.message ?? pack.stderr}`);
  }
}
