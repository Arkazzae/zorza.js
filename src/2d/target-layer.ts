import type { DrawScene, TextureRecord } from './scene.ts';

/** Present a full-size mask or singly filtered image over transparent black.
 * Both store straight RGBA. Masks have no scratch layer. Keep the ordinary
 * path for chains, whose sRGB8 rounding can affect a partially covered edge. */
export function fullLayer<R extends TextureRecord, B>(
  scene: DrawScene<R, B>, p: Float32Array, width: number, height: number,
): R | undefined {
  if (scene.visible !== 1 || scene.batchCount !== 1 || scene.clear[3] !== 0 ||
      scene.batchEffect?.[0] || scene.batchBlend?.[0] || scene.shapeStream || scene.emissionBuffer) return;
  const image = scene.batchTexture[0];
  if (!image?.renderTarget || (image.layer && !image.layer.singleFilter) || image.width !== width || image.height !== height ||
      image.linear || p[0] !== Math.fround(2 / width) || p[1] !== Math.fround(-2 / height) || p[2] !== -1 || p[3] !== 1) return;
  const q = scene.upload;
  if (q[0] === 0 && q[1] === 0 && q[2] === width && q[3] === 0 && q[4] === 0 && q[5] === height &&
      q[6] === 0 && q[7] === 0 && q[8] === 1 && q[9] === 1 &&
      q[10] === 1 && q[11] === 1 && q[12] === 1 && q[13] === 1) return image;
}

export type Resolve = (scratch: TextureRecord, target: TextureRecord, encoder?: GPUCommandEncoder) => void;
export interface Layer {
  readonly scratch: TextureRecord;
  readonly extraPasses?: number;
  readonly singleFilter?: boolean;
  readonly motion?: {
    valid: boolean;
    prepare<R extends TextureRecord, B>(scene: DrawScene<R, B>): boolean;
    take(): boolean;
  } | undefined;
  /** A submitted group update acknowledges its filter inputs. */
  committed?(): void;
  /** Set only while scratch contains the last complete render. Writes and filters use the straight target. */
  source?: TextureRecord | undefined;
  useScratch(target: TextureRecord, enabled: boolean): void;
  readonly resolve: Resolve;
  release(): void;
}
