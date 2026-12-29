// EngineOptions.knobs: single settings of a tier, changed once at the start. A module of its own, which createEngine
// loads only when the option is given. The rules are those of the tiers themselves (quality.ts): every value a tier
// holds passes them.

import { fail } from '../core/assert.ts';
import { MAX_CASCADES, MAX_SHADOW_VIEWS } from './material-layout.ts';
import type { QualityKnobs } from './quality.ts';

/** What a value must be, and the test of it. */
type Rule = readonly [string, (value: unknown) => boolean];

const whole = (from: number, to: number): Rule => [`a whole number from ${from} to ${to}`, v => Number.isInteger(v) && (v as number) >= from && (v as number) <= to];
const power = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 16 && Number.isInteger(Math.log2(v as number));
const share: Rule = ['a number from 0.1 to 1', v => Number.isFinite(v) && (v as number) >= 0.1 && (v as number) <= 1];
const oneOf = (...values: readonly unknown[]): Rule => [values.map(v => JSON.stringify(v)).join(' or '), v => values.includes(v)];

/** One rule for each knob: the type makes a knob without one an error. */
const RULES: Readonly<Record<keyof QualityKnobs, Rule>> = {
  msaa: oneOf(1, 4),
  shadowMapSize: ['0 or a power of two from 16 up', v => v === 0 || power(v)],
  shadowCasters: whole(0, MAX_SHADOW_VIEWS),
  shadowCascades: whole(0, MAX_CASCADES),
  bloomMips: whole(0, 8),
  bloomDivisor: oneOf(2, 4),
  depthOfField: oneOf(true, false),
  dofSamples: whole(0, 64),
  minRenderScale: share,
  maxRenderScale: share,
  textureMaxSize: ['a power of two from 16 up', power],
  // createEnvironment's own range for its size.
  environmentSize: ['a power of two from 16 to 256', v => power(v) && (v as number) <= 256],
  anisotropy: whole(1, 16),
  maxDpr: ['a number above 0', v => Number.isFinite(v) && (v as number) > 0],
  opaqueColor: oneOf('exact', 'previous'),
};

/** `tier`'s record with `changes` over it, checked; the device's limits are checkKnobLimits'. `msaa` is EngineOptions.msaa. */
export function mergeKnobs(tier: QualityKnobs, changes: Partial<QualityKnobs>, msaa: 1 | undefined): QualityKnobs {
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) fail('createEngine: knobs must be an object');
  const out: Record<string, unknown> = { ...tier };
  for (const [name, value] of Object.entries(changes)) {
    if (!Object.hasOwn(RULES, name)) {
      const near = Object.keys(RULES).find(k => k.toLowerCase() === name.toLowerCase());
      fail(`createEngine: knobs has no '${name}'; ${near ? `did you mean '${near}'?` : `the knobs are ${Object.keys(RULES).join(', ')}`}`);
    }
    if (value === undefined) continue;
    const [expected, valid] = RULES[name as keyof QualityKnobs];
    if (!valid(value)) fail(`createEngine: knobs.${name} must be ${expected}, not ${typeof value === 'number' ? value : JSON.stringify(value)}`);
    out[name] = value;
  }
  if (msaa !== undefined && changes.msaa !== undefined) fail('createEngine: set msaa once, either as msaa or as knobs.msaa');
  const knobs = out as unknown as QualityKnobs;
  if (knobs.minRenderScale > knobs.maxRenderScale) {
    fail(`createEngine: knobs.minRenderScale ${knobs.minRenderScale} is above maxRenderScale ${knobs.maxRenderScale}`);
  }
  if (knobs.shadowMapSize === 0 && (knobs.shadowCasters > 0 || knobs.shadowCascades > 0)) {
    fail('createEngine: knobs.shadowMapSize 0 draws no shadows; set shadowCasters and shadowCascades to 0 as well');
  }
  if (knobs.depthOfField && knobs.dofSamples === 0) fail('createEngine: knobs.depthOfField needs dofSamples above 0');
  return knobs;
}

/** The sizes `changes` asked for against the started device's texture side; a tier's own sizes are cut where they are used. */
export function checkKnobLimits(changes: Partial<QualityKnobs>, opened: { gpu?: { device: { limits: { maxTextureDimension2D: number } } } | null; gl?: { caps: { maxTextureSize: number } } | null }): void {
  const limit = opened.gpu ? opened.gpu.device.limits.maxTextureDimension2D : opened.gl!.caps.maxTextureSize;
  for (const name of ['shadowMapSize', 'textureMaxSize'] as const) {
    if ((changes[name] ?? 0) > limit) fail(`createEngine: knobs.${name} ${changes[name]} is above this device's texture side of ${limit}`);
  }
}
