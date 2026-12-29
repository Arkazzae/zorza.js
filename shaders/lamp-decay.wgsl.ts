// Lamps of another decay (src/lights/decay.ts): the inverse square every reader of the light list divides by, times
// distance^(2 - decay). The header's third vec4 holds decay - 2 (z), 0 for a shaped light without one. A plain point
// light with a header no longer equals its kind in info.x, so the shadow lookups take the low byte.

import { editText } from './edit-text.ts';
import { LAMP_COMMON_WGSL } from './lamp-common.wgsl.ts';

const FACTOR = /* wgsl */ `
fn lampDecayOf(x: u32, d2: f32) -> f32 {
  if (x <= 255u) { return 1.0; }
  return pow(d2, -0.5 * lampData((x >> 8u) + 2u).z);
}
`;

const KIND = ['info.x == LIGHT_POINT', '(info.x & 255u) == LIGHT_POINT'] as const;
const SIZED = 'max(d2, localLightRadius[index])';

function volume(code: string): string {
  // A march without local lights has no walk to edit.
  if (!code.includes('fn volumeLocalLights(')) return code;
  const data = editText(LAMP_COMMON_WGSL, [['lights[k]', 'localLightRecords[k]', 4]], 'volume: lamp data');
  return editText(code, [
    ['fn volumeLocalLights(', `${data}${FACTOR}fn volumeLocalLights(`, 1],
    ['sum += light.color.rgb * (', `sum += light.color.rgb * lampDecayOf(light.info.x, ${code.includes(SIZED) ? SIZED : 'd2'}) * (`, 1],
  ], 'volume: lamp decay');
}

function particles(code: string): string {
  if (!code.includes('fn particleLamps(')) return code;
  return editText(code, [
    ['fn particleLamps(', `${LAMP_COMMON_WGSL}${FACTOR}fn particleLamps(`, 1],
    ['var r = light.color.rgb * (', 'var r = light.color.rgb * lampDecayOf(light.info.x, d2) * (', 1],
    [KIND[0], KIND[1], 1],
  ], 'particles: lamp decay');
}

export const LAMP_DECAY_WGSL: {
  readonly declarations: string;
  readonly patches: readonly (readonly [string, string])[];
  readonly other: (textOrName: string) => string;
} = {
  declarations: FACTOR,
  patches: [KIND],
  // A name has no line break.
  other: textOrName => textOrName.includes('\n') ? particles(volume(textOrName)) : `${textOrName}.d`,
};
