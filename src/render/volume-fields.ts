import { fail } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { VolumeDensityRegion, VolumeGridSize } from './volume-density.ts';
import type { VolumeHook } from './volume-hook.ts';

/** @experimental */
export interface VolumeMedium {
  /** Linear RGB scattering albedo in [0, 1]. */
  scattering: ArrayLike<number>;
  /** Extinction in inverse metres at full grid density. */
  extinction: number;
  /** Henyey–Greenstein asymmetry, strictly between -1 and 1. */
  anisotropy?: number;
  /** Linear RGB emission per metre at full grid density. */
  emission?: ArrayLike<number>;
}

/** @experimental */
export interface VolumePose {
  position: ArrayLike<number>;
  /** Positive half-width, half-height and half-depth in metres. */
  halfSize: ArrayLike<number>;
  /** Quaternion in [x, y, z, w] order. The default is identity. */
  rotation?: ArrayLike<number>;
}

/** @experimental Volumetric media are unqualified in 0.7.0. */
export interface VolumeDesc extends VolumePose {
  name?: string;
  size: VolumeGridSize;
  medium: VolumeMedium;
  density?: Uint8Array;
  detail?: VolumeDetail;
  /** Apply the first directional light's shadow cascades where the quality tier provides them. */
  receiveShadows?: boolean;
  /** Illuminate the medium with the scene's point and spot lights. */
  localLights?: boolean;
  /**
   * With localLights enabled, sample point and spot lighting at this many evenly spaced midpoints along
   * the visible ray (integer 1–64). Omit to keep the tier's original cadence. Independent of sun shadows.
   */
  localLightSteps?: number;
  /**
   * With localLights enabled, a point or spot light that holds a shadow view casts it in this volume, one comparison tap
   * per light sample. Default false. No view is added: a light without one stays unshadowed.
   */
  localLightShadows?: boolean;
  /**
   * The light that reaches the medium from all around, linear RGB, each 0 or more: it replaces the environment's
   * ambient light in this box. For a room that the sky does not reach. Absent: the environment's.
   */
  ambient?: ArrayLike<number>;
  /** Enable volume transport through refracting glass in this scene. */
  glass?: boolean;
  /**
   * The light channels this box takes, bit i for channel i, as an instance's lightMask: a light reaches the medium when
   * `channels & lightMask` is not 0. It holds for the sun and, with localLights, for point and spot lights, whose shader
   * reads it only in a box that was made with a lightMask. Default: every channel.
   */
  lightMask?: number;
  /**
   * Clear air before the eye, `[from, to]` in metres with 0 ≤ from < to: the medium is absent up to `from` metres from
   * the eye and starts smoothly up to `to`. Under an orthographic camera the distance is the view depth. Default none.
   */
  nearFade?: ArrayLike<number>;
  /**
   * A medium that is a function, from `volumeHook` of `zorzajs/volume-hooks`: it gives extinction, colour and glow at
   * every point in place of `medium`, of which only `anisotropy` then counts. Set it with that entry's `volume`.
   */
  hook?: VolumeHook;
}

const ALL_LIGHTS = 0xffffffff;

/** @experimental */
export interface VolumeDetail {
  readonly size: VolumeGridSize;
  readonly density: Uint8Array;
  /** Detail repetitions per metre. Zero disables detail. */
  scale: number;
  /** Tile offsets, expressed as fractions of a repeat. */
  scroll?: ArrayLike<number>;
}

export interface DensityWriter {
  write(bytes: Uint8Array, region?: VolumeDensityRegion): number;
}

export interface VolumeStorage {
  readonly fields: readonly VolumeField<DensityWriter>[];
  readonly caps: VolumeCapabilities;
  uploadBytes: number;
}

/** @experimental */
export interface VolumeCapabilities {
  /** The composite and low-resolution targets can represent HDR radiance. */
  readonly hdr: boolean;
  /** This quality tier can sample the first directional light's shadow cascades. */
  readonly receiveShadows: boolean;
  /** This quality tier draws point and spot shadow views, so `localLightShadows` takes effect. */
  readonly localLightShadows: boolean;
  /** Refracting glass in this scene includes volume transport. */
  readonly glass: boolean;
  /** Blended items can opt in to transport between the viewer and each fragment. */
  readonly fade: boolean;
  /** The volume pass runs before blended surfaces. */
  readonly beforeBlended: boolean;
}

const ZERO = [0, 0, 0];

function check3(a: ArrayLike<number> | undefined, lo: number, hi: number, strictLo = false): boolean {
  if (a?.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    if (!(Number.isFinite(Math.fround(a[i])) && a[i] <= hi && (strictLo ? Math.fround(a[i]) > lo : a[i] >= lo))) return false;
  }
  return true;
}

