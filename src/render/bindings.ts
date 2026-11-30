// The three forward bind groups (ARCHITECTURE §5) defined once: the table
// yields both the GPUBindGroupLayoutEntry lists and the WGSL declarations.
// Reserved bindings (probes) are part of the layout now and bound to dummies,
// so the probe pass plugs in without a layout change. Scenes without shadows
// or clustered lights bind 1-texel / 64-byte dummies in their place.

// GPUShaderStage values from the WebGPU spec; literals so this module loads in Node.
const VERTEX = 1;
const FRAGMENT = 2;

export interface BindingDef {
  readonly binding: number;
  readonly wgsl: string;
  readonly visibility: number;
  readonly entry: Omit<GPUBindGroupLayoutEntry, 'binding' | 'visibility'>;
}

/** Group 0 — frame: changes once per frame. */
export const FRAME_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<uniform> frame: Frame', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
  // Light list sized at scene build; frame.counts.x lights are live.
  { binding: 1, wgsl: 'var<storage, read> lights: array<Light>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Shadow atlas: one depth32float page per array layer (shadow-maps.ts).
  { binding: 2, wgsl: 'var shadowAtlas: texture_depth_2d_array', visibility: FRAGMENT, entry: { texture: { sampleType: 'depth', viewDimension: '2d-array' } } },
  { binding: 3, wgsl: 'var shadowSampler: sampler_comparison', visibility: FRAGMENT, entry: { sampler: { type: 'comparison' } } },
  { binding: 4, wgsl: 'var envCube: texture_cube<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: 'cube' } } },
  { binding: 5, wgsl: 'var envSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  { binding: 6, wgsl: 'var lightmaps: texture_2d_array<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d-array' } } },
  { binding: 7, wgsl: 'var<storage, read> probes: array<vec4f>', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Clustered lighting (cluster-lights.ts): per-cluster (first, count) into clusterLights.
  { binding: 8, wgsl: 'var<storage, read> clusterGrid: array<vec2u>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  // Clustered lighting: light indices referenced by clusterGrid, ascending within a cluster.
  { binding: 9, wgsl: 'var<storage, read> clusterLights: array<u32>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
];

/** Group 1 — material: one bind group per distinct texture set. */
export const MATERIAL_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<storage, read> materials: array<MaterialParams>', visibility: FRAGMENT, entry: { buffer: { type: 'read-only-storage' } } },
  { binding: 1, wgsl: 'var materialSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  { binding: 2, wgsl: 'var baseColorTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 3, wgsl: 'var normalTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 4, wgsl: 'var ormTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 5, wgsl: 'var emissiveTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
];

/**
 * Group 2 — draw: one bind group per draw list (static world, dynamic set).
 * instance_index → drawOrder → instances[] record → transforms[] slot.
 */
export const DRAW_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<storage, read> instances: array<Instance>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Transforms, two vec4 per slot: (position, uniform scale), (rotation quaternion).
  { binding: 1, wgsl: 'var<storage, read> transforms: array<vec4f>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Joint matrices, same 3×4 row layout.
  { binding: 2, wgsl: 'var<storage, read> joints: array<vec4f>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  // Record index of each drawn instance, in draw order.
  { binding: 3, wgsl: 'var<storage, read> drawOrder: array<u32>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
];

export function layoutEntries(defs: readonly BindingDef[]): GPUBindGroupLayoutEntry[] {
  return defs.map(d => ({ binding: d.binding, visibility: d.visibility, ...d.entry }) as GPUBindGroupLayoutEntry);
}

export function bindingsWgsl(group: number, defs: readonly BindingDef[]): string {
  return defs.map(d => `@group(${group}) @binding(${d.binding}) ${d.wgsl};`).join('\n') + '\n';
}
