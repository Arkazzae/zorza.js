// The GLSL twin of shaders/lamp-decay.wgsl.ts.

import { LIGHT_POINT } from '../../src/render/lights.ts';
import { editText } from '../edit-text.ts';
import { LAMP_COMMON_GLSL } from './lamp-common.glsl.ts';

const FACTOR = /* glsl */ `
float lampDecayOf(uint x, float d2) {
  if (x <= 255u) { return 1.0; }
  return pow(d2, -0.5 * lampData((x >> 8u) + 2u).z);
}
`;

const KIND = [`info.x == ${LIGHT_POINT}u`, `(info.x & 255u) == ${LIGHT_POINT}u`] as const;
const SIZED = 'max(d2, uintBitsToFloat(texelFetch(localLightRadius, ivec2(int(i & 1023u), int(i >> 10u)), 0).r))';

function volume(code: string): string {
  if (!code.includes('vec3 volumeLocalLights(')) return code;
  const data = editText(LAMP_COMMON_GLSL, [['texelFetch(lights,', 'texelFetch(localLightRecords,', 1]], 'volume: lamp data');
  return editText(code, [
    ['vec3 volumeLocalLights(', `${data}${FACTOR}vec3 volumeLocalLights(`, 1],
    ['sum += light.color.rgb * (', `sum += light.color.rgb * lampDecayOf(light.info.x, ${code.includes(SIZED) ? SIZED : 'd2'}) * (`, 1],
  ], 'volume: lamp decay');
}

function particles(code: string): string {
  // The fragment text has no walk: its lamps come interpolated from the vertex stage.
  if (!code.includes('void particleLamps(')) return code;
  return editText(code, [
    ['void particleLamps(', `${LAMP_COMMON_GLSL}${FACTOR}void particleLamps(`, 1],
    ['vec3 r = light.color.rgb * (', 'vec3 r = light.color.rgb * lampDecayOf(light.info.x, d2) * (', 1],
    [KIND[0], KIND[1], 1],
  ], 'particles: lamp decay');
}

export const LAMP_DECAY_GLSL: {
  readonly declarations: string;
  readonly patches: readonly (readonly [string, string])[];
  readonly other: (textOrName: string) => string;
} = {
  declarations: FACTOR,
  patches: [KIND],
  // A name has no line break.
  other: textOrName => textOrName.includes('\n') ? particles(volume(textOrName)) : `${textOrName}.d`,
};
