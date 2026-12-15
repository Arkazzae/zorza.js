// Standalone experiment, outside the asset pack. ZGIB v2 uses little-endian numeric fields and a SHA-256 trailer.
// The loader and source fingerprint also work in a browser on a secure origin.
import { createDiffuseGi, type DiffuseGiGrid, type DiffuseGiOptions, type DiffuseGiVec3 } from '../../src/gi/index.ts';
import { packIrradianceGrid } from '../../src/render/irradiance-grid.ts';

// Per probe: 18 irradiance, 12 visibility and 3 offset floats. Header flag bit 0: the field holds the sky.
const MAGIC = 0x4249475a, VERSION = 2, HEADER = 84, HASH = 32, PROBE_BYTES = 33 * 4, SKY = 1;
const sha = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** Hash input values in a fixed order independent of object key order. Preserve signed zero and
 * the exact double positions traced at authored endpoints. Bump VERSION for a change in transport or layout. */
export async function sourceFingerprint(source: DiffuseGiOptions): Promise<string> {
  const values = [VERSION, source.maxRayDistance, source.raysPerProbe ?? 64, source.bounces ?? 0];
  const vector = (x: ArrayLike<number>) => {
    values.push(x.length);
    for (let i = 0; i < x.length; i++) values.push(x[i]);
  };
  vector(source.bounds.min); vector(source.bounds.max); vector(source.size);
  values.push(source.meshes.length);
  for (const mesh of source.meshes) {
    vector(mesh.positions); vector(mesh.indices); vector(mesh.albedo); vector(mesh.emission ?? [0, 0, 0]);
    vector(mesh.position ?? [0, 0, 0]); vector(mesh.rotation ?? [0, 0, 0, 1]);
    // Float32 positions enable the producer's rounded coplanarity check even for identical numeric values.
    values.push(mesh.doubleSided ? 1 : 0, Object.prototype.toString.call(mesh.positions) === '[object Float32Array]' ? 1 : 0);
  }
  values.push(source.sky === undefined ? 0 : 1);
  if (source.sky !== undefined) vector(source.sky);
  values.push(source.lights.length);
  for (const light of source.lights) {
    vector(light.color ?? [1, 1, 1]);
    values.push(light.intensity, light.kind === 'point' ? 1 : 0);
    if (light.kind === 'point') { vector(light.position); values.push(light.range ?? Infinity); }
    else vector(light.direction);
  }
  const bytes = new Uint8Array(values.length * 8), view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat64(i * 8, values[i], true);
  return hex(await sha(bytes));
}

/** Bake the same input we fingerprint. Snapshot geometry, lights and transforms before the first await. */
export async function bakeGrid(source: DiffuseGiOptions) {
  const producer = createDiffuseGi(source), fingerprint = sourceFingerprint(source);
  const grid = producer.bake();
  const payload = grid.irradiance.byteLength + grid.visibility.byteLength + grid.offsets!.byteLength;
  const bytes = new Uint8Array(HEADER + payload + HASH), view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint16(4, VERSION, true);
  view.setUint16(6, HEADER, true);
  bytes.set(grid.size, 8);
  bytes[11] = 6;
  view.setFloat32(12, grid.maxRayDistance, true);
  for (let axis = 0; axis < 3; axis++) {
    view.setFloat32(16 + axis * 4, grid.bounds.min[axis], true);
    view.setFloat32(28 + axis * 4, grid.bounds.max[axis], true);
  }
  view.setUint32(40, producer.raysPerProbe, true);
  view.setUint32(44, payload, true);
  view.setUint32(80, grid.includesSky ? SKY : 0, true);
  const sourceHash = await fingerprint;
  for (let i = 0; i < HASH; i++) bytes[48 + i] = parseInt(sourceHash.slice(i * 2, i * 2 + 2), 16);
  let offset = HEADER;
  for (const array of [grid.irradiance, grid.visibility, grid.offsets!]) {
    for (const v of array) { view.setFloat32(offset, v, true); offset += 4; }
  }
  bytes.set(await sha(bytes.subarray(0, offset)), offset);
  return { bytes, sourceHash };
}

/** Compare against a separately supplied source hash, e.g. a manifest generated from the current level. */
export async function readBake(input: Uint8Array, sourceHash: string): Promise<DiffuseGiGrid> {
  if (input.length < HEADER + HASH || input.length > HEADER + 4096 * PROBE_BYTES + HASH) throw new Error('GI bake size outside v2 limits');
  const bytes = new Uint8Array(input), view = new DataView(bytes.buffer);
  if (view.getUint32(0, true) !== MAGIC || view.getUint16(4, true) !== VERSION || view.getUint16(6, true) !== HEADER) {
    throw new Error('GI bake magic, version or header mismatch');
  }
  const size: DiffuseGiVec3 = [bytes[8], bytes[9], bytes[10]];
  const count = size[0] * size[1] * size[2], rays = view.getUint32(40, true);
  if (bytes[11] !== 6 || count > 4096 || size.some(n => n < 2 || n > 32) || rays < 16 || rays > 1024) throw new Error('invalid GI bake grid or ray count');
  if (view.getUint32(44, true) !== count * PROBE_BYTES || bytes.length !== HEADER + count * PROBE_BYTES + HASH) throw new Error('GI bake payload length mismatch');
  const checksum = await sha(bytes.subarray(0, -HASH));
  if (!checksum.every((value, i) => value === bytes[bytes.length - HASH + i])) throw new Error('GI bake checksum mismatch');
  if (hex(bytes.subarray(48, 80)) !== sourceHash) throw new Error('stale GI bake: source fingerprint mismatch');
  const flags = view.getUint32(80, true);
  if ((flags & ~SKY) !== 0) throw new Error('unsupported GI bake flags');
  const triple = (i: number): DiffuseGiVec3 => [0, 4, 8].map(n => view.getFloat32(i + n, true)) as [number, number, number];
  const grid: DiffuseGiGrid = {
    size, bounds: { min: triple(16), max: triple(28) }, maxRayDistance: view.getFloat32(12, true),
    irradiance: new Float32Array(count * 18), visibility: new Float32Array(count * 12), offsets: new Float32Array(count * 3),
    // Keyed only when set, as a producer's grid is.
    ...(flags & SKY ? { includesSky: true } : {}),
  };
  let offset = HEADER;
  for (const array of [grid.irradiance, grid.visibility, grid.offsets!]) {
    for (let i = 0; i < array.length; i++) { array[i] = view.getFloat32(offset, true); offset += 4; }
  }
  // Validate physical values and normalized moments against the exact runtime contract.
  packIrradianceGrid(grid);
  return grid;
}
