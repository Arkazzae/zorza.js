// What GPU timing knows about one view (types only, both backends): the newest span that came back, tagged with the
// frame it was drawn in and the view that drew it, and the counts of spans that never did. A single-camera frame is
// view 0. Both timers (timestamps.ts, gl-timer.ts) are live records of this shape.

export interface GpuViewSample {
  /** Index of the view in its list; 0 for a single-camera frame. */
  readonly view: number;
  /** Engine frame of the newest span, or 0 while none has arrived. */
  readonly sampleFrame: number;
  /** GPU time of that span in milliseconds. */
  readonly spanMs: number;
  /**
   * That span's raw timestamps in GPU nanoseconds (WebGPU). Both are 0 on WebGL 2, whose time-elapsed queries give a
   * duration only.
   */
  readonly beginNs: number;
  readonly endNs: number;
  /** Spans that arrived. */
  readonly samples: number;
  /** Frames not measured: every readback or query slot was busy, or another time-elapsed query was open. */
  readonly dropped: number;
  /** Frames measured whose result was thrown away: a disjoint GPU, a frame that failed, a readback that failed. */
  readonly expired: number;
}
