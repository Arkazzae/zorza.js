import type { MeasuredInputs } from './measured-inputs.ts';

const cameraNames = ['snapped', 'smooth'].flatMap(kind => [
  `fitCamera, ${kind}`, `zoomCameraAt and clampCamera, ${kind}`,
  `screenToWorld and worldToScreen, ${kind}`, `projectAnchors2D of 500 anchors, ${kind}`,
]).concat('setAnchorPosition');

const stepperNames = [
  'advance and its three readings, capped', 'advance and its three readings, with a step V8 does not inline',
  'advance and its three readings, under a budget', 'callback pauses and retains backlog',
  'tempo changes, pauses and single steps',
];

export const ALLOCATION_PROFILES = ['default', 'small-inline', 'no-inline-budget'] as const;
export type AllocationProfile = typeof ALLOCATION_PROFILES[number];

export interface AllocationRun {
  name: string;
  profile: AllocationProfile;
  sampledBytes: number;
  positiveControlBytes: number;
  observerInclusiveBPerFrame: number;
}

export interface AllocationEvidence {
  scheme: 'node-inspector-070-v1';
  revision: string;
  runtime: string;
  inputs?: MeasuredInputs;
  sampledFrames: 1000;
  samplingInterval: 1;
  includesCollected: true;
  runs: AllocationRun[];
}

export function readAllocationEvidence(value: unknown): AllocationEvidence {
  const evidence = value as AllocationEvidence | null;
  if (!evidence || evidence.scheme !== 'node-inspector-070-v1' || !/^[0-9a-f]{40}$/.test(evidence.revision)
    || !/^v\d+\.\d+\.\d+$/.test(evidence.runtime) || evidence.sampledFrames !== 1000
    || evidence.samplingInterval !== 1 || evidence.includesCollected !== true || !Array.isArray(evidence.runs)) {
    throw new Error('Invalid 0.7.0 allocation evidence header');
  }
  if (evidence.inputs !== undefined && (!evidence.inputs || !validPin(evidence.inputs.engine) || !validPin(evidence.inputs.harness))) {
    throw new Error('Invalid 0.7.0 allocation evidence tree pins');
  }
  const keys = new Set<string>();
  for (const run of evidence.runs) {
    if (!run || typeof run.name !== 'string' || run.name.length === 0 || !ALLOCATION_PROFILES.includes(run.profile)
      || !Number.isSafeInteger(run.sampledBytes) || run.sampledBytes < 0
      || !Number.isSafeInteger(run.positiveControlBytes) || run.positiveControlBytes <= 0
      || !Number.isFinite(run.observerInclusiveBPerFrame)) {
      throw new Error('Invalid 0.7.0 allocation evidence sample');
    }
    const key = JSON.stringify([run.name, run.profile]);
    if (keys.has(key)) throw new Error(`Duplicate allocation sample: ${run.name}/${run.profile}`);
    keys.add(key);
  }
  return evidence;
}

function validPin(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function evidenceMatches(evidence: AllocationEvidence, revision: unknown, pins?: Partial<MeasuredInputs>): boolean {
  return evidence.revision === revision || Boolean(pins && evidence.inputs
    && evidence.inputs.engine === pins.engine && evidence.inputs.harness === pins.harness);
}

/** These probes observe shared CPU work without measuring backend APIs. */
export function allocationRunsFor(id: string, evidence: AllocationEvidence): { runs: AllocationRun[]; missing: string[] } {
  const names = id === 'stepper' ? stepperNames : /^2d-(webgpu|webgl2)-cameras$/.test(id) ? cameraNames
    : /^safe-area-(webgpu|webgl2)$/.test(id) ? ['moving safe-area projection']
      : /^2d-(webgpu|webgl2)-shapes-(debug|flow)$/.test(id) ? [`shape ${id.split('-').at(-1)} rebuild`] : [];
  const profiles = names.length > 1 ? ALLOCATION_PROFILES : ['default'];
  const runs: AllocationRun[] = [], missing: string[] = [];
  for (const name of names) {
    for (const profile of profiles) {
      const match = evidence.runs.find(run => run.name === name && run.profile === profile);
      if (match) runs.push(match);
      else missing.push(`${name}/${profile}`);
    }
  }
  return { runs, missing };
}
