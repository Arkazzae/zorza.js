// The gate of decision C10, made measurable. The solver is deterministic between updates, so its frame-to-frame noise
// is replaced by its sampling error:
//
//   S: the full mesh's field with the solver's rays against the same scene with another ray set of the same size
//      (field.ts, `turn`), taken as the smallest over the turns given, so the gate is no looser than any one of them.
//   X: the proxy's field against the full mesh's, same rays and everything else.
//
// Each is measured over every active probe ("field") and over the probes the mesh changes at all ("near": they differ
// from the room without it), by relative RMS and by the worst probe (field.ts, FieldDifference). The gate is X below S
// on all four; the default fraction asks X / S ≤ 0.5. The worst probe of S and of X can be different probes, so the
// paired figure compares each probe with its own sampling error as well.
import { activeProbe, changedProbes, fieldDifference, type FieldDifference, type ProbeField } from './field.ts';

export interface GateFields {
  /** The full mesh with the solver's rays: the reference. */
  readonly full: ProbeField;
  readonly proxy: ProbeField;
  /** The full mesh with other ray sets. */
  readonly turns: readonly ProbeField[];
  /** The room without the mesh, with the solver's rays. */
  readonly empty: ProbeField;
}

export interface GateResult {
  readonly nearProbes: number;
  readonly s: { readonly field: FieldDifference; readonly near: FieldDifference };
  readonly x: { readonly field: FieldDifference; readonly near: FieldDifference };
  /** X / S for field RMS, field worst probe, near RMS, near worst probe. */
  readonly ratios: readonly [number, number, number, number];
  /** The largest of the four ratios. */
  readonly ratio: number;
  /**
   * Per near probe: x = its irradiance difference to the reference, s = the RMS over the turns of theirs, floored at 1%
   * of the field's typical probe. The largest x / s, and how many probes have x > s.
   */
  readonly paired: { readonly worst: number; readonly over: number };
}

function smallest(list: readonly FieldDifference[], key: 'relativeRms' | 'worstProbe'): FieldDifference {
  return list.reduce((a, b) => (b[key] < a[key] ? b : a));
}

export function gate({ full, proxy, turns, empty }: GateFields): GateResult {
  const near = changedProbes(full, empty);
  const sField = turns.map(t => fieldDifference(t, full)), sNear = turns.map(t => fieldDifference(t, full, near));
  const xField = fieldDifference(proxy, full), xNear = fieldDifference(proxy, full, near);
  const ratios = [
    xField.relativeRms / smallest(sField, 'relativeRms').relativeRms, xField.worstProbe / smallest(sField, 'worstProbe').worstProbe,
    xNear.relativeRms / smallest(sNear, 'relativeRms').relativeRms, xNear.worstProbe / smallest(sNear, 'worstProbe').worstProbe,
  ] as const;
  const probes = full.irradiance.length / 18;
  let reference = 0, active = 0;
  for (let p = 0; p < probes; p++) {
    if (!activeProbe(full, p)) continue;
    active++;
    for (let k = p * 18; k < p * 18 + 18; k++) reference += full.irradiance[k] * full.irradiance[k];
  }
  const floor = 0.01 * Math.sqrt(reference / active);
  const distance = (a: ProbeField, p: number) => {
    let sum = 0;
    for (let k = p * 18; k < p * 18 + 18; k++) sum += (a.irradiance[k] - full.irradiance[k]) ** 2;
    return sum;
  };
  let worst = 0, over = 0, nearProbes = 0;
  for (let p = 0; p < probes; p++) {
    if (!near[p]) continue;
    nearProbes++;
    if (!activeProbe(full, p)) continue;
    const x = Math.sqrt(distance(proxy, p)), s = Math.max(floor, Math.sqrt(turns.reduce((sum, t) => sum + distance(t, p), 0) / turns.length));
    worst = Math.max(worst, x / s);
    if (x > s) over++;
  }
  return {
    nearProbes,
    s: { field: smallest(sField, 'relativeRms'), near: smallest(sNear, 'relativeRms') },
    x: { field: xField, near: xNear },
    ratios, ratio: Math.max(...ratios), paired: { worst, over },
  };
}

/**
 * The gate: all four X / S and the paired figure at most `margin` (1 for the gate itself, 0.5 for the default), so no
 * near probe is further from the reference than `margin` times its own sampling error. The four figures alone pass the
 * sphere's 160-triangle root cut: S's worst probe is a bright probe the mesh barely touches, so a large change at a dim
 * probe beside the mesh can stay below it.
 */
export function passes(result: GateResult, margin = 1): boolean {
  return result.ratio <= margin && result.paired.worst <= margin;
}
