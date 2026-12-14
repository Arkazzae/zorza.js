/** Attach camera-aware sprite events to a canvas. Destroy the subscription to release captures and listeners. */
export async function createPointerEvents2D(
  ...args: Parameters<typeof import('./pointer-events.ts').listen>
): Promise<import('./pointer-events.ts').PointerEvents2D> {
  return (await import('./pointer-events.ts')).listen(...args);
}
