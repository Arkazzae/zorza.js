// The types of zorzajs/readback: what its queue (index.ts) and each backend's copier share.

/** What Readback.read reads; without options, the whole canvas. */
export interface ReadbackOptions {
  /** A view target of the scene (TextureDesc.target), by its index in SceneContent.textures, in place of the canvas. */
  readonly texture?: number;
  /** A part of it in whole pixels, from the top left. @default all of it */
  readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /**
   * The canvas frame's scene depth in place of its colour: WebGPU only, of an Engine.frame, at the render size. It is
   * copied after the task that drew the frame, so camera views drawn to the canvas by frameViews after frame() in that
   * task replace the depth first: draw them before frame(), or in another task.
   */
  readonly depth?: boolean;
  /** Rejects the promise with its reason; the frame is not affected. */
  readonly signal?: AbortSignal;
}

/**
 * The pixels of one frame: `width` × `height`, rows from the top, each row from the left, without padding.
 * - 'rgba8unorm': 4 bytes a pixel, the canvas's display values (premultiplied on a transparent engine).
 * - 'rgba32float': 4 floats a pixel, a view target's scene-linear colour.
 * - 'depth32float': 1 float a pixel, the reverse-Z depth: 1 at the near plane, 0 where nothing was drawn.
 */
export type ReadbackResult = { readonly width: number; readonly height: number; readonly rowOrder: 'top-down' } & (
  | { readonly format: 'rgba8unorm'; readonly data: Uint8Array }
  | { readonly format: 'rgba32float' | 'depth32float'; readonly data: Float32Array }
);

/** A checked request, as a backend's copier takes it. */
export interface ReadbackRequest {
  /** The view target's ordinal in SceneCore.viewTargets, or -1 for the canvas. */
  readonly target: number;
  readonly rect: ReadbackOptions['rect'];
  readonly depth: boolean;
}

/** A backend's side for one scene. */
export interface ReadbackCopier {
  /**
   * As a frame starts (`view` as FrameHook has it): makes the frame able to serve `request`. False when it cannot yet
   * and a later frame will; throws where the request cannot be served at all.
   */
  prepare(request: ReadbackRequest, view: unknown): boolean;
  /**
   * After that frame was submitted: issues the copy and settles when the pixels are here; null when the frame did not
   * hold them after all. Throws for a rect outside the picture.
   */
  copy(request: ReadbackRequest): Promise<ReadbackResult> | null;
  /** The reader is gone: frees what it made. */
  destroy(): void;
}
