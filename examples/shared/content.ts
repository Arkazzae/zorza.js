// Small helpers for assembling SceneContent by hand in examples.

import type {
  LightDesc, MaterialDesc, MeshDesc, SceneContent, StaticInstanceDesc, TextureDesc,
} from '../../src/render/content-types.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import type { Camera } from '../../src/scene/camera.ts';
import type { PostSettings, Scene, SceneOptions } from '../../src/engine.ts';

export interface ContentBuilder {
  meshes: MeshDesc[];
  textures: TextureDesc[];
  materials: MaterialDesc[];
  statics: StaticInstanceDesc[];
  lights: LightDesc[];
}

export function contentBuilder(): ContentBuilder {
  return { meshes: [], textures: [], materials: [], statics: [], lights: [] };
}

export function addMesh(c: ContentBuilder, m: MeshDesc): number {
  c.meshes.push(m);
  return c.meshes.length - 1;
}

export function addTexture(c: ContentBuilder, t: TextureDesc): number {
  c.textures.push(t);
  return c.textures.length - 1;
}

export function addMaterial(c: ContentBuilder, m: Partial<MaterialDesc> & { name: string }): number {
  c.materials.push({
    baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 0.5, metallicFactor: 0,
    normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
    ...m,
  });
  return c.materials.length - 1;
}

export function addStatic(c: ContentBuilder, s: Partial<StaticInstanceDesc> & { mesh: number }): number {
  c.statics.push({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1, ...s });
  return c.statics.length - 1;
}

/** Linear RGB from 8-bit sRGB components. */
export function srgb(r: number, g: number, b: number, a = 1): number[] {
  return [srgbToLinear(r / 255), srgbToLinear(g / 255), srgbToLinear(b / 255), a];
}

export function quatY(angle: number): number[] {
  return [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];
}

export function quatX(angle: number): number[] {
  return [Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)];
}

export function finishContent(c: ContentBuilder, extra: Partial<SceneContent> = {}): SceneContent {
  return { meshes: c.meshes, textures: c.textures, materials: c.materials, statics: c.statics, lights: c.lights, ...extra };
}

/** What the viewer needs from a demo scene. */
export interface DemoScene {
  content: SceneContent;
  options: SceneOptions;
  /** Load time: spawn dynamic instances. */
  setup(scene: Scene): void;
  /** Per frame, allocation-free. `time` is simulation seconds. */
  update(scene: Scene, time: number, dt: number): void;
  /** Camera pose for frame `frame` (deterministic path) or the orbit default. */
  orbit: { yaw: number; pitch: number; distance: number; target: number[] };
  /** When true the viewer flies shotCamera in interactive mode too (time-driven). */
  autoCamera?: boolean;
  /** Deterministic camera path used in shot mode. */
  shotCamera(camera: Camera, frame: number): void;
  envIntensity: number;
  exposure: number;
  /** Post settings this scene starts with (viewer URL switches override them). */
  post?: Partial<PostSettings>;
}
