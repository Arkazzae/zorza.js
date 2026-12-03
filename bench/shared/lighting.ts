// Inputs shared by the quality and frame benchmarks. Colours are linear and directions are world-space.
export interface HemisphereLight {
  sky: [number, number, number];
  ground: [number, number, number];
  direction: [number, number, number];
  intensity: number;
}

export interface ImageBasedLight {
  url: string;
  intensity: number;
  /** Yaw about +Y in radians. A positive angle moves +X towards −Z. */
  rotation: number;
}

export const SKY_FILE = 'environment-sky.hdr';
export const SKY_URL = `/data/quality/${SKY_FILE}`;
export const SKY_SIZE = 256;
export const BENCH_HEMISPHERE: HemisphereLight = {
  sky: [0.83, 0.92, 1], ground: [0.54, 0.34, 0.19], direction: [0.25, 1, 0.05], intensity: 1.8,
};
export const BENCH_IBL: ImageBasedLight = { url: SKY_URL, intensity: 0.75, rotation: 0 };
