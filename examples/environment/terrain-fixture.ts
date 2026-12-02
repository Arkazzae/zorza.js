// Inputs shared by the Zorza and three.js terrain comparison.
import { normalMapFromHeight, type EnvironmentImage, type TexturePixels } from '../../src/index.ts';
import { environmentFixture } from './fixture.ts';
import { halfToNumber } from './half-float.ts';

export const EYE = [0, 5, 7] as const;
export const TARGET = [0, 0, -1] as const;
export const FOV = Math.PI * 40 / 180;
export const NEAR = 0.1;
export const EXPOSURE = 0.96 / 0.6;
export const ENV_INTENSITY = 0.6;
export const HEMISPHERE = { sky: 0xd8f0ff, ground: 0x3f612b, intensity: 0.68 } as const;
export const FOG_COLOR = [205 / 255, 230 / 255, 245 / 255] as const;
export const TILE_SIZE = 2.2;

export const TERRAIN_CASES = ['hdr', 'hemisphere', 'normal', 'height', 'fog', 'full-fog'] as const;
export type TerrainCase = typeof TERRAIN_CASES[number];
export const TERRAIN_PROBES = [
  { name: 'grass-near', material: 0, x: -1.65, z: 2 },
  { name: 'soil-near', material: 1, x: 1.65, z: 2 },
  { name: 'grass-far', material: 0, x: -3.65, z: -8 },
  { name: 'soil-far', material: 1, x: 3.65, z: -8 },
] as const;

const HALF = TILE_SIZE / 2;
export const TILE = {
  positions: new Float32Array([-HALF, 0, HALF, HALF, 0, HALF, HALF, 0, -HALF, -HALF, 0, -HALF]),
  normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
  uvs: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]),
  indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
};

const HEIGHT_SIZE = 256;
const NORMAL_GAIN = 4;

export function caseFrom(params: URLSearchParams): TerrainCase {
  const name = params.get('case') ?? 'hdr';
  const result = TERRAIN_CASES.find(value => value === name);
  if (result === undefined) throw new Error(`Unknown terrain case ${name}`);
  return result;
}

export function fogDensity(name: TerrainCase): number {
  return name === 'fog' ? 0.04 : name === 'full-fog' ? 2 : 0;
}

export async function terrainEnvironment(params: URLSearchParams): Promise<EnvironmentImage> {
  if (!params.has('panorama')) return environmentFixture(params.get('hdr') === 'constant');
  const [meta, raw] = await Promise.all(['panorama.json', 'panorama.rgbf'].map(name => fetchTerrainAsset(name)));
  const { width, height } = await meta.json();
  const data = new Float32Array(await raw.arrayBuffer());
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length !== width * height * 3) {
    throw new Error('Invalid terrain panorama');
  }
  return { width, height, data };
}

async function fetchTerrainAsset(name: string): Promise<Response> {
  const response = await fetch(new URL(`terrain-assets/${name}`, location.href));
  if (!response.ok) throw new Error(`Terrain asset ${name} returned HTTP ${response.status}`);
  return response;
}

interface TerrainMaterial {
  readonly name: string;
  readonly albedo: TexturePixels;
  readonly height: TexturePixels;
  readonly normal: TexturePixels;
  readonly bumpScale: number;
  readonly normalScale: number;
}