/** One box, its medium and its backend density storage. */
export class VolumeField<Texture extends DensityWriter> {
  readonly density: Texture;
  readonly detail: Texture | null;
  /** The caller-owned detail controls, live between frames. */
  readonly detailSettings: VolumeDetail | null;
  readonly receiveShadows: boolean;
  readonly localLights: boolean;
  readonly localLightSteps: number;
  readonly localLightShadows: boolean;
  /** Box-to-world includes half extents. Its columns give the three world half axes. */
  readonly box = mat4.create();
  /** World-to-grid, where the box runs from -1 to 1 on each axis. */
  readonly worldToBox = mat4.create();
  /** Two vec4s: scattering | extinction, emission | anisotropy. */
  readonly medium = new Float32Array(8);
  /** VolumeDesc.ambient, while `ownAmbient`. */
  readonly ambient = new Float32Array(3);
  ownAmbient = false;
  /** Grid texels per box unit on each axis over the texels along the grid's diagonal (writeVolumeParameters). */
  readonly chord = new Float32Array(3);
  readonly name?: string;
  /** VolumeDesc.lightMask. */
  lightMask = ALL_LIGHTS;
  /** Whether the march tests each point and spot light against lightMask (march variant 16). */
  readonly maskLocal: boolean;
  /** VolumeDesc.nearFade, while `ownNearFade`. */
  readonly nearFade = new Float32Array(2);
  ownNearFade = false;
  /** Whether the march fades the medium near the eye (march variant 32): a box made with a nearFade. */
  readonly faded: boolean;
  readonly hook?: VolumeHook;
  /** Names the box in errors. */
  private readonly label: string;
  readonly halfSize = new Float64Array(3);
  readonly rotation = new Float64Array(4);

  constructor(desc: VolumeDesc, density: Texture, detail: Texture | null = null, index = 0) {
    this.name = desc.name;
    this.label = `volume ${desc.name ?? index}`;
    this.density = density;
    this.detail = detail;
    const { width, height, depth } = desc.size, diagonal = Math.hypot(width, height, depth);
    this.chord[0] = width * 0.5 / diagonal; this.chord[1] = height * 0.5 / diagonal; this.chord[2] = depth * 0.5 / diagonal;
    this.detailSettings = desc.detail ?? null;
    this.receiveShadows = desc.receiveShadows === true;
    this.localLights = desc.localLights === true;
    const steps = desc.localLightSteps;
    if (steps !== undefined) {
      if (!this.localLights) fail('volume localLightSteps requires localLights: true');
      if (!Number.isInteger(steps) || steps < 1 || steps > 64) fail('volume localLightSteps must be an integer in [1, 64]');
    }
    this.localLightSteps = steps ?? 0;
    this.localLightShadows = desc.localLightShadows === true;
    if (this.localLightShadows && !this.localLights) fail('volume localLightShadows requires localLights: true');
    this.setPose(desc);
    this.setMedium(desc.medium);
    this.setAmbient(desc.ambient);
    this.maskLocal = this.localLights && desc.lightMask !== undefined;
    if (desc.lightMask !== undefined) this.setLightMask(desc.lightMask);
    this.hook = desc.hook;
    this.faded = desc.nearFade !== undefined;
    if (desc.nearFade !== undefined) this.setNearFade(desc.nearFade);
  }

  setNearFade(value: ArrayLike<number> | null | undefined): void {
    const own = value !== undefined && value !== null;
    if (own && !(value.length === 2 && value[0] >= 0 && Math.fround(value[1]) > Math.fround(value[0]) && Number.isFinite(Math.fround(value[1])))) {
      fail(`${this.label}: nearFade must be [from, to] in metres with 0 <= from < to`);
    }
    if (own && !this.faded) fail(`${this.label}: give nearFade in the VolumeDesc to set it later`);
    if (own) this.nearFade.set(value);
    this.ownNearFade = own;
  }

  setLightMask(value: number): void {
    if (!(Number.isInteger(value) && value >= 0 && value <= ALL_LIGHTS)) fail(`${this.label}: lightMask must be an integer from 0 to ${ALL_LIGHTS}`);
    if (this.localLights && !this.maskLocal && value !== ALL_LIGHTS) {
      fail(`${this.label}: its point and spot lights read a lightMask only when the VolumeDesc has one; give lightMask there to change it later`);
    }
    this.lightMask = value;
  }

  setAmbient(value: ArrayLike<number> | null | undefined): void {
    const own = value !== undefined && value !== null;
    if (own && !check3(value, 0, Infinity)) fail('volume ambient must be three finite linear RGB values, each 0 or more');
    if (own) this.ambient.set(value);
    this.ownAmbient = own;
  }

