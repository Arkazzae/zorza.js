import { buildMesh, type MaterialDesc, type SceneContent, type VolumeDesc } from '../../src/engine.ts';
import { box } from '../../src/asset/primitives.ts';

export type Workload = 'cloud' | 'smoke';
const EXTINCTION = 0.65;
const COLOR = [0.82, 0.87, 0.98] as const;
const SCRATCH_PADDING = 2;
export const OCCLUDER = { x: 1.4, y: -0.5, width: 0.8, height: 2.2, depth: 0.5 };

export function makeField(workload: Workload) {
  const smoke = workload === 'smoke';
  const n = smoke ? 32 : 52;
  const halfSize = smoke ? [4.1, 2.45, 2.4] as const : [5.1, 2.05, 2.8] as const;
  const position = smoke ? [0, 0, 0] as const : [0, 0.6, 0] as const;
  const fields = Array.from({ length: smoke ? 4 : 1 }, (_, phase) => {
    const data = new Uint8Array(n ** 3);
    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const u = (x + 0.5) * 2 / n - 1, v = (y + 0.5) * 2 / n - 1, w = (z + 0.5) * 2 / n - 1;
      const edge = Math.max(0, 1 - u ** 4 - v ** 4 - w ** 4);
      const folds = 0.53 + 0.2 * Math.sin(u * 18 + v * 13 + w * 4 + phase)
        + 0.18 * Math.sin(u * 8 - v * 21 - w * 7 - phase * 0.6);
      data[(z * n + y) * n + x] = Math.round(edge * folds * 255);
    }
    return data;
  });
  const volume: VolumeDesc = {
    halfSize, position, size: { width: n, height: n, depth: n },
    density: fields[0], medium: { scattering: [0, 0, 0], extinction: EXTINCTION, emission: COLOR.map(c => c * EXTINCTION) },
  };
  return { fields, n, halfSize, position, volume };
}

export type Field = ReturnType<typeof makeField>;

export function backdrop(workload: Workload): SceneContent {
  const wall = box(24, 16, 0.1);
  const occluder = box(OCCLUDER.width, OCCLUDER.height, OCCLUDER.depth);
  const feature = box(workload === 'cloud' ? 0.9 : 0.26, 1, 0.6);
  const statics = [{ mesh: 0, position: [0, 0, -6] as const, materials: [0] }];
  for (let y = 0; y < 5; y++) for (let x = 0; x < 11; x++) {
    statics.push({ mesh: 1, position: [x * 1.15 - 5.75, y * 1.14 - 2.4, -4] as const, materials: [1 + (x * 17 + y * 29) % 3] });
  }
  statics.push({ mesh: 2, position: [OCCLUDER.x, OCCLUDER.y, -OCCLUDER.depth * 0.5], materials: [1] });
  return {
    meshes: [wall, feature, occluder].map((mesh, i) => buildMesh({ ...mesh, name: String(i) })),
    materials: [
      { name: 'ground', unlit: true, baseColorFactor: [0.035, 0.05, 0.068, 1] },
      { name: 'slate', unlit: true, baseColorFactor: [0.06, 0.087, 0.095, 1] },
      { name: 'moss', unlit: true, baseColorFactor: [0.065, 0.12, 0.078, 1] },
      { name: 'tile', unlit: true, baseColorFactor: [0.11, 0.084, 0.071, 1] },
    ],
    statics,
  };
}

function alpha(mean: number, halfDepth: number): number {
  return 1 - Math.exp(-mean * EXTINCTION * halfDepth * 2);
}

function linearToByte(x: number): number {
  return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
}

const linearFromByte = Array.from({ length: 256 }, (_, byte) => {
  const srgb = byte / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
});

