import type { TextureRecord } from './scene.ts';

export type Resolve = (scratch: TextureRecord, target: TextureRecord, encoder?: GPUCommandEncoder) => void;
export interface Layer {
  readonly scratch: TextureRecord;
  readonly resolve: Resolve;
  release(): void;
}
