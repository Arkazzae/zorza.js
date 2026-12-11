import { box, buildMesh } from 'zorzajs/geometry';
import type { SceneContent, SceneOptions } from 'zorzajs';

const width = 288, height = 192, pixelsPerUnit = 48;
const samplesPerAxis = 48, halfWidth = 2.4, halfHeight = 1.65;
const extinction = 0.8;
const source = [0.62, 0.30, 0.13] as const;
const attenuation = [0.24, 0.43, 0.65] as const;
const backdrop = [[0.08, 0.16, 0.33], [0.78, 0.54, 0.19]] as const;
const roughness = 0.4, ior = 1.5, stripeWidth = 8;
const frontOfPane = 0.01;
const display = (x: number) => 255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
const lateral = (x: number) => 0.5 + 0.1 * x / halfWidth;

function mesh(name: string, w: number, h: number, d: number) {
  const shape = box(w, h, d);
  return buildMesh({ name, positions: shape.positions, indices: shape.indices, normals: shape.normals });
}

export function spatialGlass(depthGradient: number, rough: boolean, noPane = false): { content: SceneContent; options: SceneOptions } {
  const density = new Uint8Array(samplesPerAxis ** 3);
  for (let z = 0; z < samplesPerAxis; z++) {
    const worldZ = (z + 0.5) * 2 / samplesPerAxis - 1;
    for (let y = 0; y < samplesPerAxis; y++) for (let x = 0; x < samplesPerAxis; x++) {
      const worldX = halfWidth * ((x + 0.5) * 2 / samplesPerAxis - 1);
      density[x + samplesPerAxis * (y + samplesPerAxis * z)] = Math.round(255 * (lateral(worldX) + depthGradient * worldZ));
    }
  }
  const statics: NonNullable<SceneContent['statics']>[number][] = [];
  for (let i = 0; i < width / stripeWidth; i++) {
    statics.push({ mesh: 1, position: [((i + 0.5) * stripeWidth - width / 2) / pixelsPerUnit, 0, -4], materials: [i % 2 + 1] });
  }
  if (!noPane) statics.push({ mesh: 0, position: [0, 0, 0], materials: [0] });
  return { content: {
    meshes: [mesh('two-metre pane', 2, 2, 0.02), mesh('vertical background stripe', stripeWidth / pixelsPerUnit, 8, 0.02)],
    materials: [
      { name: rough ? 'rough pane' : 'clear pane', roughnessFactor: rough ? roughness : 0, ior, specular: { factor: 0 },
        glass: { transmissionFactor: 1, thicknessFactor: 0.2, attenuationColor: attenuation, attenuationDistance: 0.2 } },
      ...backdrop.map(base => ({ name: 'background stripe', unlit: true, baseColorFactor: [...base, 1] })),
    ], statics,
  }, options: { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] }, volumes: [{
    size: { width: samplesPerAxis, height: samplesPerAxis, depth: samplesPerAxis }, halfSize: [halfWidth, halfHeight, 1], position: [0, 0, 0],
    density, glass: !noPane, medium: { scattering: [0, 0, 0], extinction, emission: source.map(c => c * extinction) },
  }] } };
}

function lerpRow(row: Float64Array, pixel: number): number {
  const x = Math.max(0, Math.min(row.length - 1, pixel)), i = Math.floor(x);
  return row[i] * (1 - (x - i)) + row[Math.min(i + 1, row.length - 1)] * (x - i);
}

/** For vertical stripes the 2D reconstruction kernel reduces to these five horizontal weights. */
function reducedMipRows(channel: number): Float64Array[] {
  const levels = [Float64Array.from({ length: width }, (_, x) => backdrop[Math.floor(x / stripeWidth) % 2][channel])];
  while (levels[levels.length - 1].length > 1) {
    const input = levels[levels.length - 1];
    const w = Math.max(1, input.length >> 1);
    const weights = [1 / 8, 1 / 4, 1 / 4, 1 / 4, 1 / 8];
    levels.push(Float64Array.from({ length: w }, (_, j) => {
      const centre = (j + 0.5) * input.length / w - 0.5;
      return weights.reduce((sum, weight, i) => sum + weight * lerpRow(input, centre + i - 2), 0);
    }));
  }
  return levels;
}
const mipRows = source.map((_, c) => reducedMipRows(c));
export const roughLod = Math.log2(width) * roughness * Math.min(1, 2 * ior - 2);

function reference(col: number, row: number, channel: number, gradient: number, rough: boolean, pane: boolean, approximate: boolean) {
  const x = (col + 0.5 - width / 2) / pixelsPerUnit;
  const y = (height / 2 - row - 0.5) / pixelsPerUnit;
  const levels = mipRows[channel];
  let color = levels[0][col];
  if (pane && Math.abs(x) < 1 && Math.abs(y) < 1 && rough) {
    const from = Math.floor(roughLod), fraction = roughLod - from;
    const at = (level: number) => lerpRow(levels[level], (col + 0.5) * levels[level].length / width - 0.5);
    color = at(from) * (1 - fraction) + at(from + 1) * fraction;
  }
  const densityDistance = (a: number, b: number) => lateral(x) * (b - a) + (approximate ? 0 : gradient * (b * b - a * a) / 2);
  const transport = (input: number, tau: number) => source[channel] + (input - source[channel]) * Math.exp(-extinction * tau);
  if (pane && Math.abs(x) < 1 && Math.abs(y) < 1) {
    const behind = transport(color, densityDistance(-1, frontOfPane));
    return display(transport(behind * attenuation[channel], densityDistance(frontOfPane, 1)));
  }
  return display(transport(color, densityDistance(-1, 1)));
}

export function spatialError(pixels: Uint8ClampedArray, x0: number, x1: number, gradient: number, rough: boolean,
  pane = true, approximate = false, forceClearReference = false) {
  let total = 0, max = 0;
  let count = 0;
  for (let row = 86; row < 106; row++) for (let col = x0; col < x1; col++) for (let c = 0; c < 3; c++) {
    const expected = reference(col, row, c, gradient, rough && !forceClearReference, pane, approximate);
    const error = Math.abs(pixels[(row * width + col) * 4 + c] - expected);
    total += error * error;
    max = Math.max(max, error);
    count++;
  }
  return { rmse: Math.sqrt(total / count), max, samples: count };
}

export function monitorMips(backend: 'webgpu' | 'webgl2', gl: WebGL2RenderingContext | null, draw: () => Uint8ClampedArray) {
  const levels: string[] = [];
  if (backend === 'webgpu') {
    const prototype = GPUCommandEncoder.prototype, begin = prototype.beginRenderPass;
    prototype.beginRenderPass = function (descriptor) {
      if (descriptor.label?.startsWith('glass mip ')) levels.push(descriptor.label);
      return begin.call(this, descriptor);
    };
    try { return { levels, image: draw() }; }
    finally { prototype.beginRenderPass = begin; }
  }
  if (!gl) throw new Error('Missing active WebGL 2 context');
  const viewport = gl.viewport;
  gl.viewport = function (x, y, w, h) {
    levels.push(`${w}x${h}`);
    viewport.call(this, x, y, w, h);
  };
  try { return { levels, image: draw() }; }
  finally { gl.viewport = viewport; }
}

export function observedMipChain(backend: 'webgpu' | 'webgl2', levels: string[]): boolean {
  const expected = mipRows[0].slice(1).map((_, i) => backend === 'webgpu' ? `glass mip ${i + 1}`
    : `${Math.max(1, width >> (i + 1))}x${Math.max(1, height >> (i + 1))}`);
  return levels.some((_, i) => expected.every((level, j) => levels[i + j] === level));
}
