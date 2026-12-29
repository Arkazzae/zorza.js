// What one volumeHook call made, as both backends' passes read it.

import { fail } from '../core/assert.ts';
import type { HookModule } from '../gpu/hooks/wgsl-subset.ts';
import type { HookParam } from '../render/hook-core.ts';
import { F_TIME } from '../render/material-layout.ts';
import type { VolumeHookBox } from '../render/volume-hook.ts';
import type { MediumTexture } from './compose.ts';

export interface MediumDefinition {
  readonly name: string;
  readonly id: number;
  readonly wgsl: string;
  readonly module: HookModule;
  readonly params: readonly HookParam[];
  readonly textures: readonly (MediumTexture & { readonly index: number; readonly repeat: boolean })[];
}

/** What one box of the hook holds: its parameters' values, live, and its steps. */
export interface MediumState {
  readonly values: Float32Array;
  /** Metres between samples, 0 for the tier's count. */
  readonly stepLength: number;
  readonly maxSteps: number;
}

/** The box's block: time, stepLength and maxSteps, the box's own ambient light, then the parameters. */
export function writeMediumBlock(out: Float32Array, state: MediumState, frame: Float32Array, box: VolumeHookBox): void {
  out[0] = frame[F_TIME];
  out[1] = state.stepLength;
  out[2] = state.maxSteps;
  if (box.ownAmbient) for (let i = 0; i < 3; i++) out[4 + i] = box.ambient[i];
  else out.fill(0, 4, 7);
  out.set(state.values, 8);
}

/** The scene's texture that `texture` names; refuses one that is missing or that a camera view draws into. */
export function sceneTextureOf<Texture>(
  def: MediumDefinition, texture: MediumDefinition['textures'][number],
  scene: { readonly textures: readonly (Texture | undefined)[]; readonly viewTargets?: readonly { readonly index: number }[] },
): Texture {
  const found = scene.textures[texture.index];
  if (found === undefined) fail(`volume hook ${def.name}: textures.${texture.name} is ${texture.index}, and the scene has no such texture (SceneContent.textures)`);
  if (scene.viewTargets?.some((t) => t.index === texture.index)) fail(`volume hook ${def.name}: textures.${texture.name} is drawn into by camera views, which march this volume too`);
  return found;
}
