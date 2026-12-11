// The render upload layout used by Cheetah Strike at 7202f094. The input is a
// renderer-owned R8 occupancy snapshot, with no simulation or game objects.
export const NX = 53, NY = 21, NZ = 53, VOX = 0.4;
export const size = { width: NX, height: NY, depth: NZ };
export const bytes = NX * NY * NZ;
const index = (x: number, y: number, z: number) => x + NX * (y + NY * z);
export const halfSize = [NX * VOX / 2, NY * VOX / 2, NZ * VOX / 2] as const;

export function gridCenter(x0: number, y0: number, z0: number): [number, number, number] {
  return [x0 - VOX / 2 + halfSize[0], y0 - VOX / 2 + halfSize[1], z0 - VOX / 2 + halfSize[2]];
}

export function smokeDensity(source: Uint8Array): Uint8Array {
  const xPass = new Float32Array(bytes), xyPass = new Float32Array(bytes), result = new Uint8Array(bytes);
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    const i = index(x, y, z);
    xPass[i] = ((x > 0 ? source[i - 1] : 0) + 2 * source[i] + (x < NX - 1 ? source[i + 1] : 0)) / 4;
  }
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    const i = index(x, y, z);
    xyPass[i] = ((y > 0 ? xPass[i - NX] : 0) + 2 * xPass[i] + (y < NY - 1 ? xPass[i + NX] : 0)) / 4;
  }
  const stride = NX * NY;
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    const i = index(x, y, z);
    result[i] = Math.round(((z > 0 ? xyPass[i - stride] : 0) + 2 * xyPass[i] + (z < NZ - 1 ? xyPass[i + stride] : 0)) / 4);
  }
  return result;
}

export function fixtureOccupancy(): Uint8Array {
  const source = new Uint8Array(bytes);
  for (let z = 17; z <= 34; z++) for (let y = 6; y <= 14; y++) for (let x = 14; x <= 39; x++) {
    source[index(x, y, z)] = x >= 36 || (y >= 12 && z < 22) ? 88 : 230;
  }
  return source;
}
