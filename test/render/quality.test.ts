import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knobsFor, TIERS } from '../../src/render/quality.ts';
import { pipelineVariant, PIPELINE_VARIANTS } from '../../src/render/forward-pipelines.ts';

test('quality tiers: every tier has every knob; MSAA 4× except low', () => {
  const keys = Object.keys(TIERS.high).sort();
  for (const [name, knobs] of Object.entries(TIERS)) {
    assert.deepEqual(Object.keys(knobs).sort(), keys, name);
    assert.equal(knobs.msaa, name === 'low' ? 1 : 4);
  }
  assert.equal(knobsFor('nonsense'), TIERS.high);
  assert.equal(knobsFor('low'), TIERS.low);
});

test('pipeline variants are a dense closed list', () => {
  const seen = new Set<number>();
  for (let layout = 0; layout < 2; layout++) for (let alpha = 0; alpha < 3; alpha++) for (let ds = 0; ds < 2; ds++) seen.add(pipelineVariant(layout, alpha, ds));
  assert.equal(seen.size, PIPELINE_VARIANTS);
  assert.equal(Math.max(...seen), PIPELINE_VARIANTS - 1);
});
