import { F_CAMERA, F_INV_VIEW_PROJ, F_PROJ, F_VIEW, F_VIEW_PROJ } from './material-layout.ts';
import { L_COLOR, L_DIR, L_INFO, LIGHT_FLOATS, type LightList } from './lights.ts';
import type { Fog } from './fog.ts';
import type { DensityWriter, VolumeField } from './volume-fields.ts';
import {
  C_PROJECTION_DEPTH, C_SIZE, C_TILT, V_AMBIENT, V_CAMERA_FORWARD, V_CHORD, V_DETAIL, V_EMISSION, V_FOG, V_INVERSE_VIEW_PROJECTION,
  V_MARCH, V_SCATTERING, V_SIZE, V_SUN_COLOR, V_SUN_DIRECTION, V_WORLD_TO_BOX,
} from './volume-layout.ts';

export { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS } from './volume-layout.ts';

export interface VolumeLighting {
  readonly lights: LightList;
  readonly layers: Float32Array;
  readonly fog: Fog | null;
}

export interface VolumeFrame {
  readonly uniform: Float32Array;
  fullWidth: number;
  fullHeight: number;
  marchWidth: number;
  marchHeight: number;
  ambient: boolean;
  ditherSeed: number;
  steps: number;
  lightSteps: number;
  near: number;
  /**
   * Where the depth the pass reads is the first of four samples: how many pixels above the pixel's centre it stands
   * (it also stands an eighth of a pixel left of it). Absent with one sample.
   */
  readonly sampleRise?: number;
}

/**
 * Full-resolution scissor around the projected box, with one low-resolution texel of guard for tent filtering.
 * The view-projection here is the same jittered matrix used by the shaders. A box that crosses the near plane uses
 * the complete viewport because projecting only its original corners cannot bound the clipped polygon there.
 */
export function volumeCompositeRect(out: Int32Array, box: ArrayLike<number>, f: VolumeFrame): boolean {
  const { uniform: m, fullWidth: width, fullHeight: height } = f;
  const p = F_VIEW_PROJ;
  let left = 1, right = 0, top = 1, bottom = 0;
  for (let i = 0; i < 8; i++) {
    const a = i & 1 ? 1 : -1, b = i & 2 ? 1 : -1, c = i & 4 ? 1 : -1;
    const x = box[12] + box[0] * a + box[4] * b + box[8] * c;
    const y = box[13] + box[1] * a + box[5] * b + box[9] * c;
    const z = box[14] + box[2] * a + box[6] * b + box[10] * c;
    const w = m[p + 3] * x + m[p + 7] * y + m[p + 11] * z + m[p + 15];
    if (w <= 0 || m[p + 2] * x + m[p + 6] * y + m[p + 10] * z + m[p + 14] > w) {
      return false;
    }
    const u = 0.5 + 0.5 * (m[p] * x + m[p + 4] * y + m[p + 8] * z + m[p + 12]) / w;
    const v = 0.5 - 0.5 * (m[p + 1] * x + m[p + 5] * y + m[p + 9] * z + m[p + 13]) / w;
    left = Math.min(left, u); right = Math.max(right, u);
    top = Math.min(top, v); bottom = Math.max(bottom, v);
  }
  const padX = Math.ceil(width / f.marchWidth) + 1, padY = Math.ceil(height / f.marchHeight) + 1;
  const x = Math.max(0, Math.min(width, Math.floor(left * width) - padX));
  const y = Math.max(0, Math.min(height, Math.floor(top * height) - padY));
  out[0] = x; out[1] = y;
  out[2] = Math.max(0, Math.min(width, Math.ceil(right * width) + padX) - x);
  out[3] = Math.max(0, Math.min(height, Math.ceil(bottom * height) + padY) - y);
  return out[2] < width || out[3] < height;
}

/**
 * Cover all low-resolution taps that compositing and temporal stabilization can read.
 * Bounds are expressed from the top left on both backends.
 */
export function volumeMarchRect(out: Int32Array, composite: Int32Array, frame: VolumeFrame): void {
  const x = frame.marchWidth / frame.fullWidth, y = frame.marchHeight / frame.fullHeight;
  out[0] = Math.max(0, Math.floor(composite[0] * x - 1.5));
  out[1] = Math.max(0, Math.floor(composite[1] * y - 1.5));
  out[2] = Math.min(frame.marchWidth, Math.ceil((composite[0] + composite[2]) * x + 1.5)) - out[0];
  out[3] = Math.min(frame.marchHeight, Math.ceil((composite[1] + composite[3]) * y + 1.5)) - out[1];
}

