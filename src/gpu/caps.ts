// Capability record derived from adapter features (ARCHITECTURE §5). Every
// optional feature in the table is requested when offered; none is required.

export interface Caps {
  /** texture-compression-bc: BC7/BC5 textures. */
  bc: boolean;
  /** texture-compression-astc: ASTC textures. */
  astc: boolean;
  /** texture-compression-etc2: fallback compressed format. */
  etc2: boolean;
  /** timestamp-query: per-pass GPU timings, dynamic resolution. */
  timestampQuery: boolean;
  /** rg11b10ufloat-renderable: scene colour in rg11b10ufloat instead of rgba16float. */
  hdrCompact: boolean;
  /** float32-filterable: float lightmaps and probes without manual filtering. */
  floatFilter: boolean;
  /** Adapter description for logs and stats. */
  vendor: string;
  architecture: string;
  isFallbackAdapter: boolean;
  /** The backend draws temporal antialiasing (PostSettings.taa); fixed at startup. */
  taa: boolean;
  /** The backend draws screen-space reflections (PostSettings.ssr); fixed at startup. */
  ssr: boolean;
}

export const OPTIONAL_FEATURES: readonly GPUFeatureName[] = [
  'texture-compression-bc',
  'texture-compression-astc',
  'texture-compression-etc2',
  'timestamp-query',
  'rg11b10ufloat-renderable',
  'float32-filterable',
];

export function requestableFeatures(adapter: GPUAdapter, disabled: readonly string[] = []): GPUFeatureName[] {
  return OPTIONAL_FEATURES.filter(f => adapter.features.has(f) && !disabled.includes(f));
}

export function capsFromDevice(device: GPUDevice, adapter: GPUAdapter): Caps {
  const f = device.features;
  const info = adapter.info;
  return {
    bc: f.has('texture-compression-bc'),
    astc: f.has('texture-compression-astc'),
    etc2: f.has('texture-compression-etc2'),
    timestampQuery: f.has('timestamp-query'),
    hdrCompact: f.has('rg11b10ufloat-renderable'),
    floatFilter: f.has('float32-filterable'),
    vendor: info?.vendor ?? '',
    architecture: info?.architecture ?? '',
    isFallbackAdapter: !!(info as { isFallbackAdapter?: boolean } | undefined)?.isFallbackAdapter,
    // WebGPU draws temporal antialiasing; screen-space reflections come next (plan-0.6.0).
    taa: true, ssr: false,
  };
}