function paintTile(ctx: OffscreenCanvasRenderingContext2D, color: readonly [number, number, number]): void {
  const size = ctx.canvas.width, image = ctx.createImageData(size, size);
  for (let y = 0, i = 0; y < size; y++) {
    for (let x = 0; x < size; x++, i += 4) {
      const u = x * 2 * Math.PI / size, v = y * 2 * Math.PI / size;
      // Tileable colour and relief at several spatial frequencies.
      const grain = 12 * Math.sin(3 * u + Math.sin(7 * v)) + 8 * Math.cos(11 * v - 5 * u) + 4 * Math.sin(29 * u + 17 * v);
      image.data[i] = color[0] + grain;
      image.data[i + 1] = color[1] + grain;
      image.data[i + 2] = color[2] + grain;
      image.data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
}

async function loadMaterial(
  name: string, customTextures: boolean, color: readonly [number, number, number], bumpScale: number, metresPerPixel: number,
): Promise<TerrainMaterial> {
  const bitmap = customTextures ? await createImageBitmap(await (await fetchTerrainAsset(`${name}.webp`)).blob()) : null;
  const albedoCanvas = new OffscreenCanvas(bitmap?.width ?? HEIGHT_SIZE, bitmap?.height ?? HEIGHT_SIZE);
  const albedoCtx = albedoCanvas.getContext('2d', { willReadFrequently: true })!;
  if (bitmap) {
    albedoCtx.drawImage(bitmap, 0, 0);
    bitmap.close();
  } else {
    paintTile(albedoCtx, color);
  }
  const albedo = albedoCtx.getImageData(0, 0, albedoCanvas.width, albedoCanvas.height);
  const heightCanvas = new OffscreenCanvas(HEIGHT_SIZE, HEIGHT_SIZE);
  const heightCtx = heightCanvas.getContext('2d', { willReadFrequently: true })!;
  heightCtx.drawImage(albedoCanvas, 0, 0, HEIGHT_SIZE, HEIGHT_SIZE);
  const height = heightCtx.getImageData(0, 0, HEIGHT_SIZE, HEIGHT_SIZE);
  for (let i = 0; i < height.data.length; i += 4) {
    const level = 0.2126 * height.data[i] + 0.7152 * height.data[i + 1] + 0.0722 * height.data[i + 2];
    height.data[i] = height.data[i + 1] = height.data[i + 2] = level;
  }
  const normal = normalMapFromHeight(height, { strength: NORMAL_GAIN / HEIGHT_SIZE });
  // Match the bump strength at the camera's focus plane.
  const normalScale = bumpScale * metresPerPixel * HEIGHT_SIZE / (TILE_SIZE * NORMAL_GAIN);
  return { name, albedo, height, normal, bumpScale, normalScale };
}

export function terrainMaterials(customTextures: boolean, viewportHeight: number): Promise<TerrainMaterial[]> {
  const focusDepth = Math.hypot(EYE[1] - TARGET[1], EYE[2] - TARGET[2]);
  const metresPerPixel = 2 * focusDepth * Math.tan(FOV / 2) / viewportHeight;
  return Promise.all([
    loadMaterial('grass', customTextures, [95, 140, 62], 0.02, metresPerPixel),
    loadMaterial('soil', customTextures, [129, 89, 61], 0.035, metresPerPixel),
  ]);
}

/** Pairs of pixel coordinates at the same world positions in both captures, away from antialiased edges. */
export function terrainSamples(width: number, height: number) {
  const length = Math.hypot(EYE[1] - TARGET[1], EYE[2] - TARGET[2]);
  const tiltY = (EYE[1] - TARGET[1]) / length, tiltZ = (EYE[2] - TARGET[2]) / length;
  const focal = height / (2 * Math.tan(FOV / 2));
  return TERRAIN_PROBES.map(probe => {
    const coordinates: [number, number][] = [];
    for (let row = 0; row < 20; row++) {
      for (let col = 0; col < 20; col++) {
        const x = probe.x + TILE_SIZE * ((col + 0.5) / 20 - 0.5) * 0.65;
        const z = probe.z + TILE_SIZE * ((row + 0.5) / 20 - 0.5) * 0.65;
        const depth = EYE[1] * tiltY + (EYE[2] - z) * tiltZ;
        const up = -EYE[1] * tiltZ + (EYE[2] - z) * tiltY;
        coordinates.push([Math.floor(width / 2 + focal * x / depth), Math.floor(height / 2 - focal * up / depth)]);
      }
    }
    return { name: probe.name, coordinates };
  });
}

export function sampleLinear(pixels: Uint16Array, width: number, height: number, stride: number, bottomUp: boolean) {
  return Object.fromEntries(terrainSamples(width, height).map(({ name, coordinates }) => [name, coordinates.flatMap(([x, y]) => {
    const offset = (bottomUp ? height - 1 - y : y) * stride + x * 4;
    return [halfToNumber(pixels[offset]), halfToNumber(pixels[offset + 1]), halfToNumber(pixels[offset + 2])];
  })]));
}