  /**
   * Both backends specialize cascades (1), local lights (2), independent local samples (4), local shadows (8), mask
   * (16), near (32), radius (64); a hook's id sits above them.
   */
  marchVariant(shadowMaps: boolean, localShadowMaps = false, sizedLights = false): number {
    return (shadowMaps && this.receiveShadows ? 1 : 0) | (this.localLights ? 2 : 0) | (this.localLightSteps > 0 ? 4 : 0)
      | (localShadowMaps && this.localLightShadows ? 8 : 0) | (this.maskLocal ? 16 : 0)
      | (this.faded ? 32 : 0) | (sizedLights && this.localLights ? 64 : 0) | (this.hook?.id ?? 0) << 7;
  }

  setPose(pose: VolumePose): void {
    const { position, halfSize, rotation } = pose;
    if (!check3(position, -Infinity, Infinity) || !check3(halfSize, 0, Infinity, true)) {
      fail('volume pose requires a finite position and positive finite half size');
    }
    const q = trialRotation;
    if (rotation === this.rotation) {
      q.set(this.rotation);
    } else if (rotation !== undefined) {
      const length = Math.hypot(rotation[0], rotation[1], rotation[2], rotation[3]);
      if (!(rotation.length === 4 && length > 0 && Number.isFinite(length))) fail('volume rotation must be a nonzero finite quaternion');
      for (let i = 0; i < 4; i++) q[i] = rotation[i] / length;
    } else {
      q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1;
    }
    // Keep the new transforms in scratch until both matrices are representable.
    const box = trialBox, inverse = trialInverse;
    mat4.fromTRS(box, position, q, 1);
    for (let axis = 0; axis < 3; axis++) {
      const column = 4 * axis, scale = halfSize[axis];
      box[column] *= scale; box[column + 1] *= scale; box[column + 2] *= scale;
    }
    let valid = mat4.invert(inverse, box);
    for (let k = 0; k < 16; k++) if (!Number.isFinite(inverse[k])) valid = false;
    if (!valid) fail('volume pose cannot be represented by an invertible matrix');
    this.rotation.set(q);
    this.halfSize.set(halfSize);
    this.box.set(box);
    this.worldToBox.set(inverse);
  }

  setMedium(value: VolumeMedium): void {
    if (value == null) fail('volume medium is required');
    const { scattering, extinction, anisotropy = 0, emission = ZERO } = value;
    if (!(check3(scattering, 0, 1) && check3(emission, 0, Infinity) && extinction >= 0
      && Number.isFinite(Math.fround(extinction)) && Math.abs(Math.fround(anisotropy)) < 1)) {
      fail('volume medium requires finite scattering, extinction, emission and anisotropy');
    }
    // A hooked box's function replaces the rest, so a value set here would change nothing.
    if (this.hook && (extinction || scattering[0] || scattering[1] || scattering[2] || emission[0] || emission[1] || emission[2])) {
      fail(`${this.label}: its medium is the volume hook's; change it with the description's set(values). Only anisotropy can be set here`);
    }
    const out = this.medium;
    out[0] = scattering[0]; out[1] = scattering[1]; out[2] = scattering[2]; out[3] = extinction;
    out[4] = emission[0]; out[5] = emission[1]; out[6] = emission[2]; out[7] = anisotropy;
  }
}
const trialRotation = new Float64Array(4);
const trialBox = mat4.create(), trialInverse = mat4.create();

export interface VolumeVisibility {
  readonly indices: Uint32Array;
  readonly depths: Float64Array;
  count: number;
}

export function createVolumeVisibility(capacity: number): VolumeVisibility {
  return { indices: new Uint32Array(capacity), depths: new Float64Array(capacity), count: 0 };
}

/** Cull boxes against the actual projection, then sort their centres far to near. */
export function prepareVolumes(out: VolumeVisibility, fields: readonly VolumeField<DensityWriter>[], camera: Camera): void {
  const view = camera.view, planes = camera.planes;
  const { indices, depths } = out;
  let count = 0;
  volume: for (let i = 0; i < fields.length; i++) {
    const field = fields[i], b = field.box, x = b[12], y = b[13], z = b[14];
    for (let p = 0; p < planes.length; p += 4) {
      const nx = planes[p], ny = planes[p + 1], nz = planes[p + 2];
      const radius = Math.abs(nx * b[0] + ny * b[1] + nz * b[2])
        + Math.abs(nx * b[4] + ny * b[5] + nz * b[6])
        + Math.abs(nx * b[8] + ny * b[9] + nz * b[10]);
      if (nx * x + ny * y + nz * z + planes[p + 3] < -radius) continue volume;
    }
    const depth = -(view[2] * x + view[6] * y + view[10] * z + view[14]);
    let j = count;
    while (j > 0 && depths[j - 1] < depth) {
      indices[j] = indices[j - 1];
      depths[j] = depths[j - 1];
      j--;
    }
    indices[j] = i;
    depths[j] = depth;
    count++;
  }
  out.count = count;
}
