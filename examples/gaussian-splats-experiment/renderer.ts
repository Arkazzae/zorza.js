// What the self-contained renderers (webgpu.ts, webgl2.ts) share. They draw flat-coloured triangles with reverse-Z
// depth writes, then the splats back to front with premultiplied blending, depth-tested and writing no depth, straight
// into 8 bits in the encoding the splat colours have (the training images are blended that way).

/** x, y, z, r, g, b per triangle vertex; colours are written as given. */
export type TriangleData = Float32Array<ArrayBuffer>;

export interface SplatView {
  readonly viewProj: Float32Array;
  readonly near: number;
  /** Added screen variance in px^2 (project.ts BLUR). */
  readonly blur: number;
  readonly background: readonly [number, number, number];
}

export interface SplatRenderer {
  readonly backend: 'webgpu' | 'webgl2';
  readonly adapter: string;
  /** Bytes of the buffers, textures and depth this renderer made (the canvas excluded). */
  readonly gpuBytes: number;
  /** Uploads the packed splats (data.ts) and triangles; replaces the earlier scene. */
  setScene(splats: Float32Array<ArrayBuffer>, count: number, triangles: TriangleData): void;
  /** Uploads a back-to-front order of the splat indices. */
  setOrder(order: Uint32Array<ArrayBuffer>): void;
  draw(view: SplatView): void;
  /** Draws and reads back: RGBA rows from the top. */
  read(view: SplatView): Promise<Uint8Array>;
  /** Resolves when the GPU has finished what was submitted. */
  finish(): Promise<void>;
  /** Errors the device or context reported. */
  errors(): string[];
  destroy(): void;
}
