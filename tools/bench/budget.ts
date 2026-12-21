// Performance budget files (docs/reference/performance-budget.schema.json): parsing and validation with messages that
// name the profile and the key.
import type { LimitName, MetricName } from './ab-verdict.ts';

export const LIMIT_NAMES: readonly LimitName[] = [
  'frameIntervalP95Ms', 'cpuP95Ms', 'gpuSpanP95Ms', 'peakTrackedGpuMiB', 'drawCallsMax', 'lateCompiles', 'gpuErrors',
];
/** Metrics a `relative` rule may name: every timing and resource figure that has a percentage. */
export const RELATIVE_NAMES: readonly MetricName[] = [
  'frameIntervalP50Ms', 'frameIntervalP95Ms', 'frameIntervalP99Ms', 'cpuP50Ms', 'cpuP95Ms', 'cpuP99Ms',
  'gpuSpanP50Ms', 'gpuSpanP95Ms', 'gpuSpanP99Ms', 'peakTrackedGpuMiB', 'drawCallsMax',
];
export const TIERS = ['low', 'medium', 'high', 'ultra'] as const;
export const BACKENDS = ['webgpu', 'webgl2'] as const;

export interface RelativeRule { metric: MetricName; maxIncrease: number; baseline?: string }
export interface BudgetProfile {
  scene: string;
  backend: (typeof BACKENDS)[number];
  resolution: [number, number];
  quality: (typeof TIERS)[number];
  limits: Partial<Record<LimitName, number>>;
  relative?: RelativeRule;
}

function object(value: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${at} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`${at} has an unknown key '${key}' (known: ${keys.join(', ')})`);
  }
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(value: unknown, at: string, known: readonly T[]): T {
  if (!known.includes(value as T)) throw new Error(`${at} must be one of ${known.join(', ')}, got ${JSON.stringify(value)}`);
  return value as T;
}

function amount(value: unknown, at: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${at} must be a number of 0 or more`);
  return value;
}

function parseProfile(value: unknown, at: string): BudgetProfile {
  const p = object(value, at, ['$schema', 'scene', 'backend', 'resolution', 'quality', 'limits', 'relative']);
  if (typeof p.scene !== 'string' || p.scene === '') throw new Error(`${at}.scene must be a bench scene id`);
  const r = p.resolution;
  if (!Array.isArray(r) || r.length !== 2 || !r.every(n => Number.isInteger(n) && n > 0)) {
    throw new Error(`${at}.resolution must be [width, height] in whole pixels`);
  }
  const limits: BudgetProfile['limits'] = {};
  for (const [name, limit] of Object.entries(object(p.limits ?? {}, `${at}.limits`, LIMIT_NAMES))) {
    limits[name as LimitName] = amount(limit, `${at}.limits.${name}`);
  }
  let relative: RelativeRule | undefined;
  if (p.relative !== undefined) {
    const rule = object(p.relative, `${at}.relative`, ['metric', 'maxIncrease', 'baseline']);
    if (rule.baseline !== undefined && (typeof rule.baseline !== 'string' || rule.baseline === '')) {
      throw new Error(`${at}.relative.baseline must be a git revision`);
    }
    relative = {
      metric: oneOf(rule.metric, `${at}.relative.metric`, RELATIVE_NAMES),
      maxIncrease: amount(rule.maxIncrease, `${at}.relative.maxIncrease`),
      ...(rule.baseline !== undefined ? { baseline: rule.baseline as string } : {}),
    };
  }
  if (Object.keys(limits).length === 0 && !relative) throw new Error(`${at} checks nothing: give limits or relative`);
  return {
    scene: p.scene, backend: oneOf(p.backend, `${at}.backend`, BACKENDS), resolution: [r[0] as number, r[1] as number],
    quality: oneOf(p.quality, `${at}.quality`, TIERS), limits, ...(relative ? { relative } : {}),
  };
}

/** A budget file holds one profile, or an array of them. */
export function parseBudget(text: string): BudgetProfile[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`the budget is not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(value)) return [parseProfile(value, 'budget')];
  if (value.length === 0) throw new Error('the budget has no profile');
  return value.map((profile, i) => parseProfile(profile, `budget[${i}]`));
}
