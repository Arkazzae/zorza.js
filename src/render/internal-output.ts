import type { RenderOutputOverride } from './renderer.ts';

// Internal handoff for a caller that owns the render output. Consumed at
// engine creation, before the first await, so the public factory stays the
// same and reusing an options object cannot carry the override forward.
const outputs = new WeakMap<object, RenderOutputOverride>();

export function attachRenderOutput(options: object, output: RenderOutputOverride): void {
  outputs.set(options, output);
}

export function takeRenderOutput(options: object): RenderOutputOverride | undefined {
  const output = outputs.get(options);
  if (output) outputs.delete(options);
  return output;
}
