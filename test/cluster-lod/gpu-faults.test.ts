import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFault, clusterDrawSource, cullSource, DRAW_BREAKS, PAGE_BREAKS } from '../../bench/cluster-lod/gpu/draw.wgsl.ts';
import { RULE_BREAKS, ruleSource } from '../../bench/cluster-lod/gpu/rule.wgsl.ts';

const clean = { cull: cullSource(null), draw: clusterDrawSource(null) };

test('Cluster LOD GPU faults: each draw fault changes its own shader once and leaves the other alone', () => {
  for (const [name, fault] of Object.entries(DRAW_BREAKS)) {
    const cull = cullSource(name), draw = clusterDrawSource(name);
    const changed = fault.stage === 'cull' ? cull : draw, other = fault.stage === 'cull' ? draw : cull;
    assert.notEqual(changed, clean[fault.stage], `${name}: its ${fault.stage} shader changes`);
    assert.ok(changed.includes(fault.to) && !changed.includes(fault.from), `${name}: the line is replaced`);
    assert.equal(other, clean[fault.stage === 'cull' ? 'draw' : 'cull'], `${name}: the other shader is untouched`);
  }
});

test('Cluster LOD GPU faults: rule faults change the rule in both shaders, page faults change neither', () => {
  for (const name of Object.keys(RULE_BREAKS)) {
    assert.ok(cullSource(name).includes(ruleSource(name)) && cullSource(name) !== clean.cull, `${name}: cull`);
    assert.ok(clusterDrawSource(name).includes(ruleSource(name)) && clusterDrawSource(name) !== clean.draw, `${name}: draw`);
  }
  for (const name of PAGE_BREAKS) {
    assert.equal(cullSource(name), clean.cull, name);
    assert.equal(clusterDrawSource(name), clean.draw, name);
  }
});

test('Cluster LOD GPU faults: an unknown fault, or one whose line is missing or repeated, throws', () => {
  for (const make of [cullSource, clusterDrawSource, (f: string) => { checkFault(f); return ''; }]) {
    assert.throws(() => make('lastTriangel'), /Unknown fault lastTriangel/);
  }
  assert.throws(() => ruleSource('radiall'), /Unknown rule fault/);
  const breaks = DRAW_BREAKS as Record<string, { stage: 'cull' | 'draw'; from: string; to: string }>;
  try {
    // A renamed line: the fault would otherwise run as a clean shader.
    breaks.renamed = { stage: 'draw', from: 'if vi >= 3u * (pool[at + 8u] >> 16u) { // renamed', to: '' };
    assert.throws(() => clusterDrawSource('renamed'), /occurs nowhere in the draw shader/);
    assert.doesNotThrow(() => cullSource('renamed'), 'another stage\'s fault leaves this shader alone');
    breaks.repeated = { stage: 'cull', from: 'atomicAdd(', to: 'atomicSub(' };
    assert.throws(() => cullSource('repeated'), /occurs more than once in the cull shader/);
  } finally {
    delete breaks.renamed;
    delete breaks.repeated;
  }
  const rules = RULE_BREAKS as Record<string, readonly [string, string]>;
  try {
    rules.missing = ['no such line', ''];
    assert.throws(() => ruleSource('missing'), /occurs nowhere in the rule/);
    rules.twice = ['view.', 'view_'];
    assert.throws(() => ruleSource('twice'), /occurs more than once in the rule/);
  } finally {
    delete rules.missing;
    delete rules.twice;
  }
});
