import type { TextureRecord } from './scene.ts';

export type Resolve = (scratch: TextureRecord, target: TextureRecord, encoder?: GPUCommandEncoder) => void;
export interface Layer {
  readonly scratch: TextureRecord;
  readonly extraPasses?: number;
  /** Set only while scratch contains the last complete render. Writes and filters use the straight target. */
  source?: TextureRecord | undefined;
  useScratch(target: TextureRecord, enabled: boolean): void;
  readonly resolve: Resolve;
  release(): void;
}
