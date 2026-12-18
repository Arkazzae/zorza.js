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
  /** World XZ metres per second at time zero. */
  readonly wind?: readonly [number, number];
  /** World XZ metres per second squared, constant and uncapped: the wind speed is `wind + acceleration × seconds`. */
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
  /**
   * Cells generated per `update` after the time changes. The field fills a second buffer over several calls and
   * replaces `volume.density` only when complete. `true` selects 12,288 cells. Omit it to regenerate the whole field
   * in the call that changes the time.
   */
  readonly budget?: number | true;
}

/** Cells per update for `budget: true`: under 0.5 ms for a 64³ grid with detail and two fronts in Node on an Apple M5. */
const DEFAULT_BUDGET = 12288;

interface WeatherTarget {
  /** A destroyed scene receives nothing. */
  readonly destroyed?: boolean;
  readonly volumes: { readonly [index: number]: { write(density: Uint8Array): void } };
  readonly lights: Readonly<Record<number, { set(fields: { position: ArrayLike<number>; intensity: number }): void }>>;
}

/** @experimental One fixed world box containing ground fog and cloud. */
export interface Atmosphere {
  readonly volume: VolumeDesc & { readonly density: Uint8Array };
  /** Sun followed by the optional moving point. Include these in the scene at creation. */
  readonly lights: readonly LightDesc[];
  /** Seek absolute time in seconds. Optionally publish to an existing scene. Returns density bytes uploaded. */
  update(seconds: number, scene?: WeatherTarget, volumeIndex?: number, flashIndex?: number): number;
  /** Time in seconds of the field in `volume.density`. With a budget it trails the time passed to `update`. */
  readonly fieldTime: number;
  /** Cells left to generate before the next field replaces `volume.density`, zero when none is in progress. */
  readonly pendingCells: number;
  /** Horizontal cloud coverage before height shaping and erosion. */
  coverageAt(x: number, z: number): number;
  /** Continuous normalised density, zero outside the volume. */
  densityAt(x: number, y: number, z: number): number;
  /** Direct transmission on the world segment, with 1 to 256 midpoint samples (default 64). */
  transmittance(from: ArrayLike<number>, to: ArrayLike<number>, steps?: number): number;
}

/** Inputs of the field at one time: drift of the air mass, background coverage and the front centres. */
interface Weather {
  time: number;
  driftX: number;
  driftZ: number;
  background: number;
  readonly cx: Float64Array;
  readonly cz: Float64Array;
}

// Small enough that the optimizer always inlines them, so their doubles are never boxed.
function clamp(x: number) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function smooth(x: number) { return x * x * (3 - 2 * x); }
function fraction(x: number) { return x >= 0 && x <= 1; }
function finite(x: number) { return Number.isFinite(Math.fround(x)); }

// Value noise follows the air mass. No camera, frame counter or coverage value enters the lattice.
// The hash returns a signed 32-bit integer, which crosses a call unboxed.
function hash(x: number, y: number, z: number): number {
  const h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
  const a = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return a ^ (a >>> 15);
}

// Noise reads its point from lattice[0..2] and writes its value to lattice[3], with the corner values after it.
// A double that crosses a call that is not inlined is boxed, and the per-cell path is larger than the optimizer
// inlines, so its samplers pass doubles in typed arrays. Generating a field then allocates nothing.
const lattice = new Float64Array(12);

