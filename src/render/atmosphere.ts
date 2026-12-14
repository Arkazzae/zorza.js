import { assertFiniteArray, fail } from '../core/assert.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { checkVolumeGridSize, type VolumeGridSize } from './volume-density.ts';
import type { VolumeDesc, VolumeMedium } from './volume-fields.ts';

/** @experimental A bank travelling relative to the prevailing wind. Horizontal pairs are world X and Z. */
export interface AtmosphereFront {
  readonly center: readonly [number, number];
  readonly radius: number;
  readonly velocity?: readonly [number, number];
  /** Peak contribution in [0, 1], combined as fractional coverage. */
  readonly coverage: number;
}

/** @experimental */
export interface AtmosphereOptions {
  readonly position: ArrayLike<number>;
  readonly halfSize: ArrayLike<number>;
  readonly size: VolumeGridSize;
  readonly medium: VolumeMedium;
  readonly cloudBase: number;
  readonly cloudTop: number;
  /** Ground density fraction, falling to zero at cloud base. */
  readonly fog?: number;
  /** Background fractional coverage at time zero. */
  readonly coverage?: number;
  /** Change in background coverage per second, independently of wind. */
  readonly growth?: number;
  /** World XZ metres per second at time zero, and metres per second squared. */
  readonly wind?: readonly [number, number];
  readonly acceleration?: readonly [number, number];
  readonly fronts?: readonly AtmosphereFront[];
  /** World size of the largest noise cells. Zero disables erosion. */
  readonly detailSize?: number;
  readonly sun: Extract<LightDesc, { kind: 'directional' }>;
  readonly flash?: {
    readonly light: Extract<LightDesc, { kind: 'point' }>;
    readonly start: number;
    readonly duration: number;
    /** World XYZ metres per second, relative to the point's position at start. */
    readonly velocity?: readonly [number, number, number];
  };
  readonly localLightSteps?: number;
}

interface WeatherTarget {
  /** A destroyed scene receives nothing. */
  readonly destroyed?: boolean;
  writeVolume(index: number, density: Uint8Array): void;
  setLight(index: number, light: LightDesc): void;
}

/** @experimental One fixed world box containing ground fog and cloud. */
export interface Atmosphere {
  readonly volume: VolumeDesc & { readonly density: Uint8Array };
  /** Sun followed by the optional moving point. Include these in the scene at creation. */
  readonly lights: readonly LightDesc[];
  /** Seek absolute time in seconds. Optionally publish to an existing scene. Returns density bytes uploaded. */
  update(seconds: number, scene?: WeatherTarget, volumeIndex?: number, flashIndex?: number): number;
  /** Horizontal cloud coverage before height shaping and erosion. */
  coverageAt(x: number, z: number): number;
  /** Continuous normalised density, zero outside the volume. */
  densityAt(x: number, y: number, z: number): number;
  /** Direct transmission on the world segment, with 1 to 256 midpoint samples (default 64). */
  transmittance(from: ArrayLike<number>, to: ArrayLike<number>, steps?: number): number;
}

function clamp(x: number) { return Math.min(1, Math.max(0, x)); }
function smooth(x: number) { return x * x * (3 - 2 * x); }
function fraction(x: number) { return x >= 0 && x <= 1; }
function finite(x: number) { return Number.isFinite(Math.fround(x)); }

// Value noise follows the air mass. No camera, frame counter or coverage value enters the lattice.
function hash(x: number, y: number, z: number): number {
  const h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
  const a = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return ((a ^ (a >>> 15)) >>> 0) / 4294967296;
}

function plane(x: number, y: number, z: number, u: number, v: number): number {
  const a = hash(x, y, z) * (1 - u) + hash(x + 1, y, z) * u;
  const b = hash(x, y + 1, z) * (1 - u) + hash(x + 1, y + 1, z) * u;
  return a * (1 - v) + b * v;
}

function noise(x: number, y: number, z: number): number {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  const u = smooth(x - i), v = smooth(y - j), w = smooth(z - k);
  return plane(i, j, k, u, v) * (1 - w) + plane(i, j, k + 1, u, v) * w;
}

