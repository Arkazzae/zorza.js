// The development copy's check of a light description's names (core/check-names.ts). Every import of this module is in
// a development-only region.

// development only {
import { checkNames } from '../core/check-names.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
const LIGHT_KEYS = {
  kind: 1, visible: 1, name: 1, color: 1, intensity: 1, layer: 1, channels: 1, castShadows: 1, shadow: 1, position: 1,
  range: 1, radius: 1, direction: 1, innerAngle: 1, outerAngle: 1,
} satisfies Record<KeysOfUnion<LightDesc>, 1>;
/** A light of zorzajs/lights also carries its shape and the loader of it. */
const SHAPED_KEYS = { ...LIGHT_KEYS, shape: 1, lamp: 1 } as const;

export function checkLightNames(light: unknown, where: string): void {
  if (light === null || typeof light !== 'object') return;
  checkNames(light, 'lamp' in light ? SHAPED_KEYS : LIGHT_KEYS, where);
}
// } development only
