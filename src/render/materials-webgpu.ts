// The WebGPU side of materials.ts: the default textures and samplers, each material's bind group, the material set
// with its params buffer, and their upload. Only the WebGPU renderer and its edit applier import it, so a WebGL 2
// start, which shares materials.ts's tables and checks, does not download it (tools/check-architecture.ts).

import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { TextureSampledAs } from '../gpu/texture-levels.ts';
import { createBufferWithData, createTexture } from '../gpu/resources-webgpu.ts';
import type { ResolvedMaterial, ResolvedTexture } from './content-defaults.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';
import type { FogSpace } from './fog.ts';
import {
  CLAMP_SAMPLER_KEY, DEFAULT_SAMPLER_KEY, FEATURE_CLEARCOAT, FEATURE_GLASS, FEATURE_THICKNESS_MAP,
  FEATURE_TRANSMISSION_MAP, GROUP_ABSENT_SHIFT, NO_HOOK_TEXTURES, buildResolvedMaterialTables, featureSpecular, groupFeatures, materialFeatures2, optional,
  maskTextures, materialGroupKeys, materialHookGroup, materialHookTextures, materialSamplerState, samplerKey,
  materialOptions, dirtyRun, nextDirtyRun, type MaterialHook, type MaterialSet, type MeshStreams, type SamplerState,
} from './materials.ts';

/**
 * The GPUSamplerDescriptor of a sampler state. Anisotropic filtering (the tier's `anisotropy`) is kept
 * only where WebGPU allows it, with every filter linear. 'none' between mip levels clamps the level of
 * detail instead of asking for a texture without mips, because one image may feed a material that
 * mipmaps and one that does not: with equal linear filters the clamp is 0; with a nearest filter it
 * is 0.25 under a nearest mipmap filter, which still picks the full-size level, because at a clamp
 * of 0 a minified texture was filtered with the magnification filter (measured on Vulkan, ARCHITECTURE §8).
 */
export function samplerDescriptor(s: SamplerState, anisotropy: number, label: string): GPUSamplerDescriptor {
  const linear = s.magFilter === 'linear' && s.minFilter === 'linear';
  const mipmapFilter = s.mipmapFilter === 'none' ? (linear ? 'linear' : 'nearest') : s.mipmapFilter;
  const d: GPUSamplerDescriptor = {
    label,
    addressModeU: s.addressModeU, addressModeV: s.addressModeV,
    magFilter: s.magFilter, minFilter: s.minFilter, mipmapFilter,
    maxAnisotropy: linear && mipmapFilter === 'linear' ? Math.max(1, Math.min(16, anisotropy | 0)) : 1,
  };
  if (s.mipmapFilter === 'none') d.lodMaxClamp = linear ? 0 : 0.25;
  return d;
}

/** Shared resources for every scene: neutral default textures and samplers. */
export interface MaterialDefaults {
  /** 1×1 white sRGB (base colour, emissive). */
  white: GPUTexture;
  /** 1×1 flat normal (0.5, 0.5) in rg8unorm. */
  flatNormal: GPUTexture;
  /** 1×1 white linear ORM: occlusion 1, roughness × 1, metallic × 1. */
  whiteLinear: GPUTexture;
  repeatSampler: GPUSampler;
  clampSampler: GPUSampler;
  /** Material samplers by samplerKey: the two above from the start, others made at scene build as content asks for them. */
  readonly samplers: Map<string, GPUSampler>;
  /** The tier's anisotropy, for samplers made later. */
  readonly anisotropy: number;
}