/**
 * Whether a frame's projection has the tilted near plane of a clipped view (view-clip.ts): a perspective with
 * proj[2][2] below zero, which no other camera of the engine writes.
 */
function clipped(u: Float32Array): boolean {
  return u[F_PROJ + 10] < 0 && u[F_PROJ + 11] === -1;
}

/**
 * One box's march block (volume-layout.ts VolumeStruct), shared by the WGSL and GLSL passes. Only the independently
 * sampled local-light variant reads ambient.x. Other variants leave that word untouched.
 */
export function writeVolumeParameters(
  out: Float32Array, field: VolumeField<DensityWriter>, frame: VolumeFrame, lighting: VolumeLighting,
): void {
  for (let i = 0; i < 16; i++) out[V_INVERSE_VIEW_PROJECTION + i] = frame.uniform[F_INV_VIEW_PROJ + i];
  out.set(field.worldToBox, V_WORLD_TO_BOX);
  // The near fade rides in the bottom row of worldToBox, which the march never reads of an affine transform. Without a
  // value the fade ends before the eye.
  if (field.faded) {
    out[V_WORLD_TO_BOX + 3] = field.ownNearFade ? field.nearFade[0] : -2;
    out[V_WORLD_TO_BOX + 7] = field.ownNearFade ? field.nearFade[1] : -1;
  }
  // field.medium: scattering | extinction, then emission | anisotropy.
  const medium = field.medium;
  for (let i = 0; i < 4; i++) {
    out[V_SCATTERING + i] = medium[i];
    out[V_EMISSION + i] = medium[4 + i];
  }
  const light = lighting.lights.directionalCount > 0 ? lighting.lights.directional[0] : -1;
  const sun = V_SUN_DIRECTION, sunColor = V_SUN_COLOR;
  // A sun outside the box's light channels is no sun to it. A box with every channel takes it whatever its channels are.
  if (light >= 0 && light < lighting.lights.count
    && (field.lightMask === 0xffffffff || (lighting.lights.u32[light * LIGHT_FLOATS + L_INFO + 3] & field.lightMask) !== 0)) {
    const { f32, u32 } = lighting.lights, o = light * LIGHT_FLOATS;
    const strength = lighting.layers[u32[o + L_INFO + 1]];
    out[sun] = -f32[o + L_DIR]; out[sun + 1] = -f32[o + L_DIR + 1]; out[sun + 2] = -f32[o + L_DIR + 2]; out[sun + 3] = strength > 0 ? 1 : 0;
    out[sunColor] = f32[o + L_COLOR] * strength; out[sunColor + 1] = f32[o + L_COLOR + 1] * strength;
    out[sunColor + 2] = f32[o + L_COLOR + 2] * strength;
    out[sunColor + 3] = field.receiveShadows ? u32[o + L_INFO + 2] : 0;
  } else {
    out.fill(0, sun, sun + 4);
    out.fill(0, sunColor, sunColor + 4);
  }
  if (field.localLightSteps > 0) out[V_AMBIENT] = field.localLightSteps;
  out[V_AMBIENT + 3] = frame.ambient && !field.ownAmbient ? 1 : 0;
  // The mask in two halves, which an f32 holds exactly, for march variants with bit 16; others leave the words.
  if (field.maskLocal) {
    out[V_AMBIENT + 1] = field.lightMask & 0xffff;
    out[V_AMBIENT + 2] = field.lightMask >>> 16;
  }
  // A box with its own ambient light: the march adds scattering × ambient × density × extinction per metre for the
  // cube's, which is what an emission of that size per unit of density adds. No march text or binding changes.
  if (field.ownAmbient) for (let i = 0; i < 3; i++) out[V_EMISSION + i] += medium[i] * medium[3] * field.ambient[i];
  const fog = lighting.fog;
  if (fog !== null && fog.space === 'hdr') {
    out[V_FOG] = fog.color[0]; out[V_FOG + 1] = fog.color[1]; out[V_FOG + 2] = fog.color[2]; out[V_FOG + 3] = fog.density;
  } else {
    out.fill(0, V_FOG, V_FOG + 4);
  }
  const forward = V_CAMERA_FORWARD;
  out[forward] = -frame.uniform[F_VIEW + 2]; out[forward + 1] = -frame.uniform[F_VIEW + 6]; out[forward + 2] = -frame.uniform[F_VIEW + 10];
  out[V_SIZE] = frame.fullWidth; out[V_SIZE + 1] = frame.fullHeight; out[V_SIZE + 2] = frame.marchWidth; out[V_SIZE + 3] = frame.marchHeight;
  out[V_MARCH] = frame.steps; out[V_MARCH + 1] = frame.lightSteps; out[V_MARCH + 2] = frame.ditherSeed; out[V_MARCH + 3] = frame.near;
  // A clipped view's near plane is tilted (view-clip.ts, which alone makes proj[2][2] negative): each ray finds the
  // view depth it starts at from where it starts.
  const u = frame.uniform;
  if (clipped(u)) {
    out[forward + 3] = -(out[forward] * u[F_CAMERA] + out[forward + 1] * u[F_CAMERA + 1] + out[forward + 2] * u[F_CAMERA + 2]);
    out[V_MARCH + 3] = frame.sampleRise === undefined ? -1 : -2;
  }
  const detail = field.detailSettings, scroll = detail?.scroll;
  const scale = detail?.scale ?? 0;
  out[V_DETAIL] = scroll ? scroll[0] % 1 || 0 : 0;
  out[V_DETAIL + 1] = scroll ? scroll[1] % 1 || 0 : 0;
  out[V_DETAIL + 2] = scroll ? scroll[2] % 1 || 0 : 0;
  out[V_DETAIL + 3] = Number.isFinite(Math.fround(scale)) && scale > 0 ? scale : 0;
  // The steps follow the grid texels a ray crosses, the tier's count on the diagonal; detail noise, finer than the
  // grid, keeps the count. Otherwise allow at least eight samples on a thin chord, enough for the
  // shadow cadence. Explicit local-light samples span their own intervals and never raise this floor.
  out[V_CHORD] = field.chord[0] * frame.steps; out[V_CHORD + 1] = field.chord[1] * frame.steps; out[V_CHORD + 2] = field.chord[2] * frame.steps;
  out[V_CHORD + 3] = out[V_DETAIL + 3] > 0 ? 0 : Math.min(frame.steps, Math.max(8, frame.lightSteps));
}