function noise(): void {
  const x = lattice[0], y = lattice[1], z = lattice[2];
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  for (let c = 0; c < 8; c++) lattice[4 + c] = (hash(i + (c & 1), j + (c >> 1 & 1), k + (c >> 2)) >>> 0) / 4294967296;
  const u = smooth(x - i), v = smooth(y - j), w = smooth(z - k);
  const near = (lattice[4] * (1 - u) + lattice[5] * u) * (1 - v) + (lattice[6] * (1 - u) + lattice[7] * u) * v;
  const far = (lattice[8] * (1 - u) + lattice[9] * u) * (1 - v) + (lattice[10] * (1 - u) + lattice[11] * u) * v;
  lattice[3] = near * (1 - w) + far * w;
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
  const { budget } = options;
  if (budget !== undefined && budget !== true && !(Number.isSafeInteger(budget) && budget > 0)) {
    fail('atmosphere budget must be true or a positive integer number of cells');
  }
  const banks = fronts.map(({ center: [x, z], velocity: [vx, vz] = [0, 0], radius, coverage }) => {
    if (![x, z, vx, vz, radius].every(finite) || Math.fround(radius) <= 0 || !fraction(coverage)) {
      fail('atmosphere fronts need finite motion, positive radius and coverage in [0, 1]');
    }
    return { x, z, vx, vz, radius, coverage };
  });
  const [wx, wz] = wind, [ax, az] = acceleration;
  const low = position.map((x, i) => x - halfSize[i]), high = position.map((x, i) => x + halfSize[i]);
  const dx = 2 * halfSize[0] / width, dy = 2 * halfSize[1] / height, dz = 2 * halfSize[2] / depth;
  const cells = width * height * depth;
  const density = new Uint8Array(cells);
  // Without a budget the field is written in place in one call. With one, a second buffer holds the field in progress.
  const slice = budget === undefined ? cells : budget === true ? DEFAULT_BUDGET : budget;
  const back = budget === undefined ? density : new Uint8Array(cells);
  const volume = { size, position, halfSize, density, medium: { ...options.medium },
    receiveShadows: true, localLights: !!flash || localLightSteps !== undefined, localLightSteps };
  const lights: LightDesc[] = [options.sun];
  const point = flash && { ...flash.light, position: [0, 0, 0], intensity: 0 };
  const updateLight = point && { position: point.position, intensity: 0 };
  if (flash && point) {
    if (!finite(flash.start) || !finite(flash.duration) || Math.fround(flash.duration) <= 0
        || !finite(flash.light.intensity ?? 1) || (flash.light.intensity ?? 1) < 0) {
      fail('atmosphere flash requires finite start, positive duration and nonnegative intensity');
    }
    assertFiniteArray(flash.light.position, 3, 'atmosphere flash position');
    if (flash.velocity) assertFiniteArray(flash.velocity, 3, 'atmosphere flash velocity');
    lights.push(point);
  }

  // The weather at the requested time, which the queries read, and the weather of the field last started.
  const now: Weather = { time: NaN, driftX: 0, driftZ: 0, background: coverage, cx: new Float64Array(banks.length), cz: new Float64Array(banks.length) };
  const built: Weather = { time: NaN, driftX: 0, driftZ: 0, background: coverage, cx: new Float64Array(banks.length), cz: new Float64Array(banks.length) };
  // Times are kept in object fields, which V8 updates in place: a double stored in a closure variable may allocate.
  const field = { time: NaN };
  let cursor = 0, dirty = false, revision = 0;
  const published = new WeakMap<WeatherTarget, { revision: number; volume: number; flash: number; time: number }>();

  // The samplers read the point x, y, z from at[0..2] and write coverage to at[3] and density to at[4] (see `lattice`).
  const at = new Float64Array(5);

  function cover(state: Weather): void {
    const x = at[0], z = at[2];
    let clear = 1 - state.background;
    for (let i = 0; i < banks.length; i++) {
      const bank = banks[i];
      const u = (x - state.cx[i]) / bank.radius, v = (z - state.cz[i]) / bank.radius;
      clear *= 1 - bank.coverage * smooth(Math.max(0, 1 - u * u - v * v));
    }
    at[3] = 1 - clear;
  }

  function sample(state: Weather): void {
    const x = at[0], y = at[1], z = at[2];
    if (y < cloudBase) {
      at[4] = fog * smooth(clamp((cloudBase - y) / (cloudBase - low[1])));
      return;
    }
    at[4] = 0;
    if (y >= cloudTop) return;
    cover(state);
    const cloud = at[3];
    if (cloud === 0) return;
    const h = (y - cloudBase) / (cloudTop - cloudBase);
    const profile = smooth(Math.min(1, Math.min(h, 1 - h) * 4));
    if (detailSize === 0) {
      at[4] = profile * cloud;
      return;
    }
    const u = (x - state.driftX) / detailSize, v = y / detailSize, w = (z - state.driftZ) / detailSize;
    lattice[0] = u; lattice[1] = v; lattice[2] = w;
    noise();
    const coarse = lattice[3];
    lattice[0] = u * 2.13; lattice[1] = v * 2.13; lattice[2] = w * 2.13;
    noise();
    const shape = 0.7 * coarse + 0.3 * lattice[3];
    at[4] = profile * cloud * smooth(clamp(shape + 0.15 + 0.35 * cloud));
  }

  function coverageAt(x: number, z: number): number {
    at[0] = x; at[2] = z;
    cover(now);
    return at[3];
  }

  function densityAt(x: number, y: number, z: number): number {
    if (x < low[0] || x > high[0] || y < low[1] || y > high[1] || z < low[2] || z > high[2]) return 0;
    at[0] = x; at[1] = y; at[2] = z;
    sample(now);
    return at[4];
  }

  function seek(t: number): void {
    if (!finite(t)) fail('atmosphere time must be finite');
    if (now.time === t) return;
    const x = t * (wx + 0.5 * ax * t), z = t * (wz + 0.5 * az * t);
    now.driftX = x; now.driftZ = z; now.background = clamp(coverage + growth * t);
    for (let i = 0; i < banks.length; i++) {
      const bank = banks[i];
      now.cx[i] = bank.x + x + bank.vx * t;
      now.cz[i] = bank.z + z + bank.vz * t;
    }
    if (flash && point) {
      const age = Math.max(0, Math.min(t - flash.start, flash.duration));
      point.intensity = age > 0 && age < flash.duration ? (flash.light.intensity ?? 1) * Math.sin(Math.PI * age / flash.duration) ** 2 : 0;
      for (let i = 0; i < 3; i++) point.position[i] = flash.light.position[i] + age * (flash.velocity?.[i] ?? 0);
    }
    now.time = t;
  }

  // Whether the requested weather moves any input of the field last started.
  function moved(): boolean {
    if (now.background !== built.background || (detailSize > 0 && (now.driftX !== built.driftX || now.driftZ !== built.driftZ))) return true;
    for (let i = 0; i < banks.length; i++) if (now.cx[i] !== built.cx[i] || now.cz[i] !== built.cz[i]) return true;
    return false;
  }

  function begin(): void {
    built.time = now.time; built.driftX = now.driftX; built.driftZ = now.driftZ; built.background = now.background;
    built.cx.set(now.cx); built.cz.set(now.cz);
    cursor = 0; dirty = false;
  }

  // Generate at most `limit` cells of the field in progress, starting one for the requested time if none is.
  // A field in progress is finished before a newer time starts, so a steadily advancing time still publishes.
  // A complete field replaces the published one in a single step, so no scene ever receives a partial field.
  function step(limit: number): void {
    if (cursor === cells) {
      if (field.time === now.time) return;
      if (!moved()) {
        field.time = now.time;
        return;
      }
      begin();
    }
    const end = Math.min(cells, cursor + limit);
    let i = cursor, l = i % width, j = Math.floor(i / width) % height, k = Math.floor(i / (width * height));
    while (i < end) {
      at[0] = low[0] + (l + 0.5) * dx; at[1] = low[1] + (j + 0.5) * dy; at[2] = low[2] + (k + 0.5) * dz;
      sample(built);
      const value = Math.round(255 * at[4]);
      if (density[i] !== value) dirty = true;
      back[i++] = value;
      if (++l === width) {
        l = 0;
        if (++j === height) { j = 0; k++; }
      }
    }
    cursor = end;
    if (cursor < cells) return;
    if (dirty) {
      if (back !== density) density.set(back);
      revision++;
    }
    field.time = built.time;
  }

  // The field for time zero is complete at creation, whatever the budget.
  seek(0);
  begin();
  step(cells);
  return {
    volume, lights, coverageAt, densityAt,
    get fieldTime() { return field.time; },
    get pendingCells() { return cells - cursor; },
    update(seconds, scene, volumeIndex = 0, flashIndex = 1) {
      seek(seconds);
      step(slice);
      if (!scene || scene.destroyed) return 0;
      let state = published.get(scene);
      if (!state) {
        state = { revision: -1, volume: -1, flash: -1, time: NaN };
        published.set(scene, state);
      }
      let bytes = 0;
      if (state.revision !== revision || state.volume !== volumeIndex) {
        scene.volumes[volumeIndex].write(density);
        state.revision = revision;
        state.volume = volumeIndex;
        bytes = density.byteLength;
      }
      if (point && (state.time !== seconds || state.flash !== flashIndex)) {
        updateLight!.intensity = point.intensity;
        scene.lights[flashIndex].set(updateLight!);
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
        at[0] = from[0] + x * t; at[1] = from[1] + y * t; at[2] = from[2] + z * t;
        sample(now);
        sum += at[4];
      }
      return Math.exp(-volume.medium.extinction * sum * dt * Math.hypot(x, y, z));
    },
  };
}
