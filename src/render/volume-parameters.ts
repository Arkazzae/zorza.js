import { F_INV_VIEW_PROJ, F_PROJ, F_TIME, F_VIEW } from './frame-uniforms.ts';
import { L_COLOR, L_DIR, L_INFO, LIGHT_FLOATS, type LightList } from './lights.ts';
import type { Fog } from './fog.ts';
import type { DensityWriter, VolumeField } from './volume-fields.ts';

export const VOLUME_UNIFORM_FLOATS = 72;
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
  steps: number;
  lightSteps: number;
  near: number;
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
  out[64] = frame.steps; out[65] = frame.lightSteps; out[66] = (frame.uniform[F_TIME + 2] % 64) / 64; out[67] = frame.near;
  const detail = field.detailSettings, scroll = detail?.scroll;
  const scale = detail?.scale ?? 0;
  out[68] = scroll ? scroll[0] % 1 || 0 : 0;
  out[69] = scroll ? scroll[1] % 1 || 0 : 0;
  out[70] = scroll ? scroll[2] % 1 || 0 : 0;
  out[71] = Number.isFinite(Math.fround(scale)) && scale > 0 ? scale : 0;
}

export function writeVolumeComposite(out: Float32Array, frame: VolumeFrame): void {
  out[0] = frame.fullWidth; out[1] = frame.fullHeight; out[2] = frame.marchWidth; out[3] = frame.marchHeight;
  out[4] = frame.uniform[F_PROJ + 14]; out[5] = frame.uniform[F_PROJ + 15];
  out[6] = frame.uniform[F_PROJ + 10]; out[7] = frame.uniform[F_PROJ + 11];
}
