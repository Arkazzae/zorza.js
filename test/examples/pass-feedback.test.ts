// The CPU twin of examples/pass-feedback-check (the smoke solver of passes that feed each other) and its pass list.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { solverPasses } from '../../examples/pass-feedback-check/passes.ts';
import { createTwin, half, rms, ROUNDS } from '../../examples/pass-feedback-check/solver.ts';
import { planScreenChain } from '../../src/render/screen-chain-plan.ts';
import { SCREEN_ENGINE_NAMES } from '../../src/render/screen-hooks.ts';

test('half keeps what binary16 keeps', () => {
  // 1 + 2^-11 is halfway between 1 and the next value, 1 + 2^-10: to even. 65504 is the largest.
  assert.deepEqual([half(1), half(1 + 2 ** -11), half(1 + 3 * 2 ** -11), half(-0.1), half(1e6), half(2 ** -25)],
    [1, 1, 1 + 2 ** -9, -0.0999755859375, 65504, 0]);
});

test('the pressure rounds take most of the divergence out, frame after frame', () => {
  const twin = createTwin();
  for (let i = 0; i < 10; i++) twin.step();
  assert.ok(rms(twin.before) > 0.01, `the source pushes: ${rms(twin.before)}`);
  assert.ok(rms(twin.after) < 0.35 * rms(twin.before), `${rms(twin.after)} left of ${rms(twin.before)}`);
});

test("the solver's list plans: the two loops have two textures, the rest share theirs", async () => {
  const plan = await planScreenChain(solverPasses(), {
    engineNames: new Set(SCREEN_ENGINE_NAMES), fogSpace: null, maxTextures: 16, floatTargets: true, maxSize: 4096,
  }, new Map(), null);
  assert.equal(plan.passes.length, ROUNDS + 5);
  assert.deepEqual(plan.passes.filter((p) => p.pair).map((p) => [p.name, p.keep]), [[`pressure${ROUNDS - 1}`, true], ['correct', true]]);
  // Twenty-three passes with a single texture: a handful of textures between them.
  assert.ok(plan.slots.length <= 6, `${plan.slots.length} slots`);
});
