// What zorzajs/occlusion takes and reports. Apart from occlusion.ts so that on WebGL 2, where the scene draws the
// ordinary way, the entry answers without loading WebGPU code.

/** What createOcclusionCulling takes. */
export interface OcclusionOptions {
  /**
   * Read the culling counters back into stats. Each read is asynchronous and arrives a few frames late;
   * it costs a buffer copy a frame and a few small objects.
   *
   * @default false
   */
  readonly counters?: boolean;
}

/** The state and, with `counters`, the results of one scene's occlusion culling. */
export interface OcclusionStats {
  /** Whether this scene culls static instances against this frame's depth. */
  active: boolean;
  /** Why it does not ('' while active): 'webgl2', or 'removed' after remove(). */
  reason: string;
  /** Whether the view drawn last has put the culling aside because it hid next to nothing; it counts again now and then. */
  suspended: boolean;
  /** Chunks the view drawn last still draws as without the culling, because what a scene edit made waits its turn. */
  waiting: number;
  /** Times the whole pool was laid out: at creation, and when a scene edit's chunks fit no free range or most records lie unused. */
  layouts: number;
  /** Static instance records the cull can draw or leave out, and the indirect draws they are grouped into. */
  candidates: number;
  groups: number;
  /**
   * With `counters`, a frame a few frames back (`frame`): candidates in admitted chunks, those outside the view, those
   * hidden behind the early depth, drawn early and late, and tests given up because a box crosses the near plane.
   * 0 without counters and before the first result.
   */
  admitted: number;
  outside: number;
  hidden: number;
  drawnEarly: number;
  drawnLate: number;
  keptNear: number;
  /** Triangles of the instances the indirect draws drew (with counters). */
  triangles: number;
  /** The depth pyramid of the view drawn last: its first level and how many levels. */
  pyramidWidth: number;
  pyramidHeight: number;
  pyramidLevels: number;
  /** Main passes culled since the culling was made, as of the counters. */
  frame: number;
}

/** A static instance the cull found hidden behind this frame's early depth. */
export interface HiddenStatic {
  /** Its place in the culling's list of instances, which a scene edit can change, and the geometry it draws. */
  readonly record: number;
  readonly geometry: number;
  /** Its world box, as the test used it. */
  readonly min: [number, number, number];
  readonly max: [number, number, number];
}

/** Zeroed figures; `reason` names why a scene does not cull by depth, which also clears `active`. */
export function createOcclusionStats(reason = ''): OcclusionStats {
  return {
    active: reason === '', reason, suspended: false, layouts: 0, waiting: 0, candidates: 0, groups: 0, admitted: 0, outside: 0, hidden: 0, drawnEarly: 0, drawnLate: 0,
    keptNear: 0, triangles: 0, pyramidWidth: 0, pyramidHeight: 0, pyramidLevels: 0, frame: 0,
  };
}
