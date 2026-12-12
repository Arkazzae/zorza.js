import { assert } from './assert.ts';

export interface StepperOptions {
  /** Simulation steps per second at tempo 1. */
  rate: number;
  /** Maximum number of steps started per frame. */
  maxSteps: number;
  /** Simulation speed multiplier. Defaults to 1. */
  tempo?: number;
  /** Optional budget in milliseconds. One running step can overrun it. */
  budgetMs?: number;
  /** Caller-owned monotonic clock in milliseconds, required with budgetMs. */
  now?: () => number;
}

/** Fixed-rate loop for a caller-owned simulation. Allocate the step callback once. */
export class Stepper {
  readonly stepSeconds: number;
  readonly #maxSteps: number;
  readonly #maxTime: number;
  readonly #budgetMs: number;
  readonly #now: (() => number) | undefined;
  readonly #step: (stepSeconds: number) => void;
  #tempo = 1;
  #backlog = 0;
  #steps = 0;
  #droppedTime = 0;
  // Keep the getter a field read so observing interpolation does not box a computed result.
  #fraction = 0;

  paused = false;

  constructor(options: StepperOptions, step: (stepSeconds: number) => void) {
    const { rate, maxSteps, tempo = 1, budgetMs, now } = options;
    const h = 1 / rate;
    assert(h > 0 && Number.isFinite(h), 'stepper rate must have a finite positive step length');
    assert(Number.isSafeInteger(maxSteps) && maxSteps > 0 && Number.isFinite(h * maxSteps),
      'stepper maxSteps must be a positive safe integer with a finite time cap');
    assert(budgetMs === undefined || (Number.isFinite(budgetMs) && budgetMs >= 0 && typeof now === 'function'),
      'stepper budgetMs must be finite and nonnegative and requires a clock');
    this.stepSeconds = h;
    this.#maxSteps = maxSteps;
    this.#maxTime = h * maxSteps;
    this.#budgetMs = budgetMs ?? 0;
    this.#now = budgetMs === undefined ? undefined : now;
    this.#step = step;
    this.tempo = tempo;
  }

  get tempo(): number { return this.#tempo; }
  set tempo(value: number) {
    assert(Number.isFinite(value) && value > 0, 'stepper tempo must be finite and positive');
    if (value === this.#tempo) return;
    const backlog = this.#backlog === 0 ? 0 : this.#backlog / this.#tempo * value;
    assert(Number.isFinite(backlog), 'stepper tempo gives a nonfinite backlog');
    this.#backlog = backlog;
    this.#tempo = value;
    this.#updateFraction();
  }

  /** Steps run by the last advance or singleStep. */
  get steps(): number { return this.#steps; }
  /** Simulation seconds discarded by the last advance or singleStep. */
  get droppedTime(): number { return this.#droppedTime; }
  /** Fraction of a step available for interpolation, in [0, 1). */
  get fraction(): number { return this.#fraction; }

  #updateFraction(): void {
    this.#fraction = Math.min(this.#backlog / this.stepSeconds, 1 - Number.EPSILON / 2);
  }

  /** Advance by elapsed real seconds and return the number of steps run. */
  advance(elapsedSeconds: number): number {
    assert(Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0, 'stepper elapsed time must be finite and nonnegative');
    this.#steps = 0;
    this.#droppedTime = 0;
    if (this.paused) return 0;

    const total = this.#backlog + elapsedSeconds * this.#tempo;
    assert(Number.isFinite(total), 'stepper scaled time must be finite');
    const h = this.stepSeconds;
    const now = this.#now;
    const start = now === undefined ? 0 : now();
    this.#backlog = Math.min(this.#maxTime, total);
    this.#updateFraction();
    this.#droppedTime = Math.max(0, total - this.#maxTime);

    while (!this.paused && this.#backlog + h * 1e-12 >= h && this.#steps < this.#maxSteps) {
      if (now !== undefined && now() - start >= this.#budgetMs) break;
      this.#backlog = Math.max(0, this.#backlog - h);
      this.#updateFraction();
      this.#step(h);
      this.#steps++;
    }

    // Keep an immediately due step when the budget cuts a frame short. Use a
    // value below one full step so render interpolation stays below one. A step that pauses retains its backlog.
    if (!this.paused && this.#backlog >= h) {
      const retained = h * (1 - Number.EPSILON);
      this.#droppedTime += this.#backlog - retained;
      this.#backlog = retained;
      this.#updateFraction();
    }
    return this.#steps;
  }

  /** Run exactly one step while paused, without consuming elapsed time. */
  singleStep(): number {
    this.#steps = 0;
    this.#droppedTime = 0;
    if (this.paused) {
      this.#step(this.stepSeconds);
      this.#steps = 1;
    }
    return this.#steps;
  }
}
