import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideGi, type GiPair } from '../../bench/gi/decision.ts';
import { summarizeObservation, validationFrames } from '../../bench/gi/observation.ts';
import { inspectGi, pairedQuality, type GiSample, type ProbeReport } from '../../bench/gi/eligibility.ts';

// Room reports from the h3 0.7.0 runs, trimmed to the fields the eligibility checks read.
const result = (file: string): ProbeReport => JSON.parse(readFileSync(new URL(
  `fixtures/gi-room-${file}.json`, import.meta.url), 'utf8'));

function sample(activeMs = 100, frameP99Ms = 16.7): GiSample {
  const inspected = inspectGi(result('installed-webgpu'), 'zorza');
  return {
    ...inspected, telemetry: [], motionOutcomes: inspected.outcomes,
    motion: { framesPerState: 60, activeMs, firstFrameMs: 1, frameP99Ms, transitions: [] },
  };
}

function controls(): GiPair[] {
  return [
    ...Array.from({ length: 5 }, (): GiPair => ({ phase: 'calibrate', samples: [sample(), sample()] })),
    ...Array.from({ length: 9 }, (): GiPair => ({ phase: 'validate', samples: [sample(), sample()] })),
  ];
}

const comparisons = (b: GiSample): GiPair[] =>
  Array.from({ length: 9 }, () => ({ phase: 'compare', samples: [sample(), b] }));

test('GI gate withholds paired timing when measured quality, health, or coverage is missing', () => {
  const historical = pairedQuality(inspectGi(result('installed-webgpu'), 'zorza'), inspectGi(result('ddgi'), 'ddgi'));
  assert.ok(historical.quality.some(issue => issue.includes('red open')));
  assert.equal(decideGi([...controls(), ...comparisons({ ...sample(140), telemetry: ['busy GPU'] })]).status, 'incomplete');
  assert.equal(decideGi([...controls(), ...comparisons({ ...sample(140), issues: ['sealed leak'] })]).status, 'incomplete');
  assert.equal(decideGi([...controls(), ...comparisons(sample(140)).slice(0, 8)]).status, 'incomplete');
});

test('GI gate requires a work win, matched frame pacing, and an independent A/A replay', () => {
  assert.equal(decideGi([...controls(), ...comparisons(sample(140))]).status, 'pass');
  assert.equal(decideGi([...controls(), ...comparisons(sample(140, 14))]).status, 'hold');
  assert.equal(decideGi([...controls(), ...comparisons(sample(100))]).status, 'hold');
  const drift = controls().map(pair => pair.phase === 'validate' ?
    { ...pair, samples: [sample(), sample(125)] as const } : pair);
  const failedControl = decideGi([...drift, ...comparisons(sample(140))]);
  assert.equal(failedControl.status, 'hold');
  assert.equal(failedControl.decisions[0].margin, null);
});

test('GI formal eligibility checks frame-end pixels and rejects timing-free reports', () => {
  const report = result('installed-webgpu');
  assert.throws(() => inspectGi(report, 'zorza', true), /observation/);
  const data = report.stats!.gi;
  const observation = (rgb: typeof data.outcomes[number]['rgb']) => summarizeObservation(Array(validationFrames).fill(rgb));
  data.outcomes = data.outcomes.map(outcome => {
    const saved = observation(outcome.rgb);
    return { ...outcome, rgb: saved.rgb, observation: saved };
  });
  const transitions = data.outcomes.slice(1).map(outcome => ({ ...outcome, rgb: [...outcome.rgb], observation: outcome.observation!,
    submitAndCompleteMs: 10, firstFrameMs: 2, wallMs: 1000 }));
  data.motion = { framesPerState: 60, activeMs: 50, firstFrameMs: 2, frameP99Ms: 16.7, transitions };
  assert.deepEqual(inspectGi(report, 'zorza', true).issues, []);
  const original = transitions[0].observation;
  transitions[0].observation = { ...original, rmsDrift: 0.006, peak: [original.peak[0], [4, 0, 0]] };
  const observations = inspectGi(report, 'zorza', true).issues;
  assert.ok(observations.some(issue => issue.includes('observation windows differ')));
  assert.ok(observations.some(issue => issue.includes('leaks in observation window')));
  const leak = [[40, 4, 3], [40, 4, 3]] as const;
  transitions[0].observation = observation(leak);
  transitions[0].rgb = transitions[0].observation.rgb;
  assert.ok(inspectGi(report, 'zorza', true).issues.includes('sealed partitions transmit bounce'));
});

test('GI observation averages linear power and preserves a short-lived sealed-patch leak', () => {
  const steady = [[61, 13, 9], [0, 0, 0]] as const;
  const flicker = [[70, 13, 9], [4, 0, 0]] as const;
  const frames = Array.from({ length: validationFrames }, (_, frame) => frame % 2 ? steady : flicker);
  const average = summarizeObservation(frames);
  assert.equal(average.firstFrame, 61);
  assert.equal(average.rmsDrift, 0);
  assert.ok(average.rgb[0][0] > 65.5);
  assert.equal(average.peak[1][0], 4);
  const half = validationFrames / 2;
  const drift = summarizeObservation(frames.map((_, frame) => frame < half ? steady : flicker));
  assert.ok(drift.rmsDrift > 0.005);
});
