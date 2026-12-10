// Package entry `zorzajs/core` (ARCHITECTURE §4, §10): the allocation-free
// math as namespaces in the gl-matrix style (fn(out, a, b?) → out; only
// create() allocates), the scalar helpers, and the error the engine throws.
// Pure code: it imports under Node and in a worker.

export * as vec2 from './math/vec2.ts';
export * as vec3 from './math/vec3.ts';
export * as vec4 from './math/vec4.ts';
export * as quat from './math/quat.ts';
export * as mat4 from './math/mat4.ts';
export * as mat34 from './math/mat34.ts';
export * as aabb from './math/aabb.ts';
export * as ray from './math/ray.ts';
export * as color from './math/color.ts';
export * as scalar from './math/scalar.ts';
export { EngineError } from './assert.ts';
export type { Clock } from './clock.ts';
export { Stepper, type StepperOptions } from './stepper.ts';
