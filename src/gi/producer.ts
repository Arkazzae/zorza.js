import { fail } from '../core/assert.ts';
import { DIELECTRIC_F0, IRRADIANCE_GRID_MAX_PROBES as MAX_PROBES } from '../core/assert.ts';
import { DiffuseMesh, FLOAT32_LIMIT, hypotInto, vector } from './geometry.ts';
import { GridLookup } from './lookup.ts';
import { ProbeSchedule } from './schedule.ts';
import { crossesMeshBox, ProbeRayQuery, ProbeScene } from './trace/probe.ts';
import type { DynamicDiffuseGi, DynamicDiffuseGiOptions } from './types.ts';
import type { DiffuseGiCore, DiffuseGiShare } from './core.ts';
import type { DiffuseGi, DiffuseGiGrid, DiffuseGiLight, DiffuseGiOptions, DiffuseGiUpdate, DiffuseGiUpdateTarget, DiffuseGiVec3 } from './types.ts';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
// At most 2^18 = 262,144 triangles and three times as many vertices, counted as index and coordinate numbers.
export const MAX_INDICES = 786_432, MAX_COORDINATES = MAX_INDICES * 3;
export const MAX_MESHES = 64, MAX_LIGHTS = 32, MAX_RADIANCE = 3.402823466e38;
const WHITE: DiffuseGiVec3 = [1, 1, 1], BLACK: DiffuseGiVec3 = [0, 0, 0];
// Primary-hit cache codes: (triangle record << 8) | (mesh << 2) | rounded << 1 | front for a hit, or one of these.
const MISS = -1, STALE = -2;
// A bounce source keeps this many mantissa bits of each lobe: a relative step of 2^-8, so a stored value is within
// 0.2% of the field it stands for. A change that leaves every stored value of a probe the same does not reach its
// neighbours. Rounding is a pure function, so an incremental field and a fresh bake read the same sources.
const SOURCE_BITS = 8, SOURCE_ROUND = 1 << (22 - SOURCE_BITS), SOURCE_KEEP = ~((1 << (23 - SOURCE_BITS)) - 1);
// Below float32's largest value by more than half a step, so rounding never reaches infinity.
const SOURCE_MAX = 3e38;
// Poses kept per mesh for checking cached hits of probes solved before the mesh last moved. A probe solved more moves
// ago than this retraces all its rays.
const POSE_HISTORY = 16;
// A probe whose rays mostly reach back faces sits inside geometry. The producer moves it along its nearest back-face
// hit to MARGIN of the smallest probe spacing past that face, in steps of 1/254 of the spacing on each axis (what the
// packed record holds), and only by up to MOVE_LIMIT steps: 0.45 of a spacing. A probe it cannot move out stays inactive.
const MARGIN = 0.1, MOVE_STEPS = 254, MOVE_LIMIT = 114;

export interface Light {
  point: boolean;
  readonly axis: [number, number, number];
  inner: number;
  outer: number;
  /** Raw validated numbers, replayed before direction normalisation by workers. */
  readonly raw: Float64Array;
  readonly vector: [number, number, number];
  readonly color: [number, number, number];
  intensity: number;
  range: number;
  /** Instance and triangle record that blocked the last shadow ray toward this light, or −1 (ProbeRayQuery.blocked). */
  readonly blocker: Int32Array;
}

// Scratch for a directional light's length. setLight runs per frame for a moving light, and writeLight checks with
// inline comparisons against FLOAT32_LIMIT: see geometry.ts for what boxes doubles.
const unit = new Float64Array(4);

export function newLight(): Light {
  return { point: false, vector: [0, 0, 0], color: [0, 0, 0], intensity: 0, range: Infinity, blocker: new Int32Array([-1, -1]),
    axis: [0, 0, 0], inner: 1, outer: 1, raw: new Float64Array(14) };
}

export function cone(light: Light, lx: number, ly: number, lz: number): number {
  const d = -lx * light.axis[0] - ly * light.axis[1] - lz * light.axis[2];
  const t = Math.max(0, Math.min(1, (d - light.outer) / Math.max(1e-4, light.inner - light.outer)));
  return t * t;
}

export function writeLight(target: Light, input: DiffuseGiLight): void {
  const intensity = input.intensity;
  if (!(intensity >= 0 && intensity < FLOAT32_LIMIT)) fail('GI light intensity must be finite and nonnegative');
  const color = input.color ?? WHITE;
  if (color.length !== 3) fail('GI light color must have three components');
  const red = color[0], green = color[1], blue = color[2];
  if (!(red >= 0 && red < FLOAT32_LIMIT && green >= 0 && green < FLOAT32_LIMIT && blue >= 0 && blue < FLOAT32_LIMIT)) {
    fail('GI light color contains an invalid component');
  }

  const kind = input.kind, point = kind === 'point' || kind === 'spot';
  if (!point && kind !== 'directional') fail('GI light must be point, spot or directional');
  const limit = point ? input.range : undefined, range = limit ?? Infinity;
  if (limit !== undefined && !(range > 0 && range < FLOAT32_LIMIT)) {
    fail('GI point-light range must be finite and positive');
  }
  let ax = 0, ay = 0, az = 0, inner = 0, outer = 0, norm = 1;
  if (kind === 'spot') {
    const axis = input.direction;
    ax = axis[0]; ay = axis[1]; az = axis[2];
    unit[0] = ax; unit[1] = ay; unit[2] = az;
    hypotInto(unit, 3);
    norm = unit[3];
    inner = input.innerAngle; outer = input.outerAngle;
    if (axis.length !== 3 || !(norm > 0 && norm < FLOAT32_LIMIT) || !(0 <= inner && inner < outer && outer <= Math.PI / 2 && Math.cos(inner) > Math.cos(outer))) {
      fail('GI spot requires a nonzero direction and 0 <= innerAngle < outerAngle <= pi/2');
    }
  }
  const direction = point ? input.position : input.direction, label = point ? 'light position' : 'light direction';
  if (direction.length !== 3) fail(`GI ${label} must have three components`);
  let x = direction[0], y = direction[1], z = direction[2];
  if (!(x > -FLOAT32_LIMIT && x < FLOAT32_LIMIT && y > -FLOAT32_LIMIT && y < FLOAT32_LIMIT && z > -FLOAT32_LIMIT && z < FLOAT32_LIMIT)) {
    fail(`GI ${label} contains an invalid component`);
  }
  const rawX = x, rawY = y, rawZ = z;
  if (!point) {
    unit[0] = x; unit[1] = y; unit[2] = z;
    hypotInto(unit, 3);
    const length = unit[3];
    if (length === 0) fail('GI light direction must be nonzero');
    x = -x / length; y = -y / length; z = -z / length;
  }

  // Commit only after every input has been checked and copied to locals.
  target.point = point;
  target.axis[0] = ax / norm; target.axis[1] = ay / norm; target.axis[2] = az / norm;
  // The direct shaders square the saturated cosine ramp. Match writeSpotCone's minimum angular width.
  target.inner = Math.cos(outer ? Math.min(inner, outer - 1e-3) : inner);
  target.outer = Math.cos(outer);
  const raw = target.raw;
  raw[0] = kind === 'spot' ? 2 : point ? 0 : 1;
  raw[1] = rawX; raw[2] = rawY; raw[3] = rawZ; raw[4] = intensity;
  raw[5] = red; raw[6] = green; raw[7] = blue; raw[8] = limit ?? NaN;
  raw[9] = ax; raw[10] = ay; raw[11] = az; raw[12] = inner; raw[13] = outer;
  target.intensity = intensity;
  target.range = range;
  target.vector[0] = x; target.vector[1] = y; target.vector[2] = z;
  target.color[0] = red; target.color[1] = green; target.color[2] = blue;
}