export function createMaterialDefaults(device: GPUDevice, mem: GpuMemory, anisotropy: number): MaterialDefaults {
  const solid = (label: string, format: GPUTextureFormat, bytes: number[]): GPUTexture => {
    const texture = createTexture(device, mem, { label, size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture }, new Uint8Array(bytes), { bytesPerRow: 256 }, [1, 1]);
    return texture;
  };
  const sampler = (mode: 'repeat' | 'clamp-to-edge'): GPUSampler => device.createSampler(samplerDescriptor(
    { addressModeU: mode, addressModeV: mode, magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }, anisotropy, `material.${mode}`,
  ));
  const repeatSampler = sampler('repeat'), clampSampler = sampler('clamp-to-edge');
  return {
    white: solid('default.white', 'rgba8unorm-srgb', [255, 255, 255, 255]),
    flatNormal: solid('default.normal', 'rg8unorm', [128, 128]),
    whiteLinear: solid('default.orm', 'rgba8unorm', [255, 255, 255, 255]),
    repeatSampler,
    clampSampler,
    samplers: new Map([[DEFAULT_SAMPLER_KEY, repeatSampler], [CLAMP_SAMPLER_KEY, clampSampler]]),
    anisotropy,
  };
}

/** The engine's sampler for a state: one per distinct state, made the first time a scene build asks (never in a frame). */
export function materialSampler(device: GPUDevice, defaults: MaterialDefaults, s: SamplerState): GPUSampler {
  const key = samplerKey(s);
  let sampler = defaults.samplers.get(key);
  if (sampler === undefined) {
    sampler = device.createSampler(samplerDescriptor(s, defaults.anisotropy, `material.${key}`));
    defaults.samplers.set(key, sampler);
  }
  return sampler;
}

/**
 * The frame's upload point for material parameters: writes each run of marked blocks of the scene's copy to `params`
 * and unmarks it; returns the bytes written (0 when nothing changed). Allocation-free.
 */
export function uploadMaterialParams(device: GPUDevice, set: MaterialSet<GPUBuffer>): number {
  let total = 0;
  for (let at = set.dirtyFirst; nextDirtyRun(set, at); at = dirtyRun.end) {
    const first = dirtyRun.first * 4, bytes = (dirtyRun.end - dirtyRun.first) * 4;
    device.queue.writeBuffer(set.params, first, set.data.buffer, set.data.byteOffset + first, bytes);
    total += bytes;
  }
  return total;
}

/** What makes a material's bind groups (createMaterialSet, and a scene edit's materials). */
export interface MaterialGroupContext {
  readonly device: GPUDevice;
  readonly layout: GPUBindGroupLayout;
  readonly defaults: MaterialDefaults;
  readonly params: GPUBuffer;
  readonly featureLayout?: (groupFeatures: number) => GPUBindGroupLayout;
  /** By texture index; a missing one is not referred to. */
  readonly textures: readonly (GPUTexture | undefined)[];
  readonly textureDescs: readonly (Pick<ResolvedTexture, 'name' | 'usage' | 'target'> | undefined)[];
}

/**
 * The bind group of material `i`, the first of its full key, to be group `groupIndex` of the set, and the
 * plain-layout group the shadow pass binds for it:
 * the same group, or for a KHR_materials_specular material one made for its plain key unless `plain` has it (made
 * groups are added to `plain`).
 */
