import { F_INV_VIEW_PROJ, F_TIME, F_VIEW_PROJ } from './frame-uniforms.ts';
import type { VolumeFrame } from './volume-parameters.ts';

export const HISTORY_FLOATS = 36;

/** Keeps the previous projection and the volume indices that actually wrote history in that frame. */
export class VolumeHistoryClock {
  readonly data = new Float32Array(HISTORY_FLOATS);
  readonly #seen: Int16Array;
  readonly #previous = new Float32Array(16);
  #frameIndex = -1;
  #width = 0;
  #height = 0;
  #canReproject = false;

  constructor(fields: number) {
    this.#seen = new Int16Array(fields).fill(-1);
  }

  begin(frame: VolumeFrame, chronologicalHistory: boolean): void {
    const next = frame.uniform[F_TIME + 2];
    this.#canReproject = chronologicalHistory && next === (this.#frameIndex + 1) % 4096
      && frame.marchWidth === this.#width && frame.marchHeight === this.#height;
    if (!this.#canReproject) this.#seen.fill(-1);
    this.data.set(this.#previous);
    for (let i = 0; i < 16; i++) {
      this.data[16 + i] = frame.uniform[F_INV_VIEW_PROJ + i];
      this.#previous[i] = frame.uniform[F_VIEW_PROJ + i];
    }
    this.#frameIndex = next;
    this.#width = frame.marchWidth;
    this.#height = frame.marchHeight;
  }

  mark(field: number): void {
    this.data[32] = this.#canReproject && this.#seen[field] === (this.#frameIndex + 4095) % 4096 ? 1 : 0;
    this.#seen[field] = this.#frameIndex;
  }

  clear(): void { this.#frameIndex = -2; }
}
