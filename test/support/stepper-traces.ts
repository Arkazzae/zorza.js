import { Stepper } from '../../src/core/index.ts';
import { World2D, boxShape2D } from '../../src/physics2d/index.ts';
import { replayPhysics2D } from '../../examples/physics2d/fixtures.ts';

export const stepSeconds = 1 / 60;
export const maxSteps = 4;
export const sandboxTrace = [stepSeconds, stepSeconds, stepSeconds, 0.25, stepSeconds, stepSeconds, stepSeconds, stepSeconds];

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function checkFraction(stepper: Stepper): void {
  check(stepper.fraction >= 0 && stepper.fraction < 1, 'interpolation fraction must be in [0, 1)');
}

function platformer(): { world: World2D; player: number } {
  const world = new World2D({ timestep: stepSeconds, maxStepsPerCall: maxSteps, maxBodies: 4, maxColliders: 4 });
  world.createCollider(world.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(30, 1) });
  world.createCollider(world.createBody({ type: 'static', position: [1, 0.85] }), { shape: boxShape2D(2, 0.25) });
  const player = world.createBody({ position: [-2, 0.5], linearVelocity: [2, 0], fixedRotation: true });
  world.createCollider(player, { shape: boxShape2D(0.65, 1) });
  world.applyImpulse(player, 0, 4);
  return { world, player };
}

export function runStepperTraces(): ReturnType<typeof replayPhysics2D> {
  const cases = [
    { tempo: 0.25, steps: [0, 0, 0, 4, 0, 0, 0, 1], droppedSteps: 0.5 },
    { tempo: 0.5, steps: [0, 1, 0, 4, 0, 1, 0, 1], droppedSteps: 4 },
    { tempo: 1, steps: [1, 1, 1, 4, 1, 1, 1, 1], droppedSteps: 11 },
    { tempo: 2, steps: [2, 2, 2, 4, 2, 2, 2, 2], droppedSteps: 26 },
    { tempo: 4, steps: [4, 4, 4, 4, 4, 4, 4, 4], droppedSteps: 56 },
  ];
  for (const { tempo, steps, droppedSteps } of cases) {
    // One small cellular automaton, with a tick per callback.
    let cells = 0b11000100, ticks = 0;
    const stepper = new Stepper({ rate: 60, maxSteps, tempo }, h => {
      check(h === stepSeconds, 'tempo must preserve the simulation timestep');
      cells = ((cells << 1) ^ (cells >>> 1)) & 0xff;
      ticks++;
    });
    let count = 0;
    for (let frame = 0; frame < sandboxTrace.length; frame++) {
      const expectedDrop = frame === 3 ? droppedSteps * stepSeconds : 0;
      count += steps[frame];
      check(stepper.advance(sandboxTrace[frame]) === steps[frame], `sandbox ${tempo}× frame ${frame}: step count`);
      check(stepper.steps === steps[frame] && ticks === count, 'sandbox callback count');
      check(Math.abs(stepper.droppedTime - expectedDrop) < 1e-12, `sandbox ${tempo}× frame ${frame}: dropped time`);
      checkFraction(stepper);
    }
    check(cells > 0, 'sandbox simulation ran');
  }

  let wallMs = 0, budgetTicks = 0, tickCostMs = 7;
  const budget = new Stepper({ rate: 60, maxSteps, budgetMs: 5, now: () => wallMs }, () => {
    wallMs += tickCostMs;
    budgetTicks++;
  });
  check(budget.advance(0.25) === 1 && budgetTicks === 1, 'an overrun must prevent a second budgeted step');
  check(Math.abs(budget.droppedTime - (0.25 - 2 * stepSeconds)) < 1e-12, 'budget retains just one due step');
  checkFraction(budget);
  tickCostMs = 1;
  check(budget.advance(0) === 1 && budgetTicks === 2, 'the retained budget step runs next frame');
  check(budget.fraction === 0 && budget.droppedTime === 0, 'budget backlog is empty after recovery');

  for (const fps of [30, 60, 120]) {
    const direct = platformer(), fixed = platformer();
    const stepper = new Stepper({ rate: 60, maxSteps }, () => fixed.world.stepFixed());
    const directPose = new Float64Array(3), fixedPose = new Float64Array(3);
    for (let frame = 0; frame < fps * 3; frame++) {
      const dt = frame === fps ? 0.25 : 1 / fps;
      check(stepper.advance(dt) === direct.world.step(dt), `platformer ${fps} fps frame ${frame}: step count`);
      check(stepper.droppedTime === direct.world.stats.droppedTime, `platformer ${fps} fps frame ${frame}: dropped time`);
      checkFraction(stepper);
      direct.world.writePose(direct.player, directPose);
      fixed.world.writePose(fixed.player, fixedPose);
      check(directPose.every((value, i) => value === fixedPose[i]), `platformer ${fps} fps frame ${frame}: pose`);
      if (stepper.fraction === 0) check(direct.world.hash() === fixed.world.hash(), 'aligned physics state hash');
    }
  }

  const replay = replayPhysics2D();
  check(replay.digest === 2616328434 && replay.resumed === replay.digest,
    'physics2d replay must keep its digest before and after snapshot restore');
  return replay;
}
