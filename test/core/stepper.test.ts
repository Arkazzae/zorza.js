import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Stepper } from '../../src/core/index.ts';
import { runStepperTraces, stepSeconds } from '../support/stepper-traces.ts';

test('fixed-rate traces and a physics2d replay pass in Node', () => {
  runStepperTraces();
});

test('fixed-rate traces pass in a Node worker', async () => {
  const fixture = new URL('../support/stepper-traces.ts', import.meta.url);
  const worker = new Worker(`
    import { parentPort } from 'node:worker_threads';
    import { runStepperTraces } from ${JSON.stringify(fixture.href)};
    parentPort.postMessage(runStepperTraces());
  `, { eval: true });
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`trace worker exited before reporting (code ${code})`)));
  });
  assert.deepEqual(result, runStepperTraces());
});

test('pause preserves fractional time and single step runs only while paused', () => {
  let ticks = 0;
  const stepper = new Stepper({ rate: 60, maxSteps: 4 }, () => ticks++);
  assert.equal(stepper.advance(stepSeconds / 2), 0);
  assert.equal(stepper.fraction, 0.5);
  assert.equal(stepper.singleStep(), 0);
  stepper.paused = true;
  assert.equal(stepper.advance(0.25), 0);
  assert.equal(stepper.singleStep(), 1);
  assert.equal(stepper.fraction, 0.5);
  assert.equal(stepper.droppedTime, 0);
  stepper.paused = false;
  assert.equal(stepper.advance(stepSeconds / 2), 1);
  assert.equal(stepper.fraction, 0);
  assert.equal(ticks, 2);
});

test('pausing inside a step stops the advance and retains admitted time', () => {
  let ticks = 0;
  const stepper = new Stepper({ rate: 4, maxSteps: 4 }, () => {
    if (++ticks === 1) stepper.paused = true;
  });
  assert.equal(stepper.advance(0.625), 1);
  assert.equal(stepper.droppedTime, 0);
  assert.equal(stepper.advance(2), 0);
  assert.equal(stepper.singleStep(), 1);
  stepper.paused = false;
  assert.equal(stepper.advance(0), 1);
  assert.equal(stepper.fraction, 0.5);
  assert.equal(ticks, 3);
});

test('tempo changes preserve elapsed real time stored in the backlog', () => {
  const stepper = new Stepper({ rate: 60, maxSteps: 4 }, () => {});
  assert.equal(stepper.advance(stepSeconds / 4), 0);
  stepper.tempo = 2;
  assert.equal(stepper.fraction, 0.5);
  assert.equal(stepper.advance(stepSeconds / 4), 1);
  assert.equal(stepper.advance(stepSeconds / 4), 0);
  stepper.tempo = 0.25;
  assert.equal(stepper.fraction, 0.0625);
  assert.equal(stepper.advance(stepSeconds * 3.75), 1);
  assert.equal(stepper.advance(0), 0);
});

test('a zero budget keeps one due step and permits a manual step while paused', () => {
  let ticks = 0;
  const stepper = new Stepper({ rate: 60, maxSteps: 4, budgetMs: 0, now: () => 0 }, () => ticks++);
  assert.equal(stepper.advance(stepSeconds), 0);
  assert.ok(stepper.fraction > 0.999 && stepper.fraction < 1);
  stepper.paused = true;
  assert.equal(stepper.singleStep(), 1);
  assert.equal(ticks, 1);
});

test('a step observes the fraction of unconsumed time, even if it throws', () => {
  const fractions: number[] = [];
  const stepper = new Stepper({ rate: 4, maxSteps: 4 }, () => fractions.push(stepper.fraction));
  assert.equal(stepper.advance(0.625), 2);
  assert.deepEqual(fractions, [1 - Number.EPSILON / 2, 0.5]);
  const failing = new Stepper({ rate: 4, maxSteps: 4 }, () => { throw new Error('step failed'); });
  assert.throws(() => failing.advance(0.3125), /step failed/);
  assert.equal(failing.fraction, 0.25);
});

test('stepper frame loops allocate no sampled bytes even with reduced V8 inlining', () => {
  const script = fileURLToPath(new URL('./stepper-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  for (const extra of [[], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0']]) {
    const run = spawnSync(process.execPath, [...flags, ...extra, script], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${extra.join(' ') || 'default flags'}: ${run.stderr || run.signal || 'stepper allocation probe failed'}`);
  }
});
