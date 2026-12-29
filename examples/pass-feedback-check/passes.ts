// The solver's passes (solver.ts) as a screen pass list. `move` goes on from what `correct` left in the last frame, and
// the first pressure round from what the last round left, so both outputs are kept: a camera cut moves no smoke.
import type { ScreenHookDesc, ScreenPassDesc } from '../../src/index.ts';
import { ATLAS, CORRECT_WGSL, DIVERGENCE_WGSL, MOVE_WGSL, PRESSURE_WGSL, ROUNDS } from './solver.ts';

const hook = (name: string, wgsl: string): ScreenHookDesc => ({ name, wgsl });
const cells = { size: [ATLAS, ATLAS] as const, format: 'rgba16float' as const };

/** What the check reads back: the divergence before and after the rounds, each value in two 8-bit channels. */
const SHOW_WGSL = `fn display(c: ScreenHookIn, color: vec3f) -> vec3f {
  let at = c.uv * c.size;
  let side = f32(${ATLAS});
  if (at.y >= side || at.x >= 2.0 * side) {
    let smoke = smokeAt(c.uv).w;
    return mix(vec3f(0.02, 0.03, 0.05), vec3f(1.0, 0.75, 0.45), clamp(smoke, 0.0, 1.0));
  }
  let uv = (floor(vec2f(at.x % side, at.y)) + 0.5) / side;
  var d = afterAt(uv).x;
  if (at.x < side) { d = beforeAt(uv).x; }
  let u = clamp(0.5 + 0.5 * d, 0.0, 1.0) * 255.0;
  return vec3f(floor(u) / 255.0, fract(u), 0.0);
}`;

export function solverPasses(keep = true): ScreenPassDesc[] {
  const rounds: ScreenPassDesc[] = Array.from({ length: ROUNDS }, (_, i) => ({
    name: `pressure${i}`, hook: hook('smokePressure', PRESSURE_WGSL),
    output: i === ROUNDS - 1 ? { ...cells, keep } : cells,
    inputs: { p: i === 0 ? `pressure${ROUNDS - 1}@last` : `pressure${i - 1}`, d: 'divergence' },
  }));
  return [
    { name: 'move', hook: hook('smokeMove', MOVE_WGSL), output: cells, inputs: { state: 'correct@last' } },
    { name: 'divergence', hook: hook('smokeDivergence', DIVERGENCE_WGSL), output: cells, inputs: { field: 'move' } },
    ...rounds,
    { name: 'correct', hook: hook('smokeCorrect', CORRECT_WGSL), output: { ...cells, keep }, inputs: { moved: 'move', p: `pressure${ROUNDS - 1}` } },
    { name: 'left', hook: hook('smokeDivergence', DIVERGENCE_WGSL), output: cells, inputs: { field: 'correct' } },
    { name: 'show', hook: hook('smokeShow', SHOW_WGSL), stage: 'after-output', inputs: { before: 'divergence', after: 'left', smoke: 'move' } },
  ];
}
