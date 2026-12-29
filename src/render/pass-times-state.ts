// What zorzajs/pass-times hands the game, filled by its WebGPU or WebGL 2 module.

import { copyPassTimes, PASS_TIMERS, type PassTimes } from './pass-timers.ts';

export interface PassTimingsState {
  /** The names of the screen pass list's passes, in the order they run. */
  readonly names: readonly string[];
  readonly engine: PassTimes;
  readonly screen: Record<string, number>;
  samples: number;
  /** Takes one sample: the engine's passes in the order of PASS_TIMERS, then the list's. */
  set(ms: Float64Array): void;
}

export function createPassTimingsState(names: readonly string[]): PassTimingsState {
  const engine = Object.fromEntries(PASS_TIMERS.map((name) => [name, 0])) as PassTimes;
  const screen: Record<string, number> = Object.fromEntries(names.map((name) => [name, 0]));
  const state: PassTimingsState = {
    names, engine, screen, samples: 0,
    set(ms) {
      copyPassTimes(engine, ms);
      for (let i = 0; i < names.length; i++) screen[names[i]] = ms[PASS_TIMERS.length + i];
      state.samples++;
    },
  };
  return state;
}
