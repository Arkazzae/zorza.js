// The sizes of point and spot lights (LightDesc.radius) as the volume march reads them: a squared radius a light, in an
// array of its own, so the light record and every surface shader stay as they are.
import { fail } from '../core/assert.ts';
import type { LightList } from './lights.ts';

const radiusOf = (list: LightList, i: number): number => (list.descs[i] as { radius?: number } | null)?.radius ?? 0;

/** Checks every light's radius as the pass is made; whether one has a size, which gives the march its radius form. */
export function checkLightRadii(list: LightList): boolean {
  let sized = false;
  for (let i = 0; i < list.count; i++) {
    const d = list.descs[i];
    if (d === null) continue;
    const radius = radiusOf(list, i);
    const name = (d as { name?: string }).name ?? i;
    if (!(radius >= 0 && Number.isFinite(Math.fround(radius * radius)))) fail(`light ${name}: radius must be a finite number of metres, 0 or more`);
    if (radius > 0 && d.kind === 'directional') fail(`light ${name}: a directional light has no radius`);
    sized ||= radius > 0;
  }
  return sized;
}

/** Writes the squared radii into `out`; whether one differs from what it held. Allocates nothing. */
export function writeLightRadii(list: LightList, out: Float32Array): boolean {
  let changed = false;
  for (let i = 0; i < list.count; i++) {
    const radius = radiusOf(list, i);
    const squared = radius > 0 ? Math.fround(radius * radius) : 0;
    if (out[i] !== squared) { out[i] = squared; changed = true; }
  }
  return changed;
}
