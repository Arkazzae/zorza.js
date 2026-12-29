// Volumes added to a running scene (zorzajs/volumes). The volume pass is made with a fixed list, so adding a box makes a
// new pass over the old boxes and the new one, and puts it in place of the old between frames. The old boxes keep their
// density grids and their state.
//
// An entry of its own: a game that never adds a volume downloads none of it.

import type { Scene } from '../engine.ts';
import { fail } from '../core/assert.ts';
import { COUNT_NONE, createMemory, record, releaseScope, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { VolumeDensityLayout } from '../render/volume-density.ts';
import { VolumeField, type VolumeDesc } from '../render/volume-fields.ts';
import type { GlVolumes } from '../render/gl/volume-pass.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { GpuVolumes } from '../render/volume-pass.ts';
import { volumeList, volumeObjects, type Volume } from './volume-object.ts';

type Pass = GpuVolumes | GlVolumes;

/** The last call of each scene: calls run one after another, each over the boxes the one before it left. */
const last = new WeakMap<object, Promise<unknown>>();

/**
 * Adds a volume to a running scene. The picture changes between two frames, when the volume's shaders are compiled; the
 * scene keeps drawing until then. WebGL 2 compiles them in one long frame. A description is checked as
 * SceneOptions.volumes checks it, and a refused one changes nothing.
 *
 * Glass and volumeFade materials receive the volume only in a scene made with `reserveVolumes: true`, or with volumes
 * that had them already.
 * @throws {EngineError} For a wrong description, and for a scene destroyed before or while it loads.
 * @experimental
 * @example
 * const fog = await addVolume(scene, { size, density, position: [0, 1, 0], halfSize: [4, 1, 4], medium });
 */
export async function addVolume(scene: Scene, desc: VolumeDesc): Promise<Volume> {
  if (scene.destroyed) fail('addVolume: the scene was destroyed');
  const internal = scene.internal;
  const next = (last.get(internal) ?? Promise.resolve()).catch(() => {}).then(() => add(scene, internal as RenderScene | GlRenderScene, desc));
  last.set(internal, next);
  return next;
}

/** `internal`: the WebGPU record, or the WebGL 2 one in its place. */
async function add(scene: Scene, internal: RenderScene | GlRenderScene, desc: VolumeDesc): Promise<Volume> {
  const memory = internal.mem;
  const gone = (): void => { if (memory.released) fail('addVolume: the scene was destroyed'); };
  gone();
  const [box] = volumeList([desc])!;
  // Refused before anything is made: the pose and medium, and the bytes of the grids.
  new VolumeField(box, null!, null, internal.volumes?.fields.length ?? 0);
  if (box.density !== undefined) new VolumeDensityLayout().set(box.size, box.density);
  if (box.detail !== undefined) new VolumeDensityLayout().set(box.detail.size, box.detail.density);
  // The new grids live in a scope of their own, which a failure releases and the scene's release reaches.
  const store: GpuMemory = createMemory(memory);
  record(memory, { label: 'volume density', destroy: () => releaseScope(store) } as OwnedGpuObject, COUNT_NONE, 0);
  const old: Pass | undefined = internal.volumes;
  const boxes = [...old?.fields ?? [], box];
  let pass: Pass;
  try {
    if ('backend' in internal && internal.backend === 'webgl2') {
      const { createGlVolumes } = await import('../render/gl/volume-pass.ts');
      gone();
      pass = createGlVolumes(internal.volumeHost!, internal, boxes as never, store);
    } else {
      const gpu = internal as RenderScene;
      const { createGpuVolumes } = await import('../render/volume-pass.ts');
      gone();
      pass = await createGpuVolumes(gpu.renderer!, gpu, boxes as never, store);
    }
  } catch (error) {
    releaseScope(store);
    gone();
    throw error;
  }
  gone();
  pass.uploadBytes += old?.uploadBytes ?? 0;
  (internal as { volumes?: Pass }).volumes = pass;
  old?.release();
  // development only {
  if (internal.volumeReaders!.some(m => (m.glass != null && !pass.caps.glass) || (m.volumeFade === true && !pass.caps.fade))) {
    console.warn('zorzajs/volumes: glass or volumeFade materials of this scene do not receive the added volume; make the scene with reserveVolumes: true');
  }
  // } development only
  const list = volumeObjects(() => (scene.internal as RenderScene).volumes);
  Object.defineProperty(scene, 'volumes', { configurable: true, enumerable: true, get: () => (scene.internal, list) });
  return list[pass.fields.length - 1]!;
}