export function makeMaterialGroup(
  ctx: MaterialGroupContext, m: ResolvedMaterial, i: number, word: number, key: string, plain: Map<string, GPUBindGroup>, groupIndex: number,
  hookGroup = 0, hookTextures: readonly (number | null)[] = NO_HOOK_TEXTURES,
): { readonly group: GPUBindGroup; readonly plain: GPUBindGroup } {
  const { device, layout, defaults, params, featureLayout, textures, textureDescs } = ctx;
  const sampler = materialSamplerState(m);
  const spec = featureSpecular(word), sp = m.specular ?? {};
  const glass = word & FEATURE_GLASS ? m.glass! : null;
  const transmission = word & FEATURE_TRANSMISSION_MAP ? glass?.transmissionTexture : undefined;
  const thickness = word & FEATURE_THICKNESS_MAP ? glass?.thicknessTexture : undefined;
  // A texture fits a slot when its GPU format does: base colour, emissive and specular share
  // rgba8unorm-srgb (one image may feed all), normal and ORM have their own formats.
  const pick = (index: number | undefined, usage: TextureDesc['usage'], fallback: GPUTexture): GPUTexture => {
    if (index == null) return fallback;
    const t = textures[index] ?? fail(`material ${i} (${m.name}): texture ${index} is not in the scene`);
    // A view target (TextureDesc.target) holds the scene colour's float format: a colour slot samples it as linear.
    const target = textureDescs[index]?.target !== undefined && (usage === 'color' || usage === 'emissive');
    // A block-compressed texture fills the slot its upload recorded (TextureSampledAs), any other one of its own format.
    if (!target && ((t as TextureSampledAs).sampledAs ?? t.format) !== fallback.format) {
      fail(`texture ${textureDescs[index]?.name} (${textureDescs[index]?.usage}, ${t.format}) cannot be used as ${usage} (${fallback.format}); a slot takes a 2D picture of its own usage, and a typed 3D or array texture (texels) goes to a hook (MaterialDesc.hook, HookDesc.textureTypes, MaterialDesc.hookTextures)`);
    }
    return t;
  };
  const label = `material set ${groupIndex}`;
  const entries: GPUBindGroupEntry[] = [
    { binding: 0, resource: { buffer: params } },
    { binding: 1, resource: materialSampler(device, defaults, sampler) },
    { binding: 2, resource: pick(m.colorTexture, 'color', defaults.white).createView() },
    { binding: 3, resource: pick(m.normalTexture, 'normal', defaults.flatNormal).createView() },
    { binding: 4, resource: pick(m.ormTexture, 'orm', defaults.whiteLinear).createView() },
    { binding: 5, resource: pick(m.emissiveTexture, 'emissive', defaults.white).createView() },
  ];
  // The hook's textures (hooks.ts HOOK_TEXTURE_BINDING…), any float texture of the scene, white where the material gives
  // none, and the material's sampler again for them.
  if (hookTextures.length > 0) {
    for (let k = 0; k < hookTextures.length; k++) {
      const t = hookTextures[k];
      entries.push({ binding: 10 + k, resource: (t === null ? defaults.white : textures[t] ?? fail(`material ${i} (${m.name}): texture ${t} is not in the scene`)).createView() });
    }
    entries.push({ binding: 18, resource: materialSampler(device, defaults, sampler) });
  }
  // A material with group-1 textures beyond the engine's (specular, glass, the coat) has a group of its own and binds
  // the plain one in the shadow pass.
  const coat = word & FEATURE_CLEARCOAT ? m.clearcoat! : null;
  const own = optional.m?.entries(m, pick, defaults, device, materialSampler) ?? [];
  const extra = spec !== 0 || coat !== null || own[0];
  let plainGroup = plain.get(key);
  if (!extra || plainGroup === undefined) {
    // A vertex hook with parameters reads them through a layout of its own (materialHookGroup).
    if (hookGroup !== 0 && !featureLayout) fail(`material ${i} (${m.name}): a vertex hook with parameters needs the extended material layout`);
    const plainLayout = hookGroup === 0 ? layout : featureLayout!(hookGroup);
    plainGroup = device.createBindGroup({ label: `${label}${extra ? '.shadow' : ''}`, layout: plainLayout, entries });
    plain.set(key, plainGroup);
  }
  if (!extra) return { group: plainGroup, plain: plainGroup };
  if (!featureLayout) fail(`material ${i} (${m.name}): KHR_materials_specular, glass or a clear coat needs the extended material layout`);
  const features = groupFeatures(word, materialFeatures2(m)) | hookGroup;
  const group = device.createBindGroup({
    label,
    layout: featureLayout(features),
    entries: [
      ...entries,
      // In the layout's order, less the maps glass does not sample (materials.ts GROUP_ABSENT_SHIFT).
      ...[
        ...(spec === 0 ? [] : [
          { binding: 6, resource: pick(sp.strengthTexture, 'specular', defaults.white).createView() },
          { binding: 7, resource: pick(sp.colorTexture, 'specular', defaults.white).createView() },
        ]),
        ...(glass === null ? [] : [
          { binding: 8, resource: pick(transmission, 'transmission', defaults.whiteLinear).createView() },
          { binding: 9, resource: pick(thickness, 'thickness', defaults.whiteLinear).createView() },
        ]),
        ...(coat === null ? [] : [
          { binding: 19, resource: pick(coat.strengthTexture, 'orm', defaults.whiteLinear).createView() },
          { binding: 20, resource: pick(coat.roughnessTexture, 'orm', defaults.whiteLinear).createView() },
          { binding: 21, resource: pick(coat.normalTexture, 'normal', defaults.flatNormal).createView() },
        ]),
      ].filter((_, k) => !((features >>> (GROUP_ABSENT_SHIFT + k)) & 1)),
      ...own,
    ],
  });
  return { group, plain: plainGroup };
}

