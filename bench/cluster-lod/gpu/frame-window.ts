/** Single-view GPU timings can be delivered several frames after submission. Collect by origin, even when
 * a readback repeats, skips a frame or arrives out of order. Never fill a gap with warm-up or drain work. */
export class FrameWindow {
  readonly first: number;
  readonly end: number;
  readonly main: number[] = [];
  readonly total: number[] = [];
  readonly #seen: Uint8Array;

  constructor(first: number, frames: number) {
    if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(frames) || frames < 1) {
      throw new RangeError('Expected positive frame numbers');
    }
    this.first = first;
    this.end = first + frames;
    this.#seen = new Uint8Array(frames);
  }

  get complete(): boolean { return this.total.length === this.#seen.length; }

  collect(origin: number | undefined, view: number | null | undefined, main: number, total: number): void {
    if (origin === undefined || !Number.isInteger(origin) || origin < this.first || origin >= this.end || view !== 0) return;
    const slot = origin - this.first;
    if (this.#seen[slot]) return;
    if (!(Number.isFinite(main) && main >= 0 && Number.isFinite(total) && total > 0)) throw new Error('Invalid GPU timing');
    this.#seen[slot] = 1;
    this.main.push(main);
    this.total.push(total);
  }
}
