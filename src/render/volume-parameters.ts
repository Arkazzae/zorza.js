import { F_INV_VIEW_PROJ, F_PROJ, F_VIEW, F_VIEW_PROJ } from './frame-uniforms.ts';
import { L_COLOR, L_DIR, L_INFO, LIGHT_FLOATS, type LightList } from './lights.ts';
import type { Fog } from './fog.ts';
import type { DensityWriter, VolumeField } from './volume-fields.ts';

export const VOLUME_UNIFORM_FLOATS = 76;
export const COMPOSITE_UNIFORM_FLOATS = 8;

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

/** Frame block layout shared by the WGSL and GLSL passes. */
export function writeVolumeParameters(
  out: Float32Array, field: VolumeField<DensityWriter>, frame: VolumeFrame, lighting: VolumeLighting,
): void {
  for (let i = 0; i < 16; i++) out[i] = frame.uniform[F_INV_VIEW_PROJ + i];
  out.set(field.worldToBox, 16);
  out.set(field.medium, 32);
  const light = lighting.lights.directionalCount > 0 ? lighting.lights.directional[0] : -1;
  if (light >= 0 && light < lighting.lights.count) {
    const { f32, u32 } = lighting.lights, o = light * LIGHT_FLOATS;
    const strength = lighting.layers[u32[o + L_INFO + 1]];
    out[40] = -f32[o + L_DIR]; out[41] = -f32[o + L_DIR + 1]; out[42] = -f32[o + L_DIR + 2]; out[43] = strength > 0 ? 1 : 0;
    out[44] = f32[o + L_COLOR] * strength; out[45] = f32[o + L_COLOR + 1] * strength; out[46] = f32[o + L_COLOR + 2] * strength;
    out[47] = field.receiveShadows ? u32[o + L_INFO + 2] : 0;
  } else {
    out.fill(0, 40, 48);
  }
  out[51] = frame.ambient ? 1 : 0;
  const fog = lighting.fog;
  if (fog !== null && fog.space === 'hdr') {
    out[52] = fog.color[0]; out[53] = fog.color[1]; out[54] = fog.color[2]; out[55] = fog.density;
  } else {
    out.fill(0, 52, 56);
  }
  out[56] = -frame.uniform[F_VIEW + 2]; out[57] = -frame.uniform[F_VIEW + 6]; out[58] = -frame.uniform[F_VIEW + 10];
  out[60] = frame.fullWidth; out[61] = frame.fullHeight; out[62] = frame.marchWidth; out[63] = frame.marchHeight;
  out[64] = frame.steps; out[65] = frame.lightSteps; out[66] = frame.ditherSeed; out[67] = frame.near;
  const detail = field.detailSettings, scroll = detail?.scroll;
  const scale = detail?.scale ?? 0;
  out[68] = scroll ? scroll[0] % 1 || 0 : 0;
  out[69] = scroll ? scroll[1] % 1 || 0 : 0;
  out[70] = scroll ? scroll[2] % 1 || 0 : 0;
  out[71] = Number.isFinite(Math.fround(scale)) && scale > 0 ? scale : 0;
  // The steps follow the grid texels a ray crosses, the tier's count on the diagonal; detail noise, finer than the
  // grid, keeps the count.
  out[72] = field.chord[0] * frame.steps; out[73] = field.chord[1] * frame.steps; out[74] = field.chord[2] * frame.steps;
  out[75] = out[71] > 0 ? 0 : 1;
}

export function writeVolumeComposite(out: Float32Array, frame: VolumeFrame): void {
  out[0] = frame.fullWidth; out[1] = frame.fullHeight; out[2] = frame.marchWidth; out[3] = frame.marchHeight;
  out[4] = frame.uniform[F_PROJ + 14]; out[5] = frame.uniform[F_PROJ + 15];
  out[6] = frame.uniform[F_PROJ + 10]; out[7] = frame.uniform[F_PROJ + 11];
}