/**
 * The GPU half of the materials: the parameter buffer and the bind groups. `capacity` (default the number of
 * materials) sizes the per-material tables and the parameter regions, so that a scene edit can add materials up to it
 * without moving a block (RFC 22); MaterialSet.count is the capacity, which the frame uniform carries as the stride.
 */
export function createMaterialSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, defaults: MaterialDefaults,
  descs: readonly ResolvedMaterial[], textureDescs: readonly Pick<ResolvedTexture, 'name' | 'usage' | 'target'>[], textures: readonly GPUTexture[],
  featureLayout?: (groupFeatures: number) => GPUBindGroupLayout, fog: FogSpace | null = null, glassFallback = false, secondary: MeshStreams = false,
  hooks: ReadonlyMap<string, MaterialHook> | null = null, capacity = descs.length,
): MaterialSet<GPUBuffer, GPUBindGroup> {
  const n = descs.length;
  const own = buildResolvedMaterialTables(descs, textures.length, fog, glassFallback, secondary, hooks, capacity > n);
  // Room for more only in an editable scene, whose build loaded the options' code (materials.ts needsMaterialOptions).
  const tables = capacity === n ? own : materialOptions.m!.capacity(own, n, capacity);
  const { data, featuresOf, features2Of, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names, animatedOf, unseen, unseenIdentity } = tables;
  const bindGroupOf = new Uint16Array(capacity);
  const keys = new Map<string, number>();
  const bindGroups: GPUBindGroup[] = [];
  // Plain-layout groups by their key, for the depth passes (MaterialSet.shadowBindGroups). The list is always its own:
  // a material with group-1 textures past the engine's may come with a later edit.
  const plain = new Map<string, GPUBindGroup>();
  const shadowBindGroups: GPUBindGroup[] = [];
  const params = createBufferWithData(device, mem, 'material params', data, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const ctx: MaterialGroupContext = { device, layout, defaults, params, featureLayout, textures, textureDescs };
  for (let i = 0; i < n; i++) {
    const m = descs[i];
    const hookGroup = materialHookGroup(m, hooks), hookTextures = materialHookTextures(m, hooks);
    const [key, fullKey] = materialGroupKeys(m, i, tables, materialSamplerState(m), hookGroup, hookTextures);
    let g = keys.get(fullKey);
    if (g === undefined) {
      g = bindGroups.length;
      keys.set(fullKey, g);
      const made = makeMaterialGroup(ctx, m, i, featuresOf[i], key, plain, g, hookGroup, hookTextures);
      bindGroups.push(made.group);
      shadowBindGroups.push(made.plain);
    }
    bindGroupOf[i] = g;
  }
  device.queue.writeBuffer(params, 0, data);
  return {
    params, count: capacity, bindGroups, shadowBindGroups, keys, plainGroups: plain, featuresOf, features2Of, bindGroupOf, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names,
    maskTextures: maskTextures(descs, alphaOf),
    data, dirtyFirst: 0, dirtyEnd: 0, version: 0, animatedOf, unseen, unseenIdentity, hookOf: tables.hookOf, noCastOf: tables.noCastOf,
    ...(tables.hookParamsOf ? { hookParamsOf: tables.hookParamsOf } : {}), shared: tables.shared,
    ...(tables.secondaryOf ? { secondaryOf: tables.secondaryOf } : {}),
  };
}
