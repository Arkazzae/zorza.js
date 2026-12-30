/** A list of numbers that grows when a step needs more, which settles after the first few. */
export class Numbers {
  data = new Float64Array(256);
  length = 0;
  room(more: number): void {
    if (this.length + more <= this.data.length) return;
    const wider = new Float64Array(Math.max(this.data.length * 2, this.length + more));
    wider.set(this.data);
    this.data = wider;
  }
}
