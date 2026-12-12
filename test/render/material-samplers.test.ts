// Material samplers (ARCHITECTURE §5): one sampler per material at group 1, binding 1, made once per
// distinct state; a material without one draws with exactly the sampler, bind groups and shaders of
// before; the shadow pass's alpha test binds the same bind group, so it samples the same way.
import { test } from 'node:test';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import assert from 'node:assert/strict';
import forwardWgsl, { forwardPlacedWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { MATERIAL_GROUP, bindingsWgsl, layoutEntries } from '../../src/render/bindings.ts';
import type { MaterialDesc, MaterialSampler, MeshDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import {
  CLAMP_SAMPLER_KEY, DEFAULT_SAMPLER_KEY, UVX_SHIFT, buildMaterialTables, materialSamplerState, materialTextures, samplerKey, type SamplerState,
} from '../../src/render/materials.ts';
import { createMaterialDefaults, createMaterialSet, samplerDescriptor } from '../../src/render/materials-webgpu.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { installFakeWebGpu } from './fakes.ts';

const BASE: MaterialDesc = {
  name: 'm', roughnessFactor: 0.5,
};
const ADDRESS = ['repeat', 'clamp-to-edge', 'mirror-repeat'] as const;
const FILTER = ['linear', 'nearest'] as const;
const MIPMAP = ['linear', 'nearest', 'none'] as const;

function everyState(): SamplerState[] {
  const out: SamplerState[] = [];
  for (const addressModeU of ADDRESS) for (const addressModeV of ADDRESS) for (const magFilter of FILTER) for (const minFilter of FILTER) {
    for (const mipmapFilter of MIPMAP) out.push({ addressModeU, addressModeV, magFilter, minFilter, mipmapFilter });
  }
  return out;
}

test('sampler state: the defaults, wrap as a default for both axes, sampler fields over it; bad values fail at load naming the material', () => {
  assert.equal(samplerKey(materialSamplerState(BASE)), DEFAULT_SAMPLER_KEY);
  assert.equal(samplerKey(materialSamplerState({ ...BASE, wrap: 'repeat' })), DEFAULT_SAMPLER_KEY);
  assert.equal(samplerKey(materialSamplerState({ ...BASE, sampler: {} })), DEFAULT_SAMPLER_KEY);
  // The explicit default is the default: glTF's REPEAT, LINEAR and LINEAR_MIPMAP_LINEAR spelled out share its sampler.
  const spelled: MaterialSampler = { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' };
  assert.equal(samplerKey(materialSamplerState({ ...BASE, sampler: spelled })), DEFAULT_SAMPLER_KEY);
  assert.equal(samplerKey(materialSamplerState({ ...BASE, wrap: 'clamp' })), CLAMP_SAMPLER_KEY);
  assert.equal(samplerKey(materialSamplerState({ ...BASE, sampler: { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' } })), CLAMP_SAMPLER_KEY);
  assert.deepEqual(materialSamplerState({ ...BASE, wrap: 'clamp', sampler: { addressModeV: 'mirror-repeat', minFilter: 'nearest', mipmapFilter: 'none' } }), {
    addressModeU: 'clamp-to-edge', addressModeV: 'mirror-repeat', magFilter: 'linear', minFilter: 'nearest', mipmapFilter: 'none',
  });
  const bad = (sampler: unknown) => ({ ...BASE, name: 'tile', sampler } as unknown as MaterialDesc);
  assert.throws(() => buildMaterialTables([BASE, bad({ addressModeU: 'clamp' })], 0), /material 1 \(tile\): bad sampler\.addressModeU clamp/);
  assert.throws(() => buildMaterialTables([bad({ magFilter: 'cubic' })], 0), /material 0 \(tile\): bad sampler\.magFilter cubic/);
  assert.throws(() => buildMaterialTables([bad({ mipmapFilter: 'off' })], 0), /bad sampler\.mipmapFilter off/);
  assert.throws(() => buildMaterialTables([{ ...BASE, wrap: 'mirror' } as unknown as MaterialDesc], 0), /material 0 \(m\): bad wrap mirror/);
  // The sampler does not touch the texture set, so it never adds a pipeline variant.
  assert.equal(materialTextures({ ...BASE, baseColorTexture: 0, sampler: { magFilter: 'nearest' } }), materialTextures({ ...BASE, baseColorTexture: 0 }));
});

test('sampler descriptors: the default is the descriptor of before; anisotropy only where WebGPU allows it; no mipmaps samples the full-size level', () => {
  // What createMaterialDefaults created before samplers were per material, field for field.
  assert.deepEqual(samplerDescriptor(materialSamplerState(BASE), 8, 'material.repeat'), {
    label: 'material.repeat', addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8,
  });
  assert.equal(samplerDescriptor(materialSamplerState(BASE), 64, 'x').maxAnisotropy, 16);
  assert.equal(samplerDescriptor(materialSamplerState(BASE), 0, 'x').maxAnisotropy, 1);
  const keys = new Set<string>();
  for (const s of everyState()) {
    keys.add(samplerKey(s));
    const d = samplerDescriptor(s, 8, 'x');
    assert.equal(d.addressModeU, s.addressModeU);
    assert.equal(d.addressModeV, s.addressModeV);
    assert.equal(d.magFilter, s.magFilter);
    assert.equal(d.minFilter, s.minFilter);
    // WebGPU: maxAnisotropy > 1 needs magFilter, minFilter and mipmapFilter all 'linear' (else createSampler is a validation error).
    const allLinear = d.magFilter === 'linear' && d.minFilter === 'linear' && d.mipmapFilter === 'linear';
    assert.equal(d.maxAnisotropy, allLinear ? 8 : 1, samplerKey(s));
    if (s.mipmapFilter === 'none') {
      assert.ok(d.lodMaxClamp !== undefined && d.lodMaxClamp < 0.5, samplerKey(s));
      // Only the full-size level: a nearest mipmap filter rounds a level of detail below 0.5 to level 0; a linear one needs 0.
      if (d.mipmapFilter === 'linear') assert.equal(d.lodMaxClamp, 0);
      // With different magnification and minification filters the clamp stays above 0, so a minified texel still takes the minification filter.
      if (s.magFilter !== s.minFilter) assert.ok((d.lodMaxClamp as number) > 0);
    } else {
      assert.equal(d.mipmapFilter, s.mipmapFilter);
      assert.equal(d.lodMaxClamp, undefined);
    }
  }
  assert.equal(keys.size, 108);
});

// ---- createMaterialSet on a device that records what it is asked for ----

interface Recorded { samplers: GPUSamplerDescriptor[]; bindGroups: { label?: string; entries: GPUBindGroupEntry[] }[] }

function recordingDevice(): { device: GPUDevice; rec: Recorded } {
  const rec: Recorded = { samplers: [], bindGroups: [] };
  const texture = (d: GPUTextureDescriptor) => ({ label: d.label, format: d.format, mipLevelCount: d.mipLevelCount ?? 1, createView: () => ({}), destroy() {} });
  const device = {
    createSampler: (d: GPUSamplerDescriptor) => { rec.samplers.push(d); return { kind: 'sampler', descriptor: d }; },
    createBindGroup: (d: { label?: string; entries: GPUBindGroupEntry[] }) => { rec.bindGroups.push(d); return { kind: 'bindGroup', entries: d.entries }; },
    createBuffer: (d: GPUBufferDescriptor) => ({ label: d.label, size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {} }),
    createTexture: texture,
    queue: { writeBuffer() {}, writeTexture() {} },
  };
  return { device: device as unknown as GPUDevice, rec };
}

const textures = (device: GPUDevice) => [
  device.createTexture({ label: 'albedo', size: [4, 4], format: 'rgba8unorm-srgb', usage: 0 }),
  device.createTexture({ label: 'other', size: [4, 4], format: 'rgba8unorm-srgb', usage: 0 }),
];
const TEXTURE_DESCS = [
  { name: 'albedo', usage: 'baseColor', colorSpace: 'srgb' },
  { name: 'other', usage: 'baseColor', colorSpace: 'srgb' },
] as const;
const samplerOf = (group: GPUBindGroup): GPUSampler => (group as unknown as { entries: GPUBindGroupEntry[] }).entries.find((e) => e.binding === 1)!.resource as GPUSampler;

test('one sampler per distinct state, made at scene build and kept for later scenes; equal states share it, and default content uses the sampler of before', () => {
  const { device, rec } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  assert.equal(rec.samplers.length, 2, 'the engine starts with the repeat and clamp samplers, as before');
  const clampU: MaterialSampler = { addressModeU: 'clamp-to-edge' };
  const descs: MaterialDesc[] = [
    { ...BASE, name: 'plain', baseColorTexture: 0 },
    { ...BASE, name: 'plain2', baseColorTexture: 0, baseColorFactor: [0.5, 0.5, 0.5, 1] },
    { ...BASE, name: 'clampU', baseColorTexture: 0, sampler: clampU },
    { ...BASE, name: 'clampU-other', baseColorTexture: 1, sampler: { ...clampU, addressModeV: 'repeat' } },
    { ...BASE, name: 'wrap', baseColorTexture: 0, wrap: 'clamp' },
    { ...BASE, name: 'clamp-both', baseColorTexture: 0, sampler: { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' } },
    { ...BASE, name: 'pixel', baseColorTexture: 0, sampler: { magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'none' } },
    { ...BASE, name: 'untextured' },
  ];
  const layout = {} as GPUBindGroupLayout;
  const set = createMaterialSet(device, createMemory(), layout, defaults, descs.map(resolveMaterial), TEXTURE_DESCS, textures(device));
  // Two new states (clamp U only; nearest without mipmaps): two samplers more, never one per material.
  assert.equal(rec.samplers.length, 4);
  assert.deepEqual(rec.samplers.slice(2).map((d) => d.label), ['material.clamp-to-edge|repeat|linear|linear|linear', 'material.repeat|repeat|nearest|nearest|none']);
  // Bind groups: per texture set and sampler state. Equal states over equal textures share one.
  assert.deepEqual(Array.from(set.bindGroupOf), [0, 0, 1, 2, 3, 3, 4, 5]);
  assert.equal(samplerOf(set.bindGroups[0]), defaults.repeatSampler);
  assert.equal(samplerOf(set.bindGroups[5]), defaults.repeatSampler);
  assert.equal(samplerOf(set.bindGroups[3]), defaults.clampSampler);
  assert.equal(samplerOf(set.bindGroups[1]), samplerOf(set.bindGroups[2]));
  assert.equal((samplerOf(set.bindGroups[4]) as unknown as { descriptor: GPUSamplerDescriptor }).descriptor.magFilter, 'nearest');
  // A later scene asks for no sampler it was made for already.
  const again = createMaterialSet(device, createMemory(), layout, defaults, descs.slice(2, 4).map(resolveMaterial), TEXTURE_DESCS, textures(device));
  assert.equal(rec.samplers.length, 4);
  assert.equal(samplerOf(again.bindGroups[0]), samplerOf(set.bindGroups[1]));
});

test('default content: the bind groups partition materials exactly as the key of before did, in the same order', () => {
  const { device } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const descs: MaterialDesc[] = [];
  for (let i = 0; i < 24; i++) {
    descs.push({
      ...BASE, name: `m${i}`, ...(i % 3 ? { baseColorTexture: i % 2 } : {}), ...(i % 5 === 0 ? { wrap: 'clamp' as const } : {}),
      ...(i % 4 === 1 ? { wrap: 'repeat' as const } : {}), ...(i % 7 === 3 ? { normalUv: [2, 0, 0, 2, 0, 0], normalTexture: 0 } : {}),
    });
  }
  // normalTexture 0 is an sRGB texture here: the format check would refuse it, so give the normal slot a texture of its own format.
  const texs = [...textures(device), device.createTexture({ label: 'n', size: [4, 4], format: 'rg8unorm', usage: 0 })];
  const fixed = descs.map((m) => (m.normalTexture === 0 ? { ...m, normalTexture: 2 } : m));
  const set = createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults, fixed.map(resolveMaterial), [...TEXTURE_DESCS, { name: 'n', usage: 'normal' }], texs);
  // The key createMaterialSet had before samplers were per material.
  const before = new Map<string, number>();
  const want = fixed.map((m) => {
    const key = `${m.baseColorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${m.wrap ?? 'repeat'}|${materialTextures(m) >> UVX_SHIFT}`;
    if (!before.has(key)) before.set(key, before.size);
    return before.get(key)!;
  });
  assert.deepEqual(Array.from(set.bindGroupOf), want);
  for (let i = 0; i < fixed.length; i++) {
    assert.equal(samplerOf(set.bindGroups[set.bindGroupOf[i]]), fixed[i].wrap === 'clamp' ? defaults.clampSampler : defaults.repeatSampler);
  }
});

test('group 1 keeps its one sampler binding, which every texture lookup of the forward and shadow shaders uses', () => {
  assert.deepEqual(MATERIAL_GROUP.filter((d) => 'sampler' in d.entry).map((d) => d.binding), [1]);
  assert.equal(layoutEntries(MATERIAL_GROUP).length, 6);
  assert.ok(bindingsWgsl(1, MATERIAL_GROUP).includes('@group(1) @binding(1) var materialSampler: sampler;'));
  for (const text of [forwardWgsl, forwardPlacedWgsl(), shadowDepthWgsl]) {
    const lookups = text.match(/textureSample\((baseColorTex|normalTex|ormTex|emissiveTex), [A-Za-z]+/g) ?? [];
    assert.ok(lookups.length > 0);
    for (const l of lookups) assert.ok(l.endsWith('materialSampler'), l);
  }
});

// ---- the shadow pass through the whole engine on the fake WebGPU ----

function quad(name: string, material: number): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

interface FakeObject { kind: string; label?: string; refs?: FakeObject[]; descriptor?: GPUSamplerDescriptor }

test('the shadow pass alpha-tests a mask material through the bind group, and so the sampler, its forward draw uses', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const device = fake.device() as unknown as { createRenderBundleEncoder: (d: unknown) => { finish: (f?: unknown) => FakeObject } };
    const bundles: FakeObject[] = [];
    const make = device.createRenderBundleEncoder.bind(device);
    device.createRenderBundleEncoder = (d: unknown) => {
      const enc = make(d);
      const finish = enc.finish.bind(enc);
      enc.finish = (f?: unknown) => { const b = finish(f); bundles.push(b); return b; };
      return enc;
    };
    const image = { width: 8, height: 8, close() {} } as unknown as ImageBitmap;
    const fence: MaterialSampler = { addressModeU: 'clamp-to-edge', addressModeV: 'mirror-repeat', magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest' };
    const content = {
      meshes: [quad('floor', 0), quad('fence', 1)],
      textures: [{ name: 'leaves', usage: 'baseColor', colorSpace: 'srgb', image }],
      materials: [
        { ...BASE, name: 'floor' },
        { ...BASE, name: 'fence', alphaMode: 'mask', doubleSided: true, baseColorTexture: 0, sampler: fence },
      ],
      statics: [
        { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 4 },
        { mesh: 1, position: [0, 1, 0], rotation: [0, 0, 0, 1], scale: 1 },
      ],
      lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true }],
    } satisfies SceneContent;
    const scene = await engine.createScene(content);
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 6, 0, 0, 0);
    engine.frame(scene, camera, 16.7);
    const fenceSampler = (o: FakeObject): boolean => o.kind === 'sampler' && o.label === `material.${samplerKey(materialSamplerState(content.materials[1]))}`;
    const groupsWith = (b: FakeObject): FakeObject[] => (b.refs ?? []).filter((r) => r.kind === 'bindGroup' && (r.refs ?? []).some(fenceSampler));
    const depth = bundles.filter((b) => /\.depth$/.test(b.label ?? ''));
    const forward = bundles.filter((b) => !/\.depth$/.test(b.label ?? ''));
    assert.ok(depth.length > 0, 'the scene records shadow depth bundles');
    const shadowGroups = depth.flatMap(groupsWith);
    const forwardGroups = forward.flatMap(groupsWith);
    assert.ok(shadowGroups.length > 0, 'a shadow bundle binds the fence material with its own sampler');
    assert.ok(forwardGroups.length > 0, 'a forward bundle binds it too');
    // One bind group object for both passes: the shadow's alpha test cannot sample differently from what is drawn.
    assert.equal(new Set([...shadowGroups, ...forwardGroups]).size, 1);
    const sampler = shadowGroups[0].refs!.find(fenceSampler)!;
    assert.equal(sampler.descriptor?.addressModeU, 'clamp-to-edge');
    assert.equal(sampler.descriptor?.addressModeV, 'mirror-repeat');
    assert.equal(sampler.descriptor?.magFilter, 'nearest');
    assert.equal(sampler.descriptor?.maxAnisotropy, 1);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a material set with room for more: the same blocks at the capacity\'s stride, empty slots past the materials', () => {
  const { device } = recordingDevice();
  const defaults = createMaterialDefaults(device, createMemory(), 8);
  const descs = [
    { ...BASE, name: 'a', baseColorTexture: 0, baseColorFactor: [0.2, 0.4, 0.6, 1] },
    { ...BASE, name: 'b', baseColorTexture: 1, uvScaleOffset: [2, 2, 0.5, 0.25] },
    { ...BASE, name: 'c', alphaMode: 'blend' as const },
  ].map(resolveMaterial);
  const exact = createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults, descs, TEXTURE_DESCS, textures(device));
  const roomy = createMaterialSet(device, createMemory(), {} as GPUBindGroupLayout, defaults, descs, TEXTURE_DESCS, textures(device), undefined, null, false, false, null, 8);
  assert.deepEqual([exact.count, roomy.count], [3, 8]);
  // Block k of material i: k · 3 + i in the exact set, k · 8 + i with room for 8; the blocks of the empty slots are zero.
  const regions = exact.data.length / (MATERIAL_FLOATS * 3);
  assert.ok(Number.isInteger(regions) && regions >= 1);
  assert.equal(roomy.data.length, MATERIAL_FLOATS * regions * 8);
  for (let k = 0; k < regions; k++) {
    for (let i = 0; i < 8; i++) {
      const got = [...roomy.data.subarray((k * 8 + i) * MATERIAL_FLOATS, (k * 8 + i + 1) * MATERIAL_FLOATS)];
      const want = i < 3 ? [...exact.data.subarray((k * 3 + i) * MATERIAL_FLOATS, (k * 3 + i + 1) * MATERIAL_FLOATS)] : new Array<number>(MATERIAL_FLOATS).fill(0);
      assert.deepEqual(got, want, `region ${k}, material ${i}`);
    }
  }
  assert.deepEqual([...roomy.featuresOf.subarray(0, 3)], [...exact.featuresOf]);
  assert.deepEqual([...roomy.alphaOf], [...exact.alphaOf, 0, 0, 0, 0, 0]);
  assert.deepEqual([...roomy.bindGroupOf.subarray(0, 3)], [...exact.bindGroupOf]);
  assert.deepEqual([...roomy.uv.subarray(0, 12)], [...exact.uv]);
  assert.equal(roomy.uv.length, 32);
  assert.deepEqual(roomy.names, ['a', 'b', 'c', '', '', '', '', '']);
  assert.equal(roomy.bindGroups.length, exact.bindGroups.length);
});
