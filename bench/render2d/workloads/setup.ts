export type Backend = 'webgpu' | 'webgl2';
export interface Fixture {
  backend: Backend | 'canvas2d';
  draw(frame: number): void;
  profile?(frame: number): void;
  verify?(pixels: Uint8ClampedArray, frame: number): void;
  metrics?(): Record<string, unknown>;
  /** Resource calibration and parity checks before the timed draw loop. */
  prepare?(): Promise<void>;
  /** Measure the canonical glow gain in display RGB. */
  gain?(pixels: Uint8ClampedArray): number;
  setBloomEnabled?(enabled: boolean): void;
  /** Report the fixture's target allocations in bytes. */
  targetBytes?(): number;
}

export type Inputs = {
  canvas: HTMLCanvasElement;
  backend: Backend;
  mode: string;
  width: number;
  height: number;
  scene: string;
  match?: number;
};

export async function pixi(options: Inputs, bloom = false) {
  const pkg = bloom ? './pixi-bloom.mjs' : './pixi.min.mjs';
  const module = await import(pkg);
  const { WebGLRenderer, WebGPURenderer } = module;
  const renderer = options.backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
  await renderer.init({ canvas: options.canvas, width: options.width, height: options.height,
    resolution: 1, antialias: false, backgroundAlpha: 1,
    format: options.backend === 'webgpu' ? navigator.gpu.getPreferredCanvasFormat() : 'rgba8unorm' });
  return { module, renderer };
}