export function checkMeshes(inputs: DiffuseGiOptions['meshes']): void {
  if (inputs.length > MAX_MESHES) fail('GI supports up to 64 bounce meshes');
  let indices = 0, coordinates = 0;
  for (const mesh of inputs) {
    const v = mesh.positions.length, i = mesh.indices.length;
    if (!Number.isSafeInteger(v) || !Number.isSafeInteger(i) || v < 9 || i < 3 || v % 3 || i % 3) {
      fail('GI mesh requires complete xyz vertices and indexed triangles');
    }
    // Both are whole multiples of 3 here, so these bound whole triangles and vertices.
    if ((indices += i) > MAX_INDICES || (coordinates += v) > MAX_COORDINATES) fail('GI scene exceeds the bounded triangle or vertex count');
  }
}

// Read setters into scratch first. A bad last component must leave both the old sky and the schedule intact.
export function readSky(out: Float64Array, input: ArrayLike<number>): number {
  const count = input.length;
  if (count !== 3 && count !== 18) fail('GI sky radiance must have three components or six RGB triplets');
  for (let i = 0; i < count; i++) {
    const v = input[i];
    if (typeof v !== 'number' || !(v >= 0 && v < FLOAT32_LIMIT)) fail('GI sky radiance contains an invalid component');
    out[i] = v;
  }
  return count;
}

function directions(rays: number): Float64Array {
  const values = new Float64Array(rays * 3);
  for (let i = 0; i < rays; i++) {
    const y = 1 - 2 * (i + 0.5) / rays, radial = Math.sqrt(1 - y * y), angle = i * GOLDEN_ANGLE;
    values[i * 3] = radial * Math.cos(angle); values[i * 3 + 1] = y; values[i * 3 + 2] = radial * Math.sin(angle);
  }
  return values;
}

/** Sample the authored endpoints exactly, before the receiver rounds its grid to float32. */
function probeCoordinates(min: number, max: number, count: number): Float64Array {
  const values = new Float64Array(count);
  values[0] = min;
  for (let i = 1; i < count - 1; i++) values[i] = min + i / (count - 1) * (max - min);
  values[count - 1] = max;
  return values;
}

/**
 * One bounce of engine-free diffuse transport over a bounded rigid scene.
 */
export function createDiffuseGi(options: DiffuseGiOptions): DiffuseGi {
  return createProducer(options, false);
}

/**
 * Spatial updates for a rigid one-bounce scene. Each update returns all ranges to copy to the receiver.
 */
export function createDynamicDiffuseGi(options: DynamicDiffuseGiOptions): DynamicDiffuseGi {
  return createProducer(options, true);
}

/**
 * The solver of a producer, which zorzajs/gi/worker and zorzajs/gi/pool drive probe by probe. Internal: not part of
 * the API. A `share` makes it the solver of one worker's probes, with a hit cache for those only.
 */
export function createDiffuseGiCore(options: DynamicDiffuseGiOptions, dynamic: boolean, share?: DiffuseGiShare): DiffuseGiCore {
  const core: Partial<DiffuseGiCore> = {};
  core.producer = createProducer(options, dynamic, core, share);
  return core as DiffuseGiCore;
}

