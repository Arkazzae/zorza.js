// Morph targets' code (morph.ts), loaded for the first scene whose meshes have them (MeshDesc.morph): a scene without
// them never downloads it. Each renderer awaits loadMorph while it builds such a scene, so what runs afterwards for
// that scene (its statics' blocks, the dynamic set's, their uploads) reads `morph` without waiting.

/** morph.ts once a scene with morph targets has loaded it; only such a scene's code reads it. */
export let morph: typeof import('./morph.ts') | null = null;

/** Loads morph.ts (once). Load time: a scene with morph targets awaits it before it builds. */
export async function loadMorph(): Promise<typeof import('./morph.ts')> {
  return morph ??= await import('./morph.ts');
}
