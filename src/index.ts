// Package entry of `zorzajs` (package.json "exports" ".", ARCHITECTURE §10):
// what a game imports as `from 'zorzajs'`. The renderer's surface comes from
// engine.ts unchanged; the pack reader, EngineError and the orbit camera are
// added so a game needs one import for a first scene. Animation, audio, input,
// physics and math have entries of their own (zorzajs/anim, zorzajs/audio,
// zorzajs/input, zorzajs/physics, zorzajs/core) because they run without the
// renderer.
//
// Only re-exports: nothing here runs at module load, so the bundler drops
// whatever a game does not import (package.json "sideEffects": false).

export * from './engine.ts';
export { EngineError } from './core/assert.ts';
export type { MaterialSpecular } from './render/content-types.ts';
export {
  Pack, PackError, fetchPackStream, openPack, openPackStream, placeModel,
  type ClipData, type OpenPackOptions, type PackContent, type ReducedClipData, type SkeletonData, type StreamPackOptions,
} from './asset/pack-reader.ts';
export {
  applyOrbit, attachOrbit, createOrbit, focusOrbit, stopOrbit, updateOrbit, type Orbit, type OrbitOptions,
} from './scene/orbit.ts';

// --- Mesh builder ------------------------------------------------------------
// The public mesh-builder API (built in parallel) adds its exports here.
// --- end of mesh builder -----------------------------------------------------
