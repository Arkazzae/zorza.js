import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideGi, type GiPair } from '../../bench/gi/decision.ts';
import { inspectGi, pairedQuality, type GiSample, type ProbeReport } from '../../bench/gi/eligibility.ts';

const result = (file: string): ProbeReport => JSON.parse(readFileSync(new URL(
  `../../bench/results/070-gi-room/${file}.json`, import.meta.url), 'utf8'));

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
  const historical = pairedQuality(inspectGi(result('installed-webgpu'), 'zorza'), inspectGi(result('ddgi-telemetry'), 'ddgi'));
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
  assert.throws(() => inspectGi(report, 'zorza', true), /complete-frame/);
  const data = report.stats!.gi;
  const transitions = data.outcomes.slice(1).map(outcome => ({ ...outcome,
    submitAndCompleteMs: 10, firstFrameMs: 2, wallMs: 1000 }));
  data.motion = { framesPerState: 60, activeMs: 50, firstFrameMs: 2, frameP99Ms: 16.7, transitions };
  assert.deepEqual(inspectGi(report, 'zorza', true).issues, []);
  transitions[0].rgb = [[40, 4, 3], [40, 4, 3]];
  assert.ok(inspectGi(report, 'zorza', true).issues.includes('sealed partitions transmit bounce'));
});