/** @experimental Generate a shared R8 field for the existing shadowed volume march. */
export function createAtmosphere(options: AtmosphereOptions): Atmosphere {
  const { cloudBase, cloudTop, coverage = 0, growth = 0, fog = 0, flash, localLightSteps,
    wind = [0, 0], acceleration = [0, 0], detailSize = 0, fronts = [] } = options;
  const position = Array.from(options.position), halfSize = Array.from(options.halfSize);
  const size = { ...options.size }, { width, height, depth } = size;
  checkVolumeGridSize(size, 128);
  if (width * height * depth > 262144) fail('atmosphere grid exceeds 262144 cells');
  if (position.length !== 3 || halfSize.length !== 3 || !position.every(finite)
      || !halfSize.every(x => finite(x) && Math.fround(x) > 0) || !finite(cloudBase) || !finite(cloudTop)
      || cloudTop <= cloudBase || !finite(options.medium.extinction) || options.medium.extinction < 0) {
    fail('atmosphere requires a finite box, increasing cloud heights and nonnegative extinction');
  }
  if (!fraction(coverage) || !fraction(fog) || !finite(growth) || !finite(detailSize) || detailSize < 0
      || (detailSize > 0 && !finite(1 / detailSize)) || !finite(wind[0]) || !finite(wind[1])
      || !finite(acceleration[0]) || !finite(acceleration[1]) || fronts.length > 2) {
    fail('invalid atmosphere coverage, detail or motion, or more than two fronts');
  }
  if (localLightSteps !== undefined && (!Number.isInteger(localLightSteps) || localLightSteps < 1 || localLightSteps > 64)) {
    fail('atmosphere localLightSteps must be an integer in [1, 64]');
  }
  const banks = fronts.map(({ center: [x, z], velocity: [vx, vz] = [0, 0], radius, coverage }) => {
    if (![x, z, vx, vz, radius].every(finite) || Math.fround(radius) <= 0 || !fraction(coverage)) {
      fail('atmosphere fronts need finite motion, positive radius and coverage in [0, 1]');
    }
    return { x, z, vx, vz, radius, coverage, cx: x, cz: z };
  });
  const [wx, wz] = wind, [ax, az] = acceleration;
  const low = position.map((x, i) => x - halfSize[i]), high = position.map((x, i) => x + halfSize[i]);
  const dx = 2 * halfSize[0] / width, dy = 2 * halfSize[1] / height, dz = 2 * halfSize[2] / depth;
  const density = new Uint8Array(width * height * depth);
  const volume = { size, position, halfSize, density, medium: { ...options.medium },
    receiveShadows: true, localLights: !!flash || localLightSteps !== undefined, localLightSteps };
  const lights: LightDesc[] = [options.sun];
  const point = flash && { ...flash.light, position: [0, 0, 0], intensity: 0 };
  if (flash && point) {
    if (!finite(flash.start) || !finite(flash.duration) || Math.fround(flash.duration) <= 0
        || !finite(flash.light.intensity ?? 1) || (flash.light.intensity ?? 1) < 0) {
      fail('atmosphere flash requires finite start, positive duration and nonnegative intensity');
    }
    assertFiniteArray(flash.light.position, 3, 'atmosphere flash position');
    if (flash.velocity) assertFiniteArray(flash.velocity, 3, 'atmosphere flash velocity');
    lights.push(point);
  }

  let driftX = 0, driftZ = 0, background = coverage;
  let time = NaN, revision = 0;
  const published = new WeakMap<WeatherTarget, { revision: number; volume: number; flash: number; time: number }>();

  function coverageAt(x: number, z: number): number {
    let clear = 1 - background;
    for (let i = 0; i < banks.length; i++) {
      const bank = banks[i];
      const u = (x - bank.cx) / bank.radius, v = (z - bank.cz) / bank.radius;
      clear *= 1 - bank.coverage * smooth(Math.max(0, 1 - u * u - v * v));
    }
    return 1 - clear;
  }

  function sample(x: number, y: number, z: number): number {
    if (y < cloudBase) return fog * smooth(clamp((cloudBase - y) / (cloudBase - low[1])));
    if (y >= cloudTop) return 0;
    const cover = coverageAt(x, z);
    if (cover === 0) return 0;
    const h = (y - cloudBase) / (cloudTop - cloudBase);
    const profile = smooth(Math.min(1, Math.min(h, 1 - h) * 4));
    if (detailSize === 0) return profile * cover;
    const u = (x - driftX) / detailSize, v = y / detailSize, w = (z - driftZ) / detailSize;
    const shape = 0.7 * noise(u, v, w) + 0.3 * noise(u * 2.13, v * 2.13, w * 2.13);
    return profile * cover * smooth(clamp(shape + 0.15 + 0.35 * cover));
  }

  function densityAt(x: number, y: number, z: number): number {
    if (x < low[0] || x > high[0] || y < low[1] || y > high[1] || z < low[2] || z > high[2]) return 0;
    return sample(x, y, z);
  }

  function seek(t: number): void {
    if (!finite(t)) fail('atmosphere time must be finite');
    if (time === t) return;
    const x = t * (wx + 0.5 * ax * t), z = t * (wz + 0.5 * az * t);
    const next = clamp(coverage + growth * t);
    let redraw = Number.isNaN(time) || background !== next || (detailSize > 0 && (driftX !== x || driftZ !== z));
    driftX = x; driftZ = z; background = next;
    for (let i = 0; i < banks.length; i++) {
      const bank = banks[i], cx = bank.x + x + bank.vx * t, cz = bank.z + z + bank.vz * t;
      if (cx !== bank.cx || cz !== bank.cz) redraw = true;
      bank.cx = cx; bank.cz = cz;
    }
    if (redraw) {
      let changed = false, i = 0;
      for (let k = 0; k < depth; k++) for (let j = 0; j < height; j++) for (let l = 0; l < width; l++) {
        const value = Math.round(255 * sample(low[0] + (l + 0.5) * dx, low[1] + (j + 0.5) * dy, low[2] + (k + 0.5) * dz));
        if (density[i] !== value) changed = true;
        density[i++] = value;
      }
      if (changed) revision++;
    }
    if (flash && point) {
      const age = Math.max(0, Math.min(t - flash.start, flash.duration));
      point.intensity = age > 0 && age < flash.duration ? (flash.light.intensity ?? 1) * Math.sin(Math.PI * age / flash.duration) ** 2 : 0;
      for (let i = 0; i < 3; i++) point.position[i] = flash.light.position[i] + age * (flash.velocity?.[i] ?? 0);
    }
    time = t;
  }

  seek(0);
  return {
    volume, lights, coverageAt, densityAt,
    update(seconds, scene, volumeIndex = 0, flashIndex = 1) {
      seek(seconds);
      if (!scene || scene.destroyed) return 0;
      let state = published.get(scene);
      if (!state) {
        state = { revision: -1, volume: -1, flash: -1, time: NaN };
        published.set(scene, state);
      }
      let bytes = 0;
      if (state.revision !== revision || state.volume !== volumeIndex) {
        scene.writeVolume(volumeIndex, density);
        state.revision = revision;
        state.volume = volumeIndex;
        bytes = density.byteLength;
      }
      if (point && (state.time !== seconds || state.flash !== flashIndex)) {
        scene.setLight(flashIndex, point);
        state.time = seconds;
        state.flash = flashIndex;
      }
      return bytes;
    },
    transmittance(from, to, steps = 64) {
      assertFiniteArray(from, 3, 'atmosphere ray start');
      assertFiniteArray(to, 3, 'atmosphere ray end');
      if (!Number.isInteger(steps) || steps < 1 || steps > 256) fail('atmosphere steps must be an integer in [1, 256]');
      const x = to[0] - from[0], y = to[1] - from[1], z = to[2] - from[2];
      let entry = 0, exit = 1;
      for (let i = 0; i < 3; i++) {
        const d = to[i] - from[i];
        if (d === 0) {
          if (from[i] < low[i] || from[i] > high[i]) return 1;
          continue;
        }
        const u = (low[i] - from[i]) / d, v = (high[i] - from[i]) / d;
        entry = Math.max(entry, Math.min(u, v));
        exit = Math.min(exit, Math.max(u, v));
        if (entry >= exit) return 1;
      }
      const dt = (exit - entry) / steps;
      let sum = 0;
      for (let i = 0; i < steps; i++) {
        const t = entry + (i + 0.5) * dt;
        sum += sample(from[0] + x * t, from[1] + y * t, from[2] + z * t);
      }
      return Math.exp(-volume.medium.extinction * sum * dt * Math.hypot(x, y, z));
    },
  };
}