function createProducer(options: DiffuseGiOptions, dynamic: false): DiffuseGi;
function createProducer(options: DynamicDiffuseGiOptions, dynamic: true): DynamicDiffuseGi;
function createProducer(options: DynamicDiffuseGiOptions, dynamic: boolean, core: Partial<DiffuseGiCore>, share?: DiffuseGiShare): DiffuseGi | DynamicDiffuseGi;
function createProducer(options: DynamicDiffuseGiOptions, dynamic: boolean, core?: Partial<DiffuseGiCore>, share?: DiffuseGiShare): DiffuseGi | DynamicDiffuseGi {
  const lower = vector(options.bounds.min, 'grid minimum'), upper = vector(options.bounds.max, 'grid maximum');
  const min = [Math.fround(lower[0]), Math.fround(lower[1]), Math.fround(lower[2])] as const;
  const max = [Math.fround(upper[0]), Math.fround(upper[1]), Math.fround(upper[2])] as const;
  const size = vector(options.size, 'grid size', 2, 32);
  if (!size.every(Number.isInteger) || min.some((lo, i) => {
    const inverse = Math.fround((size[i] - 1) / (max[i] - lo));
    return !(inverse > 0) || !Number.isFinite(inverse);
  })) fail('GI requires increasing float32 grid bounds and integral sizes of at least two');
  const [nx, ny, nz] = size, probes = nx * ny * nz, raysPerProbe = options.raysPerProbe ?? 64;
  if (probes > MAX_PROBES) fail(`GI supports up to ${MAX_PROBES} probes`);
  if (!Number.isInteger(raysPerProbe) || raysPerProbe < 16 || raysPerProbe > 1024) fail('GI rays per probe must be an integer from 16 to 1024');
  const maxRayDistance = Math.fround(options.maxRayDistance), inverseDistance = Math.fround(1 / maxRayDistance);
  if (!(inverseDistance > 0) || !Number.isFinite(inverseDistance)) fail('GI maximum ray distance must be finite and positive');
  checkMeshes(options.meshes);
  if (options.lights.length > MAX_LIGHTS) fail('GI supports up to 32 lights');
  const bounces = options.bounces ?? 0;
  if (!Number.isInteger(bounces) || bounces < 0 || bounces > 8) fail('GI bounces must be an integer from 0 to 8');
  // Radiance of a ray that leaves the scene. setSky writes it in place.
  const sky = new Float64Array(18), nextSky = new Float64Array(18);
  const initialSky = options.sky;
  let skySize = readSky(sky, initialSky ?? BLACK);
  const meshes = options.meshes.map(mesh => new DiffuseMesh(mesh));
  // The meshes' bottom trees and instances on the tracing core, in mesh order.
  const tracing = new ProbeScene(meshes, options.meshes);
  let replacement = dynamic ? newLight() : null;
  const lights = options.lights.map(input => {
    const light = newLight();
    writeLight(light, input);
    return light;
  });
  const offsets = new Float32Array(probes * 3);
  const grid: DiffuseGiGrid = {
    bounds: { min, max }, size, irradiance: new Float32Array(probes * 18), visibility: new Float32Array(probes * 12).fill(1), maxRayDistance,
    offsets,
    // Only a producer given a sky marks its grid, so a grid without one keeps the shape of a loaded bake.
    ...(initialSky === undefined ? {} : { includesSky: true }),
  };
  // Rounding a probe before tracing can move it across an opaque face. Keep the CPU trace at its authored
  // position, while the published bounds describe the float32 grid used by the receiver.
  const probeX = probeCoordinates(lower[0], upper[0], nx), probeY = probeCoordinates(lower[1], upper[1], ny);
  const probeZ = probeCoordinates(lower[2], upper[2], nz);
  const schedule = dynamic ? new ProbeSchedule(grid, options.stale ?? 'keep', bounces) : null;
  const rays = directions(raysPerProbe);
  const primary = new ProbeRayQuery(tracing, meshes.length), shadow = new ProbeRayQuery(tracing);
  const totals = new Float64Array(36);
  // Keep the RGB and normalized hit distance unboxed across the ray solve.
  const sample = new Float64Array(4);
  const bias = Math.min(maxRayDistance, 1) * 1e-6;
  const ray = new Float64Array(8), lightRay = new Float64Array(8);
  ray[6] = maxRayDistance;
  // A shadow ray starts in front of every face through its hit, on the side the probe sees the hit from, so every face
  // it crosses at a distance above 0 blocks it and no face through the hit can. A hit away from the probe starts off
  // its face by the lift and back along the primary ray, whose path to the hit crosses no face. A probe on a face sees
  // it at distance 0, and on an edge or corner it lies on several faces; that path has no length. A face whose plane
  // passes within `near` (a quarter of the lift) of the probe counts as one the probe lies on, whichever side a ray
  // meets it from, which takes in the faces that f32 records move a rounding off the probe. The hits on those faces
  // start along `away`: the sum of their distinct normals, scaled so that it lies the lift in front of each. The faces
  // are known once all the probe's rays are traced, so trace() holds the light of these hits (`waiting`) until then.
  const MAX_FACES = 8;
  // `near` in storage: a double in a closure's variable is boxed at each store.
  const faceNormals = new Float64Array(MAX_FACES * 3), face = new Float64Array(3), away = new Float64Array(3), near = new Float64Array(1);
  const waiting = new Int32Array(raysPerProbe);
  let faceCount = 0, waitCount = 0, collecting = false, held = false, lifting = false, lightsOn = false;
  // The sweep of the plain producer: generation 0 (the direct solve) of every probe, then each bounce generation.
  const cycle = (bounces + 1) * probes;
  let cursor = 0, remaining = cycle, rayCount = 0, baking = false, backfaces = 0;

  // Bounce layers, allocated only with bounces. Per probe: the direct lobes D (what bounces = 0 publishes), the last
  // generation's bounce lobes, and one source per earlier generation k, S_k = round(D + bounce_k) with S_0 = round(D).
  // Generation k gathers from S_k−1, and the grid publishes D + bounce_bounces. Every layer is a function of the
  // current scene alone, so an incremental field keeps the bits of a fresh bake with the same number of generations.
  const direct = new Float64Array(bounces ? probes * 18 : 0), bounced = new Float64Array(bounces ? probes * 18 : 0);
  const sources: Float32Array[] = [];
  for (let k = 0; k < bounces; k++) sources.push(new Float32Array(probes * 18));
  const lookup = bounces ? new GridLookup(grid) : null;
  // The hit point, shading and geometric normal of a gather, and its result. A gather reads the field a hair off the
  // surface. A point that still lies outside the grid by less than that lift is taken onto the bound: the published
  // bounds are float32 and may round inward, and a mesh's faces round as its pose places them, so a wall lying on a
  // bound would otherwise read nothing.
  const query = new Float64Array(9), gathered = new Float64Array(4);
  // Per probe, the offset of the origin its cached hits start from (zero at its lattice point), as published in
  // grid.offsets. The nearest back-face hit of the last trace (distance, direction) and the offset it asks for.
  const shift = new Float64Array(probes * 3), nearest = new Float64Array(4), target = new Float64Array(3);
  // The receiver's float32 inverse spacing, which the packed offset steps are counted in.
  const inverseSpacing = min.map((lo, a) => Math.fround((size[a] - 1) / Math.fround(max[a] - lo)));
  const margin = MARGIN / Math.max(...inverseSpacing);
  const lift = 1e-3 * Math.min((max[0] - min[0]) / (nx - 1), (max[1] - min[1]) / (ny - 1), (max[2] - min[2]) / (nz - 1));
  const rounding = new Float32Array(1), roundingBits = new Uint32Array(rounding.buffer);

  // Primary-hit cache, allocated once: 4 bytes per primary ray. A light change then re-runs only the lighting of each
  // cached hit, and a moved mesh retraces only the rays it can affect. Every cached hit that survives the checks below
  // is the hit an uncached trace of the current scene finds, so the grid keeps the bits of a fresh solve.
  const meshCount = meshes.length;
  const stride = share?.workers ?? 1;
  const cacheSlot = (probe: number): number => Math.floor(probe / stride);
  const hits = new Int32Array(Math.ceil(probes / stride) * raysPerProbe).fill(STALE);
  // Mutation epochs: a probe's solve epoch, a mesh's last move, and the epoch from which each kept pose applied.
  // Doubles count exactly to 2^53 mutations.
  let epoch = 0, version = 0, primed = false;
  const solvedAt = new Float64Array(probes).fill(-1), movedAt = new Float64Array(meshCount);
  // prime() keeps movedAt here, so the first update allocates nothing either.
  const movedBefore = new Float64Array(meshCount);
  const poses = new Float64Array(meshCount * POSE_HISTORY * 12), poseEpoch = new Float64Array(meshCount * POSE_HISTORY);
  const poseRotated = new Uint8Array(meshCount * POSE_HISTORY);
  const poseHead = new Int32Array(meshCount), poseCount = new Int32Array(meshCount).fill(1);
  // The meshes moved since the probe being solved was last solved, and their pose slots at that time.
  const movedMesh = new Int32Array(meshCount), movedSlot = new Int32Array(meshCount), bound = new Float64Array(1);
  for (let m = 0; m < meshCount; m++) storePose(m, 0);
  // Seed the schedule's scene box, which bounds shadow paths. Every probe is still pending, so nothing is re-queued.
  if (schedule) for (let m = 0; m < meshCount; m++) schedule.mesh(tracing.cacheBoxes[m], poses, m * POSE_HISTORY * 12);

  function storePose(m: number, slot: number): void {
    const mesh = meshes[m], o = (m * POSE_HISTORY + slot) * 12;
    for (let k = 0; k < 3; k++) poses[o + k] = mesh.position[k];
    for (let k = 0; k < 9; k++) poses[o + 3 + k] = mesh.rotation[k];
    poseRotated[m * POSE_HISTORY + slot] = mesh.rotated ? 1 : 0;
  }

  function samePose(m: number): boolean {
    const mesh = meshes[m], o = (m * POSE_HISTORY + poseHead[m]) * 12;
    if ((poseRotated[m * POSE_HISTORY + poseHead[m]] === 1) !== mesh.rotated) return false;
    for (let k = 0; k < 12; k++) {
      const value = k < 3 ? mesh.position[k] : mesh.rotation[k - 3], kept = poses[o + k];
      // Signed zeros differ in trace's arithmetic, so equal also means the same sign of zero.
      if (value !== kept || (value === 0 && 1 / value !== 1 / kept)) return false;
    }
    return true;
  }

  /** The slot of mesh m's pose at epoch `since`, or -1 when it is no longer kept. */
  function poseAt(m: number, since: number): number {
    let slot = poseHead[m];
    for (let k = 0; k < poseCount[m]; k++) {
      if (poseEpoch[m * POSE_HISTORY + slot] <= since) return slot;
      slot = (slot + POSE_HISTORY - 1) % POSE_HISTORY;
    }
    return -1;
  }

  /**
   * Whether a moved mesh can change the cached result of the current ray, given its hit mesh (-1 for a miss) and exact
   * distance. The core's closest hit is the least (distance, mesh, triangle) over every mesh, in whatever order its
   * trees are visited, and where crossesMeshBox returns false the mesh has no hit up to its bound. A mesh after the hit
   * mesh loses a tie, so it matters only if its new pose's box meets the ray up to that distance. A mesh before the hit
   * mesh, or any mesh on a miss, is tested at both poses out to the maximum distance, which covers it with room to
   * spare.
   */
  function affected(hitMesh: number, moved: number): boolean {
    for (let k = 0; k < moved; k++) {
      const m = movedMesh[k], box = tracing.cacheBoxes[m];
      if (m === hitMesh) return true;
      const current = m * POSE_HISTORY + poseHead[m], old = m * POSE_HISTORY + movedSlot[k];
      const final = hitMesh >= 0 && hitMesh < m;
      bound[0] = final ? primary.distance : maxRayDistance;
      if (crossesMeshBox(box, poses, current * 12, poseRotated[current] === 1, ray, bound)) return true;
      if (!final && crossesMeshBox(box, poses, old * 12, poseRotated[old] === 1, ray, bound)) return true;
    }
    return false;
  }

  /** Puts the current ray's closest hit in `primary`, from the cache when it is still valid, and returns its code. */
  function primaryHit(index: number, full: boolean, moved: number): number {
    let code = full ? STALE : hits[index];
    if (code >= 0) primary.replay(meshes, ray, (code >> 2) & 63, code >> 8, (code & 1) === 1, (code & 2) !== 0);
    // One call of affected for a hit or a miss: V8 inlines each call site that has run, and a second one took
    // primaryHit past the size V8 inlines into bounce.
    if (code !== STALE && moved > 0 && affected(code >= 0 ? (code >> 2) & 63 : -1, moved)) code = STALE;
    if (code === STALE) {
      rayCount++;
      code = primary.closest(meshes, ray) ? (primary.record << 8) | (primary.mesh << 2) | (primary.rounded ? 2 : 0) | (primary.front ? 1 : 0) : MISS;
      hits[index] = code;
    }
    return code;
  }

  function bounce(index: number, full: boolean, moved: number): void {
    if (primaryHit(index, full, moved) === MISS) {
      if (skySize === 3) {
        sample[0] = sky[0]; sample[1] = sky[1]; sample[2] = sky[2];
      } else {
        const x = ray[3], y = ray[4], z = ray[5];
        const ix = x < 0 ? 3 : 0, iy = y < 0 ? 9 : 6, iz = z < 0 ? 15 : 12;
        for (let c = 0; c < 3; c++) sample[c] = x * x * sky[ix + c] + y * y * sky[iy + c] + z * z * sky[iz + c];
      }
      sample[3] = 1;
      if (schedule) schedule.miss();
      return;
    }
    sample[0] = sample[1] = sample[2] = 0;
    const distance = Math.max(primary.distance, 0), mesh = meshes[primary.mesh];
    sample[3] = distance / maxRayDistance;
    // The shading normal, and a single-sided face's front normal where the ray meets its back.
    const facing = primary.front || mesh.doubleSided, k = primary.triangle * 3, n = mesh.normals, r = mesh.rotation;
    const side = primary.front || !mesh.doubleSided ? 1 : -1;
    const normalX = side * (r[0] * n[k] + r[1] * n[k + 1] + r[2] * n[k + 2]);
    const normalY = side * (r[3] * n[k] + r[4] * n[k + 1] + r[5] * n[k + 2]);
    const normalZ = side * (r[6] * n[k] + r[7] * n[k + 1] + r[8] * n[k + 2]);
    if (collecting && distance * Math.abs(ray[3] * normalX + ray[4] * normalY + ray[5] * normalZ) <= near[0]) {
      face[0] = normalX; face[1] = normalY; face[2] = normalZ;
      if (atProbe(facing, mesh.albedo)) return;
    }
    if (!facing) {
      backfaces++;
      if (distance < nearest[0]) { nearest[0] = distance; nearest[1] = ray[3]; nearest[2] = ray[4]; nearest[3] = ray[5]; }
      return;
    }
    let x = ray[0] + ray[3] * distance, y = ray[1] + ray[4] * distance, z = ray[2] + ray[5] * distance;
    if (primary.rounded) {
      const shifted = primary.originOffset;
      x += shifted[0]; y += shifted[1]; z += shifted[2];
    }
    sample[0] = mesh.emission[0]; sample[1] = mesh.emission[1]; sample[2] = mesh.emission[2];
    if (schedule) schedule.hit(primary.mesh);
    if (mesh.albedo[0] === 0 && mesh.albedo[1] === 0 && mesh.albedo[2] === 0) return;
    if (schedule) {
      lightRay[0] = x; lightRay[1] = y; lightRay[2] = z;
      schedule.surface(lightRay);
    }
    // The first shadow ray fills the common origin; all subsequent lights use the same lift.
    let offset = 0;
    for (let i = 0; i < lights.length; i++) {
      const light = lights[i];
      if (light.intensity === 0) continue;
      let lx = light.vector[0], ly = light.vector[1], lz = light.vector[2], d = Infinity, d2 = 0;
      if (light.point) {
        lx -= x; ly -= y; lz -= z;
        d2 = lx * lx + ly * ly + lz * lz;
        d = Math.sqrt(d2);
        if (d <= bias || d >= light.range) continue;
        lx /= d; ly /= d; lz /= d;
      }
      let cosine = normalX * lx + normalY * ly + normalZ * lz;
      if (light.outer < 1) cosine *= cone(light, lx, ly, lz);
      if (cosine <= 0) continue;
      if (offset === 0) {
        offset = Math.max(bias, 1e-12 * Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
        const back = Math.min(offset, 0.5 * distance);
        lightRay[0] = x - back * ray[3] + offset * (lifting ? away[0] : normalX);
        lightRay[1] = y - back * ray[4] + offset * (lifting ? away[1] : normalY);
        lightRay[2] = z - back * ray[5] + offset * (lifting ? away[2] : normalZ);
      }
      rayCount++;
      lightRay[3] = lx; lightRay[4] = ly; lightRay[5] = lz; lightRay[6] = d - offset;
      if (schedule) schedule.segment(lightRay);
      if (shadow.blocked(lightRay, light.blocker)) continue;
      let attenuation = 1;
      if (light.point) {
        const stabilized = Math.max(d2, 1e-4);
        const ratio = stabilized / (light.range * light.range);
        const cutoff = Math.max(0, 1 - ratio * ratio);
        attenuation = cutoff * cutoff / stabilized;
      }
      // The engine's dielectric diffuse lobe as the probe sees it (brdfTerms in shaders/pbr.wgsl.ts):
      // (1 − F0)(1 − (1 − V·H)⁵) albedo / π with V = −ray direction, where V·H = √((1 + V·L) / 2).
      const m = 1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * (ray[3] * lx + ray[4] * ly + ray[5] * lz))));
      const m2 = m * m;
      const outgoing = light.intensity * cosine * attenuation * (1 - DIELECTRIC_F0) * (1 - m2 * m2 * m) / Math.PI;
      sample[0] += outgoing * light.color[0] * mesh.albedo[0];
      sample[1] += outgoing * light.color[1] * mesh.albedo[1];
      sample[2] += outgoing * light.color[2] * mesh.albedo[2];
    }
  }

  /**
   * Notes `face`, the normal of a face the probe lies on that the current ray met, and returns whether the hit's light
   * waits for the rest: the ray meets a side it shades, the face has albedo and a light shines. Takes the normal from
   * storage: V8 boxes the doubles of a call it does not inline.
   */
  function atProbe(facing: boolean, albedo: DiffuseGiVec3): boolean {
    let known = false;
    for (let f = 0; f < Math.min(faceCount, MAX_FACES) * 3 && !known; f += 3) {
      known = faceNormals[f] * face[0] + faceNormals[f + 1] * face[1] + faceNormals[f + 2] * face[2] > 1 - 1e-12;
    }
    if (!known) {
      if (faceCount < MAX_FACES) {
        faceNormals[faceCount * 3] = face[0]; faceNormals[faceCount * 3 + 1] = face[1]; faceNormals[faceCount * 3 + 2] = face[2];
      }
      faceCount++;
    }
    held = facing && lightsOn && (albedo[0] !== 0 || albedo[1] !== 0 || albedo[2] !== 0);
    return held;
  }

  /**
   * Lights the held hits at the probe of the trace in progress, their shadow rays leaving along `away`. When the faces
   * leave no direction well in front of all of them (more than MAX_FACES, or two within 6° of back to back), each
   * leaves along its own normal, as a hit at the probe on one face does.
   */
  function lightAtProbe(probe: number): void {
    let sx = 0, sy = 0, sz = 0;
    for (let f = 0; f < Math.min(faceCount, MAX_FACES) * 3; f += 3) { sx += faceNormals[f]; sy += faceNormals[f + 1]; sz += faceNormals[f + 2]; }
    let least = Infinity;
    for (let f = 0; f < Math.min(faceCount, MAX_FACES) * 3; f += 3) least = Math.min(least, faceNormals[f] * sx + faceNormals[f + 1] * sy + faceNormals[f + 2] * sz);
    // Scaled by the least n · away, so the lift puts the start at least the lift in front of every face.
    const length = Math.sqrt(sx * sx + sy * sy + sz * sz);
    lifting = faceCount <= MAX_FACES && least > 0.1 * length;
    if (lifting) { away[0] = sx / least; away[1] = sy / least; away[2] = sz / least; }
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase);
    const base = cacheSlot(probe) * raysPerProbe;
    for (let w = 0; w < waitCount; w++) {
      const i = waiting[w];
      ray[3] = cos * rays[i] - sin * rays[i + 2];
      ray[4] = rays[i + 1];
      ray[5] = sin * rays[i] + cos * rays[i + 2];
      bounce(base + i / 3, false, 0);
      if (schedule) schedule.segment(ray, sample);
      accumulate();
    }
    lifting = false;
  }

  /** Puts the ray origin at a probe's lattice point plus its offset, which `offset` scales (0 or 1). */
  function origin(probe: number, offset: number): void {
    ray[0] = probeX[probe % nx] + offset * shift[probe * 3];
    ray[1] = probeY[Math.floor(probe / nx) % ny] + offset * shift[probe * 3 + 1];
    ray[2] = probeZ[Math.floor(probe / (nx * ny))] + offset * shift[probe * 3 + 2];
  }

  /**
   * Where the current scene puts a probe, from the trace of its lattice point: there when most rays reach a front
   * face, else past its nearest back face. Writes the offset to `target`, zero when the move would exceed its limit.
   */
  function place(): void {
    target[0] = target[1] = target[2] = 0;
    if (backfaces * 2 <= raysPerProbe) return;
    const reach = nearest[0] + margin;
    for (let a = 0; a < 3; a++) {
      const step = Math.round(nearest[1 + a] * reach * MOVE_STEPS * inverseSpacing[a]);
      if (step > MOVE_LIMIT || step < -MOVE_LIMIT) { target[0] = target[1] = target[2] = 0; return; }
      target[a] = step === 0 ? 0 : Math.fround(step / (MOVE_STEPS * inverseSpacing[a]));
    }
  }

  /**
   * Traces every ray of a moved probe from its lattice point again, uncached (its cache holds the moved origin's
   * hits), for the back-face count and nearest back face that place() reads.
   */
  function classify(probe: number): void {
    primary.preparePrimary(meshes, ray);
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase);
    backfaces = 0;
    nearest[0] = Infinity;
    for (let i = 0; i < rays.length; i += 3) {
      ray[3] = cos * rays[i] - sin * rays[i + 2];
      ray[4] = rays[i + 1];
      ray[5] = sin * rays[i] + cos * rays[i + 2];
      rayCount++;
      sample[3] = 1;
      if (primary.closest(meshes, ray)) {
        const distance = Math.max(primary.distance, 0);
        sample[3] = distance / maxRayDistance;
        if (!primary.front && !meshes[primary.mesh].doubleSided) {
          backfaces++;
          if (distance < nearest[0]) { nearest[0] = distance; nearest[1] = ray[3]; nearest[2] = ray[4]; nearest[3] = ray[5]; }
        }
      }
      if (schedule) schedule.segment(ray, sample);
    }
  }

  /**
   * A probe at its lattice point traces it with its cache; if most rays reach back faces it moves out and traces its
   * new origin afresh. A moved probe traces its lattice point again to place it, then traces its origin with the cache
   * when it stays and afresh when it moves. A bake takes the first path for every probe and reaches the same origin.
   */
  function solve(probe: number): void {
    const o = probe * 3, moved = shift[o] !== 0 || shift[o + 1] !== 0 || shift[o + 2] !== 0;
    origin(probe, 0);
    if (schedule) schedule.begin(probe, ray);
    if (moved) classify(probe);
    else trace(probe, false);
    place();
    const fresh = target[0] !== shift[o] || target[1] !== shift[o + 1] || target[2] !== shift[o + 2];
    if (fresh) { shift[o] = target[0]; shift[o + 1] = target[1]; shift[o + 2] = target[2]; }
    if (moved || fresh) {
      origin(probe, 1);
      trace(probe, fresh);
    }
    publish(probe);
  }

  /** Traces a probe's rays from the origin in `ray`, with its cached hits unless `fresh`, into `totals`. */
  function trace(probe: number, fresh: boolean): void {
    primary.preparePrimary(meshes, ray);
    // Each probe turns the ray set about y by its own angle. Taking only integers and booleans, calls box no double.
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase);
    const since = solvedAt[probe];
    let full = fresh || since < 0, moved = 0;
    for (let m = 0; m < meshCount && !full; m++) {
      if (movedAt[m] <= since) continue;
      const slot = poseAt(m, since);
      full = slot < 0;
      movedMesh[moved] = m; movedSlot[moved] = slot; moved++;
    }
    totals.fill(0);
    backfaces = 0;
    nearest[0] = Infinity;
    faceCount = waitCount = 0;
    near[0] = 0.25 * Math.max(bias, 1e-12 * Math.max(Math.abs(ray[0]), Math.abs(ray[1]), Math.abs(ray[2])));
    lightsOn = false;
    for (const light of lights) if (light.intensity > 0) lightsOn = true;
    collecting = true;
    for (let i = 0, index = cacheSlot(probe) * raysPerProbe; i < rays.length; i += 3, index++) {
      ray[3] = cos * rays[i] - sin * rays[i + 2];
      ray[4] = rays[i + 1];
      ray[5] = sin * rays[i] + cos * rays[i + 2];
      bounce(index, full, moved);
      if (schedule) schedule.segment(ray, sample);
      if (held) { held = false; waiting[waitCount++] = i; continue; }
      accumulate();
    }
    collecting = false;
    if (waitCount > 0) lightAtProbe(probe);
  }

  /** Adds the current ray's sample to `totals`, weighted by |direction| per axis and sign. */
  function accumulate(): void {
    const red = sample[0], green = sample[1], blue = sample[2], distance = sample[3];
    for (let axis = 0; axis < 3; axis++) {
      const direction = ray[3 + axis], weight = Math.abs(direction);
      const start = (axis * 2 + (direction >= 0 ? 0 : 1)) * 6;
      totals[start] += red * weight; totals[start + 1] += green * weight; totals[start + 2] += blue * weight;
      totals[start + 3] += distance * weight; totals[start + 4] += distance * distance * weight; totals[start + 5] += weight;
    }
  }

  function publish(probe: number): void {
    // Normalizing by the finite quadrature's weight preserves constant incident radiance exactly. A probe whose last
    // trace still mostly reached the inside of single-sided meshes publishes zero moments, and receivers leave it out.
    let source = false, visible = false;
    const inside = backfaces * 2 > raysPerProbe ? 0 : 1;
    for (let a = 0, o = probe * 3; a < 3; a++) {
      if (offsets[o + a] !== shift[o + a]) { offsets[o + a] = shift[o + a]; visible = true; }
    }
    for (let i = 0; i < 6; i++) {
      const o = i * 6, norm = 1 / totals[o + 5], color = probe * 18 + i * 3, distance = probe * 12 + i * 2;
      if (bounces === 0) {
        for (let c = 0; c < 3; c++) grid.irradiance[color + c] = Math.min(MAX_RADIANCE, totals[o + c] * norm);
      } else {
        // Publish the new direct light with the bounce last gathered, until the bounce generations catch up.
        const from = sources[0];
        for (let c = 0; c < 3; c++) {
          const value = direct[color + c] = totals[o + c] * norm;
          if (!core || share) grid.irradiance[color + c] = Math.min(MAX_RADIANCE, value + bounced[color + c]);
          rounding[0] = Math.min(SOURCE_MAX, value);
          roundingBits[0] = (roundingBits[0] + SOURCE_ROUND) & SOURCE_KEEP;
          if (from[color + c] !== rounding[0]) { from[color + c] = rounding[0]; source = true; }
        }
      }
      const mean = grid.visibility[distance], second = grid.visibility[distance + 1];
      grid.visibility[distance] = totals[o + 3] * norm * inside;
      grid.visibility[distance + 1] = totals[o + 4] * norm * inside;
      if (grid.visibility[distance] !== mean || grid.visibility[distance + 1] !== second) visible = true;
    }
    solvedAt[probe] = epoch;
    if (bounces && schedule && !baking && !share) schedule.solved(probe, source, visible);
  }

  /**
   * Generation k ≥ 1 of a probe's bounce. Replays the probe's cached hits, which a solve has made current, and lights
   * each front or double-sided hit by albedo × the receiver's reading of source k − 1 along the hit normal. Traces no
   * ray. Bake and incremental updates both come here, so they agree bit for bit.
   */
  function gather(probe: number, k: number): void {
    origin(probe, 1);
    primary.preparePrimary(meshes, ray);
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase), from = sources[k - 1];
    totals.fill(0);
    for (let i = 0, index = cacheSlot(probe) * raysPerProbe; i < rays.length; i += 3, index++) {
      ray[3] = cos * rays[i] - sin * rays[i + 2];
      ray[4] = rays[i + 1];
      ray[5] = sin * rays[i] + cos * rays[i + 2];
      let red = 0, green = 0, blue = 0;
      const code = hits[index];
      if (code >= 0) {
        const hit = (code >> 2) & 63, mesh = meshes[hit], albedo = mesh.albedo;
        primary.replay(meshes, ray, hit, code >> 8, (code & 1) === 1, (code & 2) !== 0);
        if ((primary.front || mesh.doubleSided) && (albedo[0] !== 0 || albedo[1] !== 0 || albedo[2] !== 0)) {
          const distance = Math.max(primary.distance, 0), t = primary.triangle * 3, n = mesh.normals, r = mesh.rotation;
          const side = primary.front ? 1 : -1;
          const normalX = side * (r[0] * n[t] + r[1] * n[t + 1] + r[2] * n[t + 2]);
          const normalY = side * (r[3] * n[t] + r[4] * n[t + 1] + r[5] * n[t + 2]);
          const normalZ = side * (r[6] * n[t] + r[7] * n[t + 1] + r[8] * n[t + 2]);
          let x = ray[0] + ray[3] * distance, y = ray[1] + ray[4] * distance, z = ray[2] + ray[5] * distance;
          if (primary.rounded) {
            const shifted = primary.originOffset;
            x += shifted[0]; y += shifted[1]; z += shifted[2];
          }
          query[0] = x + normalX * lift; query[1] = y + normalY * lift; query[2] = z + normalZ * lift;
          for (let axis = 0; axis < 3; axis++) {
            const on = Math.min(Math.max(query[axis], min[axis]), max[axis]);
            if (Math.abs(query[axis] - on) < lift) query[axis] = on;
          }
          query[3] = query[6] = normalX; query[4] = query[7] = normalY; query[5] = query[8] = normalZ;
          lookup!.sample(from, query, gathered);
          red = albedo[0] * gathered[0]; green = albedo[1] * gathered[1]; blue = albedo[2] * gathered[2];
        }
      }
      for (let axis = 0; axis < 3; axis++) {
        const direction = ray[3 + axis], weight = Math.abs(direction);
        const start = (axis * 2 + (direction >= 0 ? 0 : 1)) * 6;
        totals[start] += red * weight; totals[start + 1] += green * weight; totals[start + 2] += blue * weight;
        totals[start + 5] += weight;
      }
    }
    const last = k === bounces, to = last ? from : sources[k];
    let changed = false;
    for (let i = 0; i < 6; i++) {
      const o = i * 6, norm = 1 / totals[o + 5], color = probe * 18 + i * 3;
      for (let c = 0; c < 3; c++) {
        const value = direct[color + c] + totals[o + c] * norm;
        if (last) {
          bounced[color + c] = totals[o + c] * norm;
          const published = grid.irradiance[color + c];
          grid.irradiance[color + c] = Math.min(MAX_RADIANCE, value);
          if (grid.irradiance[color + c] !== published) changed = true;
        } else {
          rounding[0] = Math.min(SOURCE_MAX, value);
          roundingBits[0] = (roundingBits[0] + SOURCE_ROUND) & SOURCE_KEEP;
          if (to[color + c] !== rounding[0]) { to[color + c] = rounding[0]; changed = true; }
        }
      }
    }
    if (schedule && !baking && !share && changed) {
      if (last) schedule.touched(probe);
      else schedule.propagate(probe, 1 << k);
    }
  }

  /**
   * V8 optimizes solve, bounce and primaryHit during the first solve of the grid, when every ray is traced. The first
   * update after a change would then run the cache paths (replaying hits, checking moved meshes) for the first time,
   * discard the optimized code and need to optimize again. Solving probe 0 through those paths once, before the first
   * update, gives them type feedback first. Every mesh is presented as moved from its current pose, so the extra
   * solves find the hits a plain solve finds. The first update always starts at probe 0 and solves it again, so no
   * update returns a different grid.
   */
  function prime(): void {
    primed = true;
    movedBefore.set(movedAt);
    solve(0);
    movedAt.fill(epoch + 0.5);
    solve(0);
    movedAt.set(movedBefore);
    solve(0);
    // The first real solve of probe 0 traces every ray, as for every other probe.
    solvedAt[0] = -1;
  }

  function update(maxProbes = 8, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate {
    if (!Number.isInteger(maxProbes) || maxProbes < 0) fail('GI update budget must be a nonnegative integer');
    // One range within one generation. With no bounces this is the probe range of the old sweep.
    const generation = Math.floor(cursor / probes), start = cursor - generation * probes;
    const count = Math.min(maxProbes, remaining, probes - start);
    if (!primed && count > 0) prime();
    rayCount = 0;
    if (generation === 0) for (let i = start; i < start + count; i++) solve(i);
    else for (let i = start; i < start + count; i++) gather(i, generation);
    cursor = (cursor + count) % cycle;
    remaining -= count;
    const complete = remaining === 0;
    if (out === undefined) return { start, count, complete, rays: rayCount };
    out.start = start; out.count = count; out.complete = complete; out.rays = rayCount;
    return out;
  }

  /**
   * After a change the plain sweep runs one full cycle. Without bounces every probe stands alone, so the cycle can
   * start anywhere. With bounces a generation must follow a complete generation 0, so the cycle starts at the next one.
   */
  function restart(): void {
    remaining = bounces === 0 ? probes : (cycle - cursor) % cycle + cycle;
  }

  const producer: DiffuseGi = {
    grid, raysPerProbe, get pendingProbes() { return remaining; },
    setMeshTransform(index, position, rotation) {
      if (!Number.isInteger(index) || index < 0 || index >= meshes.length) fail('GI mesh index is outside the scene');
      meshes[index].setTransform(position, rotation);
      // Keep the cursor moving so frequent invalidation does not starve probes later in the grid.
      restart();
      const unchanged = samePose(index);
      if (!unchanged || !schedule) version++;
      if (unchanged) return;
      tracing.move(index);
      if (schedule) schedule.mesh(tracing.cacheBoxes[index], poses, (index * POSE_HISTORY + poseHead[index]) * 12);
      const slot = (poseHead[index] + 1) % POSE_HISTORY;
      poseHead[index] = slot;
      poseCount[index] = Math.min(POSE_HISTORY, poseCount[index] + 1);
      storePose(index, slot);
      if (schedule) schedule.mesh(tracing.cacheBoxes[index], poses, (index * POSE_HISTORY + slot) * 12);
      poseEpoch[index * POSE_HISTORY + slot] = movedAt[index] = ++epoch;
    },
    setLight(index, light) {
      if (!Number.isInteger(index) || index < 0 || index >= lights.length) fail('GI light index is outside the scene');
      if (schedule && replacement) {
        const old = lights[index];
        // Validate before invalidating anything. Reuse the old storage for the next setter.
        writeLight(replacement, light);
        if (old.point === replacement.point && old.range === replacement.range && old.intensity === replacement.intensity
          && old.inner === replacement.inner && old.outer === replacement.outer
          && old.axis[0] === replacement.axis[0] && old.axis[1] === replacement.axis[1] && old.axis[2] === replacement.axis[2]
          && old.vector[0] === replacement.vector[0] && old.vector[1] === replacement.vector[1] && old.vector[2] === replacement.vector[2]
          && old.color[0] === replacement.color[0] && old.color[1] === replacement.color[1] && old.color[2] === replacement.color[2]) return;
        version++;
        schedule.light(old);
        schedule.light(replacement);
        lights[index] = replacement;
        replacement = old;
        return;
      }
      writeLight(lights[index], light);
      version++;
      // Lighting is re-run for every cached hit, so a light change needs no epoch.
      restart();
    },
    setSky(radiance) {
      const n = readSky(nextSky, radiance);
      if (schedule) {
        let changed = skySize !== n;
        for (let i = 0; !changed && i < n; i++) changed = sky[i] !== nextSky[i];
        if (!changed) return;
        schedule.sky();
      } else restart();
      // A cached miss reuses its direction, never its colour.
      version++;
      skySize = n;
      sky.set(nextSky);
    },
    setMeshEmission(index, emission) {
      if (!Number.isInteger(index) || index < 0 || index >= meshes.length) fail('GI mesh index is outside the scene');
      // Runs per frame: check into locals with inline comparisons, then commit.
      if (emission.length !== 3) fail('GI emission must have three components');
      const red = emission[0], green = emission[1], blue = emission[2];
      if (!(red >= 0 && red < FLOAT32_LIMIT && green >= 0 && green < FLOAT32_LIMIT && blue >= 0 && blue < FLOAT32_LIMIT)) {
        fail('GI emission contains an invalid component');
      }
      const current = meshes[index].emission;
      if (schedule) {
        if (red === current[0] && green === current[1] && blue === current[2]) return;
        schedule.emission(index);
      } else {
        restart();
      }
      // Emission is added at each cached hit when its probe is solved again, so it needs no epoch.
      version++;
      current[0] = red; current[1] = green; current[2] = blue;
    },
    update,
    bake() {
      cursor = 0;
      remaining = cycle;
      // The schedule's bounce bookkeeping is moot while every probe is solved in order.
      baking = true;
      while (remaining > 0) update(probes);
      baking = false;
      if (schedule) schedule.baked();
      return grid;
    },
  };
  if (core) {
    core.schedule = schedule; core.sources = sources; core.solve = solve; core.gather = gather;
    core.version = () => version;
    core.light = index => lights[index].raw;
    core.sky = sky; core.skySize = () => skySize;
    core.takeRays = () => { const traced = rayCount; rayCount = 0; return traced; };
  }
  if (!schedule) return producer;
  return {
    grid, raysPerProbe,
    setLight: producer.setLight,
    setMeshTransform: producer.setMeshTransform,
    setSky: producer.setSky,
    setMeshEmission: producer.setMeshEmission,
    bake: producer.bake,
    get pendingProbes() { return schedule.pending + schedule.gathers; },
    isProbeValid(index: number) { return schedule.valid(index); },
    update(maxProbes = 8) {
      if (!Number.isInteger(maxProbes) || maxProbes < 0) fail('GI update budget must be a nonnegative integer');
      rayCount = 0;
      // Do not run the legacy JIT warm-up here. Every query must fit the first frame's budget too.
      schedule.solve(maxProbes, solve);
      // Bounce generations wait for the direct solves and share the budget, one gather per probe and generation.
      if (bounces) schedule.regather(maxProbes, gather);
      return schedule.publish(rayCount);
    },
  };
}
