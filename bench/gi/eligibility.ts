import { timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';
import { type LaunchMachine } from '../../tools/bench/machine.ts';
import type { measureMotion } from './motion.ts';
import { linear, motionFrames, validationFrames, type RoomObservation } from './observation.ts';
import { reference } from './reference.ts';
import { states, type Vec3 } from './rig.ts';

type Motion = Awaited<ReturnType<typeof measureMotion>>;
type Rgb = readonly Vec3[];
interface Outcome { name: string; error: number; rgb: Rgb; observation?: RoomObservation; }
export type Engine = 'zorza' | 'ddgi';
export interface ProbeReport {
  ok: boolean;
  size: { width: number; height: number };
  devicePixelRatio: number;
  chrome?: { version: string; flags: string[] };
  adapter?: { vendor: string; architecture: string; fallback: boolean };
  machine?: LaunchMachine;
  stats?: { gi: {
    backend?: string; engine?: string; three?: string; rays?: number; raysPerProbe?: number;
    size: number[]; updateBudget: number; direct: (Outcome | Rgb)[]; outcomes: Outcome[];
    gpuErrors?: number; lateCompiles?: number; motion?: Motion;
  } };
}

const black = (rgb: Vec3) => rgb.every(channel => channel <= 3);
const validRgb = (rgb: Rgb) => rgb.length === 2 && rgb.every(patch =>
  patch.length === 3 && patch.every(channel => Number.isFinite(channel) && channel >= 0 && channel <= 255));
const expected = states.map(state => reference(state).map(probe => probe.bounce));

function rms(first: Rgb, second: readonly (readonly number[])[], direct?: Rgb) {
  const squared = first.flatMap((patch, j) => patch.map((channel, k) =>
    (linear(channel) - (direct ? linear(direct[j][k]) : 0) - second[j][k]) ** 2));
  return Math.sqrt(squared.reduce((a, b) => a + b, 0) / 6);
}

function checkPatterns(samples: readonly Outcome[], issues: string[]) {
  const [red, partition, shutter, bluePartition, blue, restored] = samples.map(sample => sample.rgb);
  if (!black(partition[1]) || !shutter.every(black) || !black(bluePartition[0])) issues.push('sealed partitions transmit bounce');
  if (red[0][0] - red[0][2] <= 8 || red[1][0] <= 8 || blue[1][2] - blue[1][0] <= 8 || blue[0][2] <= 8 ||
      restored[0][0] - restored[0][2] <= 8 || restored[1][0] <= 8) issues.push('missing signed off-camera chroma transfer');
  for (const sample of samples) {
    if (sample.error > 0.02) issues.push(`${sample.name} RMS error exceeds 0.02 linear RGB`);
  }
}

function checkObservation(samples: readonly Outcome[], issues: string[], label: string) {
  for (const { name, rgb, observation } of samples) {
    if (!observation || observation.firstFrame !== motionFrames + 1 || observation.frames !== validationFrames ||
        !Number.isFinite(observation.rmsDrift) || observation.rmsDrift < 0 ||
        !validRgb(observation.peak) || JSON.stringify(observation.rgb) !== JSON.stringify(rgb)) {
      throw new Error(`Invalid ${label}${name} observation`);
    }
    if (observation.rmsDrift > 0.005) issues.push(`${label}${name} observation windows differ by more than 0.005 linear RGB`);
    const sealed = name === 'red partition' ? [1] : name === 'blue partition' ? [0] : name === 'red shutter' ? [0, 1] : [];
    if (sealed.some(side => !black(observation.peak[side]))) issues.push(`${label}${name} leaks in observation window`);
  }
}

export function inspectGi(report: ProbeReport, engine: Engine, formal = false, power: string | null = null) {
  const data = report.stats?.gi;
  if (!report.ok || !data || !report.chrome?.version || !report.adapter || report.adapter.fallback ||
      report.size.width !== 384 || report.size.height !== 288 || report.devicePixelRatio !== 1 ||
      (engine === 'zorza' ? data.backend !== 'webgpu' : data.engine !== 'pmndrs/gi' || data.three !== '187') ||
      data.gpuErrors || data.lateCompiles) throw new Error(`Invalid ${engine} hardware run`);
  const direct = data.direct.map(outcome => 'rgb' in outcome ? outcome.rgb : outcome);
  if (direct.length !== states.length || !direct.every(validRgb) || data.outcomes.length !== states.length ||
      data.outcomes.some((outcome, i) => outcome.name !== states[i].name || !validRgb(outcome.rgb) ||
        !Number.isFinite(outcome.error) || outcome.error < 0)) throw new Error(`Invalid ${engine} room samples`);
  const issues: string[] = [];
  if (direct.some(patches => !patches.every(black))) issues.push('direct light reaches a receiver patch');
  const outcomes = data.outcomes.map((outcome, i) => ({ ...outcome, error: rms(outcome.rgb, expected[i], direct[i]) }));
  checkPatterns(outcomes, issues);

  let motionOutcomes: Outcome[] | null = null;
  if (formal) {
    checkObservation(outcomes, issues, '');
    const motion = data.motion;
    if (!motion || motion.framesPerState !== motionFrames || motion.transitions.length !== states.length - 1 ||
        [motion.activeMs, motion.firstFrameMs, motion.frameP99Ms].some(ms => !(ms > 0) || !Number.isFinite(ms))) {
      throw new Error(`Missing ${engine} complete-frame measurements`);
    }
    motionOutcomes = [outcomes[0], ...motion.transitions.map((state, index) => {
      const i = index + 1;
      if (state.name !== states[i].name || !validRgb(state.rgb) ||
          [state.submitAndCompleteMs, state.firstFrameMs, state.wallMs].some(ms => !(ms > 0) || !Number.isFinite(ms))) {
        throw new Error(`Invalid ${engine} timed room samples`);
      }
      return { name: state.name, rgb: state.rgb, observation: state.observation, error: rms(state.rgb, expected[i], direct[i]) };
    })];
    checkPatterns(motionOutcomes, issues);
    checkObservation(motionOutcomes, issues, 'timed ');
  }
  return {
    settings: JSON.stringify([report.chrome.version, report.chrome.flags, report.adapter.vendor, report.adapter.architecture,
      data.size, data.rays ?? data.raysPerProbe, data.updateBudget]),
    telemetry: timingHealthReasons({ machine: report.machine, power: power ?? report.machine?.limits ?? null }),
    issues, outcomes, motionOutcomes, motion: data.motion,
  };
}

export type GiSample = ReturnType<typeof inspectGi>;
export function pairedQuality(a: GiSample, b: GiSample) {
  if (a.settings !== b.settings) throw new Error('Scene settings differ between browser reports');
  const quality = [...a.issues, ...b.issues];
  function errors(first: Outcome[], second: Outcome[], section: string) {
    return first.map(({ name, error, rgb }, i) => {
      const difference = Math.abs(error - second[i].error);
      const imageDistance = rms(rgb, second[i].rgb.map(patch => patch.map(linear)));
      if (difference > 0.005) quality.push(`${section}${name} RMS error differs by more than 0.005 linear RGB`);
      if (imageDistance > 0.02) quality.push(`${section}${name} paired receiver RMS exceeds 0.02 linear RGB`);
      return { name, candidate: error, comparator: second[i].error, difference, imageDistance };
    });
  }
  const ordinary = errors(a.outcomes, b.outcomes, '');
  const motion = a.motionOutcomes && b.motionOutcomes ? errors(a.motionOutcomes, b.motionOutcomes, 'timed ') : null;
  return { quality, errors: ordinary, motionErrors: motion };
}