export function reference(field: Field, background: Uint8ClampedArray, width: number, height: number, cameraHeight: number, phase: number): Uint8ClampedArray {
  const { fields, n, halfSize, position } = field, data = fields[phase];
  const columns = new Float64Array(n * n), clipped = new Float64Array(n * n);
  // Clamped trilinear filtering integrates to an arithmetic average along a full density column.
  // Cloud and smoke grid depths are even. The occluder face at z = 0 splits the two central texels.
  for (let z = 0; z < n; z++) for (let i = 0; i < columns.length; i++) {
    const value = data[z * columns.length + i] / (255 * n);
    columns[i] += value;
    if (z >= n / 2) clipped[i] += value;
    if (z === n / 2 - 1) clipped[i] += value / 8;
    if (z === n / 2) clipped[i] -= value / 8;
  }
  const result = background.slice();
  const fit = (value: number): number => Math.min(n - 1, Math.max(0, value * n - 0.5));
  const cameraWidth = cameraHeight * width / height;
  for (let y = 0; y < height; y++) {
    const worldY = (0.5 - (y + 0.5) / height) * cameraHeight;
    const v = (worldY - position[1]) / (2 * halfSize[1]) + 0.5;
    if (v < 0 || v > 1) continue;
    const ty = fit(v), loY = Math.floor(ty), hiY = Math.ceil(ty), fy = ty - loY;
    for (let x = 0; x < width; x++) {
      const worldX = ((x + 0.5) / width - 0.5) * cameraWidth;
      const u = (worldX - position[0]) / (2 * halfSize[0]) + 0.5;
      if (u < 0 || u > 1) continue;
      const tx = fit(u), loX = Math.floor(tx), hiX = Math.ceil(tx), fx = tx - loX;
      const occluded = Math.abs(worldX - OCCLUDER.x) < OCCLUDER.width * 0.5 && Math.abs(worldY - OCCLUDER.y) < OCCLUDER.height * 0.5;
      const integral = occluded ? clipped : columns;
      const a = integral[loY * n + loX] * (1 - fx) + integral[loY * n + hiX] * fx;
      const b = integral[hiY * n + loX] * (1 - fx) + integral[hiY * n + hiX] * fx;
      const opacity = alpha(a * (1 - fy) + b * fy, halfSize[2]), p = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) result[p + c] = linearToByte(linearFromByte[background[p + c]] * (1 - opacity) + COLOR[c] * opacity);
    }
  }
  return result;
}

export function slices(content: SceneContent, field: Field, count: number) {
  const { fields, n, halfSize: [hx, hy, hz], position } = field;
  const padded = n + SCRATCH_PADDING, columns = Math.ceil(Math.sqrt(count));
  const atlasWidth = padded * columns, atlasHeight = padded * Math.ceil(count / columns);
  const originalCount = content.materials!.length;
  const materials: MaterialDesc[] = [...content.materials!];
  const textures = fields.map((data, phase) => {
    const image = new Uint8Array(atlasWidth * atlasHeight * 4);
    for (let slice = 0; slice < count; slice++) {
      const u = (slice % columns) * padded + 1, v = Math.floor(slice / columns) * padded + 1;
      const pz = Math.max(0, Math.min(n - 1, (slice + 0.5) * n / count - 0.5));
      const lo = Math.floor(pz), hi = Math.ceil(pz), f = pz - lo;
      for (let y = -1; y <= n; y++) for (let x = -1; x <= n; x++) {
        const xy = Math.min(n - 1, Math.max(0, y)) * n + Math.min(n - 1, Math.max(0, x));
        const density = (data[lo * n * n + xy] * (1 - f) + data[hi * n * n + xy] * f) / 255;
        const pixel = ((v + y) * atlasWidth + u + x) * 4;
        image.fill(255, pixel, pixel + 3);
        image[pixel + 3] = Math.round(255 * alpha(density, hz / count));
      }
      materials.push({
        name: `slice ${phase}/${slice}`, unlit: true, doubleSided: true, alphaMode: 'blend',
        baseColorFactor: [...COLOR, 1], baseColorTexture: phase,
        uvScaleOffset: [n / atlasWidth, n / atlasHeight, u / atlasWidth, v / atlasHeight],
      });
    }
    return { usage: 'baseColor' as const, mipmaps: false, image: { width: atlasWidth, height: atlasHeight, data: image } };
  });
  const mesh = buildMesh({ name: 'density slice', positions: [-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
  return { content: { ...content, meshes: [...content.meshes, mesh], materials, textures },
    mesh: content.meshes.length, originalCount,
    position: (i: number): [number, number, number] => [position[0], position[1], position[2] + ((i + 0.5) * 2 / count - 1) * hz] };
}