/**
 * For a clipped view's march of \`f.marchWidth\` × \`f.marchHeight\` pixels counted from the bottom: the three numbers
 * whose dot with (pixel, 1) is 1 / the view depth the pixel's ray starts at, where the tilted near plane lies (z = 1).
 * Zeros for any other view.
 */
export function volumeNearPlane(out: Float32Array, f: VolumeFrame): Float32Array {
  const u = f.uniform;
  if (!clipped(u)) return out.fill(0);
  const a = u[F_PROJ + 2] / u[F_PROJ], b = u[F_PROJ + 6] / u[F_PROJ + 5], per = 1 / u[F_PROJ + 14];
  out[0] = -a * (2 / f.marchWidth) * per;
  out[1] = -b * (2 / f.marchHeight) * per;
  out[2] = (1 + u[F_PROJ + 10] - a * (u[F_PROJ + 8] - 1) - b * (u[F_PROJ + 9] - 1)) * per;
  return out;
}

/** The composite's block (volume-layout.ts CompositeStruct). */
export function writeVolumeComposite(out: Float32Array, frame: VolumeFrame): void {
  out[C_SIZE] = frame.fullWidth; out[C_SIZE + 1] = frame.fullHeight; out[C_SIZE + 2] = frame.marchWidth; out[C_SIZE + 3] = frame.marchHeight;
  out[C_PROJECTION_DEPTH] = frame.uniform[F_PROJ + 14]; out[C_PROJECTION_DEPTH + 1] = frame.uniform[F_PROJ + 15];
  out[C_PROJECTION_DEPTH + 2] = frame.uniform[F_PROJ + 10]; out[C_PROJECTION_DEPTH + 3] = frame.uniform[F_PROJ + 11];
  const u = frame.uniform, tilted = clipped(u);
  out[C_TILT] = tilted ? u[F_PROJ + 2] / u[F_PROJ] : 0; out[C_TILT + 1] = tilted ? u[F_PROJ + 6] / u[F_PROJ + 5] : 0;
  out[C_TILT + 2] = tilted ? u[F_PROJ + 8] : 0; out[C_TILT + 3] = tilted ? u[F_PROJ + 9] : 0;
  // A tilted plane's depth is that of the ray it was taken on: the composite reads its depths on the sample's ray.
  if (tilted && frame.sampleRise !== undefined) {
    out[C_TILT + 2] -= 0.25 / frame.fullWidth;
    out[C_TILT + 3] += 2 * frame.sampleRise / frame.fullHeight;
  }
}
