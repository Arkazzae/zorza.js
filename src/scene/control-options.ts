// Checks of the numbers the flight, map and arcball controls are made with: one NaN in a pose or a speed reaches the
// camera and stays there.

import { fail } from '../core/assert.ts';

/** Fails unless every option in `values` is a finite number. */
export function checkNumbers(where: string, values: Readonly<Record<string, unknown>>): void {
  for (const name in values) {
    if (!Number.isFinite(values[name])) fail(`${where}: ${name} is ${values[name]}, not a finite number`);
  }
}

/** Fails unless the point, when given, has three finite numbers. */
export function checkPoint(where: string, name: string, v: ArrayLike<number> | undefined): void {
  if (v !== undefined && !(Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]))) {
    fail(`${where}: ${name} is not three finite numbers`);
  }
}
