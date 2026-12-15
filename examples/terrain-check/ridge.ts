// Original generated inputs for the public terrain and the optional bench/cluster-lod comparison.
// One metre per unit, +Y up, the camera looks toward -Z. Elevation is signed little-endian millimetres.
import { buildMesh, type MeshDesc, type SceneContent } from '../../src/engine.ts';

export const side = 96, textureSize = 512;
const step = 24 / side;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
function grain(x: number, z: number) {
  let h = Math.imul(x, 0x37476193) + Math.imul(z, 0x2142cb5b);
  h = Math.imul(h ^ h >>> 13, 0x5bd1e995);
  return ((h ^ h >>> 15) >>> 0) / 4294967296;
}

function noise(x: number, z: number) {
  const i = Math.floor(x), j = Math.floor(z);
  const a = x - i, b = z - j;
  const u = a * a * (3 - 2 * a), v = b * b * (3 - 2 * b);
  return (grain(i, j) * (1 - u) + grain(i + 1, j) * u) * (1 - v)
    + (grain(i, j + 1) * (1 - u) + grain(i + 1, j + 1) * u) * v - 0.5;
}

function height(x: number, z: number) {
  const channel = Math.abs(x - 1.8 * Math.sin(z * 0.6));
  const axis = z + 4 + 0.3 * x + 1.2 * noise(x * 0.4, z * 0.2);
  const crest = Math.max(0, 6 - 1.6 * Math.abs(axis) + 2.8 * noise(x * 0.33, z * 0.3));
  const crag = 0.8 * noise(x, z * 0.7) + 0.37 * noise(x * 2.7 + z, z * 2.2);
  return -0.28 + 0.11 * noise(x, z) + clamp((channel - 0.75) / 2.5) * (crest + crag + 1.2 + noise(x * 0.3, z * 0.2));
}

export function elevation() {
  const bytes = new Uint8Array((side + 1) ** 2 * 2), view = new DataView(bytes.buffer);
  for (let z = 0; z <= side; z++) for (let x = 0; x <= side; x++) {
    view.setInt16(2 * (z * (side + 1) + x), Math.round(height(x * step - 12, z * step - 12) * 1000), true);
  }
  return bytes;
}

export function ridge(bytes: Uint8Array) {
  if (bytes.length !== (side + 1) ** 2 * 2) throw Error('Wrong terrain sample count');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const y = (x: number, z: number) => view.getInt16(2 * (z * (side + 1) + x), true) / 1000;
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], tangents: number[] = [], indices: number[] = [];
  // Two charts sharing a position edge at x=0. The second chart wraps one repeat behind the first.
  const row = side / 2 + 1;
  for (let chart = 0; chart < 2; chart++) for (let z = 0; z <= side; z++) for (let i = 0; i < row; i++) {
    const x = chart * side / 2 + i, k = positions.length / 3;
    const dx = y(Math.max(x - 1, 0), z) - y(Math.min(side, x + 1), z);
    const dz = y(x, Math.max(z - 1, 0)) - y(x, Math.min(side, z + 1));
    const n = Math.hypot(dx, 2 * step, dz);
    positions.push(x * step - 12, y(x, z), z * step - 12);
    normals.push(dx / n, 2 * step / n, dz / n);
    // dP/du and a negative handedness for +V along +Z. This avoids tangent splits changing the index domain.
    const u = Math.hypot(2 * step, dx);
    tangents.push(2 * step / u, -dx / u, 0, -1);
    uvs.push(x / side - chart, z / side);
    if (i && z) indices.push(k - row - 1, k - 1, k, k - row - 1, k, k - row);
  }
  return { name: 'shale', positions: Float32Array.from(positions), normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs), tangents: Float32Array.from(tangents), indices: Uint32Array.from(indices), material: 0 };
}

// RGBA8 base colour in sRGB, row zero is v=0. The lower banks are darker where the water reaches them.
export function albedo() {
  const pixels = new Uint8ClampedArray(textureSize ** 2 * 4);
  for (let i = 0; i < pixels.length / 4; i++) {
    const x = (i % textureSize + 0.5) * 24 / textureSize - 12, z = (Math.floor(i / textureSize) + 0.5) * 24 / textureSize - 12;
    const h = height(x, z), fine = noise(x * 18, z * 18);
    const moss = clamp(1.7 - h + noise(x * 1.2, z * 1.2) + 0.6 * fine) * clamp(h * 4);
    const value = (0.73 + 0.25 * noise(x * 2 + z, z * 6) + 0.42 * fine) * (0.7 + 0.3 * clamp(4 * h));
    pixels.set([value * (169 - 69 * moss), value * (161 - 30 * moss), value * (149 - 79 * moss), 255], i * 4);
  }
  return new Uint8Array(pixels.buffer);
}

export function terrainContent(meshes: MeshDesc[], pixels: Uint8Array, pool: boolean, shadows: boolean): SceneContent {
  if (pixels.length !== textureSize ** 2 * 4) throw Error('Wrong albedo byte count');
  const water = buildMesh({ name: 'shallows', material: 3, indices: [0, 2, 1, 2, 0, 3],
    positions: [-5, 0, -12, 5, 0, -12, 5, 0, 12, -5, 0, 12] });
  return {
    meshes: pool ? [...meshes, water] : meshes,
    statics: pool ? [{ mesh: meshes.length }] : [],
    textures: [{ name: 'moss', usage: 'baseColor', image: { width: textureSize, height: textureSize, data: pixels } }],
    materials: [
      { name: 'shale', baseColorTexture: 0, roughnessFactor: 0.75 },
      { name: 'ochre', baseColorTexture: 0, baseColorFactor: [1, 0.73, 0.5, 1] },
      { name: 'slate', baseColorTexture: 0, baseColorFactor: [0.61, 0.78, 0.91, 1] },
      { name: 'pool', alphaMode: 'blend', baseColorFactor: [0.02, 0.27, 0.28, 0.42], roughnessFactor: 0.12 },
    ],
    lights: [
      { kind: 'directional', direction: [0.75, -0.65, -0.4], intensity: 3.2, castShadows: shadows },
      { kind: 'directional', direction: [-0.8, -0.35, 0.25], color: [0.6, 0.8, 1], intensity: 0.9 },
    ],
  };
}
