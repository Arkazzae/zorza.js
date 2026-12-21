// One record per view (a single-camera frame is one view), written each frame before culling and read by what keeps
// history across frames: the temporal resolve today, visibility history later. It holds this frame's and the last
// frame's raster and output rectangles, unjittered matrices and jitter, how many frames each history reaches back,
// whether each history is usable and why it last stopped being, and the planes culling uses.
//
// The record is made by the lazy modules that need one (camera views, the temporal resolve), so a start without them
// loads none of this; the renderer calls its methods. The camera is never jittered: LOD and picking read it as it is. Only the culling planes are widened, by the most a
// jitter can move the projection (half a pixel of the raster either way), so nothing the jittered raster covers is
// culled. Written per frame without allocating.

import { frustumPlanes, create } from '../core/math/mat4.ts';
import type { Camera } from '../scene-contract/camera.ts';

/**
 * Why a view's history stopped being usable. 'first': the view has drawn nothing before. 'cut': the game cut it.
 * 'resize': the raster or output rectangle changed size. 'camera': another camera. 'scene': another scene.
 * 'projection': the lens changed, or perspective swapped with orthographic. 'continuity': frames were drawn without
 * this camera view. 'resolve': the temporal resolve did not run last frame. 'released': the view's list was released.
 * 'none': no invalidation yet.
 */
export type ViewInvalidation =
  | 'none' | 'first' | 'cut' | 'resize' | 'camera' | 'scene' | 'projection' | 'continuity' | 'resolve' | 'released';

/**
 * One view's per-frame record (ViewList.record). Live: the arrays and fields are rewritten by each frame that draws the
 * view. Matrices are column-major and unjittered. Rectangles are (x, y, width, height): the raster one in pixels of
 * the view's own targets, the output one in pixels of its destination from the top left. While a history is invalid the
 * previous values equal the current ones.
 */
export interface ViewRecord {
  readonly raster: Int32Array;
  readonly previousRaster: Int32Array;
  readonly output: Int32Array;
  readonly previousOutput: Int32Array;
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly previousView: Float32Array;
  readonly previousProj: Float32Array;
  readonly previousViewProj: Float32Array;
  /** The sub-pixel jitter in raster pixels, 0 without a temporal resolve. */
  readonly jitter: Float32Array;
  readonly previousJitter: Float32Array;
  /** Planes culling uses: the camera's, widened by the jitter envelope when a resolve runs. */
  readonly planes: Float32Array;
  /** Engine frame the record was last written in (0 before the first). */
  frame: number;
  /** Frames of this view before this one that colour and visibility history reach back (0 when invalid). */
  colorAge: number;
  visibilityAge: number;
  /** Whether last frame's colour, or visibility result, of this view may be used. */
  colorValid: boolean;
  visibilityValid: boolean;
  /** Why the last invalidation happened; it stays until the next one. */
  reason: ViewInvalidation;
}

/** The record as the engine writes it. Methods, so that the renderer's start does not import this module. */
export interface ViewRecordWriter extends ViewRecord {
  /**
   * Writes the record for a frame that draws `camera` (updated for this frame) into a `rasterWidth` × `rasterHeight`
   * raster and the output rectangle. `resolve` says a temporal resolve runs; `view` that a camera view draws, whose
   * histories end when a frame is drawn without it (the shared poses moved on) and whose colour history restarts on a
   * changed projection matrix (an off-axis portal lens is not reprojected). A single camera keeps both, as frames of a
   * view list between its own leave its shot continuous (the game cuts it when it is not). The jitter is written
   * afterwards by the resolve (setJitter).
   */
  write(
    scene: object, camera: Camera, frame: number, rasterWidth: number, rasterHeight: number,
    outputX: number, outputY: number, outputWidth: number, outputHeight: number, resolve: boolean, view: boolean,
  ): void;
  /** Makes the next frame of the view start both histories afresh, for `reason`; 'released' does so at once. */
  invalidate(reason: ViewInvalidation): void;
  /** The resolve's jitter for the frame written, in raster pixels. */
  setJitter(x: number, y: number): void;
  /** The resolve starts afresh on a frame the record calls valid (its targets were remade). */
  dropColor(): void;
}

interface ViewRecordState extends ViewRecordWriter {
  /** Set by invalidate until the next frame takes it. */
  pending: ViewInvalidation;
  scene: object | null;
  camera: object | null;
  ortho: boolean;
  /** Whether last frame resolved. */
  resolved: boolean;
}

/** The camera's view-projection scaled for widening, reused. */
const widened = create();

export function createViewRecord(): ViewRecordWriter {
  const record: ViewRecordState = {
    raster: new Int32Array(4), previousRaster: new Int32Array(4), output: new Int32Array(4), previousOutput: new Int32Array(4),
    view: create(), proj: create(), viewProj: create(), previousView: create(), previousProj: create(), previousViewProj: create(),
    jitter: new Float32Array(2), previousJitter: new Float32Array(2), planes: new Float32Array(24),
    frame: 0, colorAge: 0, visibilityAge: 0, colorValid: false, visibilityValid: false, reason: 'none',
    pending: 'first', scene: null, camera: null, ortho: false, resolved: false,
    write, invalidate, setJitter, dropColor,
  };
  return record;
}

function invalidate(this: ViewRecordState, reason: ViewInvalidation): void {
  // A first frame stays a first frame: there is nothing older to lose.
  if (this.pending !== 'first') this.pending = reason;
  if (reason === 'released') {
    this.colorValid = this.visibilityValid = false;
    this.colorAge = this.visibilityAge = 0;
    this.reason = reason;
  }
}

function setJitter(this: ViewRecordState, x: number, y: number): void {
  this.jitter[0] = x; this.jitter[1] = y;
}

function dropColor(this: ViewRecordState): void {
  this.colorValid = false;
  this.colorAge = 0;
  this.reason = 'resolve';
}

function write(
  this: ViewRecordState, scene: object, camera: Camera, frame: number, rasterWidth: number, rasterHeight: number,
  outputX: number, outputY: number, outputWidth: number, outputHeight: number, resolve: boolean, view: boolean,
): void {
  const r = this;
  const ortho = camera.proj[15] !== 0, raster = r.raster, output = r.output;
  let both: ViewInvalidation = r.pending, color: ViewInvalidation = 'none';
  if (both === 'none') {
    if (r.scene !== scene) both = 'scene';
    else if (r.camera !== camera) both = 'camera';
    else if (view && frame !== r.frame + 1 && frame !== r.frame) both = 'continuity';
    else if (raster[2] !== rasterWidth || raster[3] !== rasterHeight || output[2] !== outputWidth || output[3] !== outputHeight) both = 'resize';
    else if (r.ortho !== ortho) both = 'projection';
  }
  if (both === 'none' && resolve) {
    if (!r.resolved) color = 'resolve';
    else if (view) {
      const proj = camera.proj, last = r.proj;
      for (let k = 0; k < 16; k++) if (last[k] !== proj[k]) { color = 'projection'; break; }
    }
  }
  const visibilityValid = both === 'none', colorValid = resolve && visibilityValid && color === 'none';
  if (visibilityValid) {
    r.previousRaster.set(raster); r.previousOutput.set(output);
    r.previousView.set(r.view); r.previousProj.set(r.proj); r.previousViewProj.set(r.viewProj);
    r.previousJitter.set(r.jitter);
  }
  raster[2] = rasterWidth; raster[3] = rasterHeight;
  output[0] = outputX; output[1] = outputY; output[2] = outputWidth; output[3] = outputHeight;
  r.view.set(camera.view); r.proj.set(camera.proj); r.viewProj.set(camera.viewProj);
  r.jitter[0] = r.jitter[1] = 0;
  if (!visibilityValid) {
    r.previousRaster.set(raster); r.previousOutput.set(output);
    r.previousView.set(r.view); r.previousProj.set(r.proj); r.previousViewProj.set(r.viewProj);
    r.previousJitter.set(r.jitter);
  }
  r.visibilityAge = visibilityValid ? r.visibilityAge + 1 : 0;
  r.colorAge = colorValid ? r.colorAge + 1 : 0;
  r.visibilityValid = visibilityValid;
  r.colorValid = colorValid;
  if (both !== 'none') r.reason = both;
  else if (color !== 'none') r.reason = color;
  r.pending = 'none';
  r.scene = scene; r.camera = camera; r.ortho = ortho; r.frame = frame; r.resolved = resolve;
  if (!resolve) {
    r.planes.set(camera.planes);
    return;
  }
  // The jitter moves NDC by under 1 / rasterWidth and 1 / rasterHeight: scale x and y of clip space down by that much
  // and the frustum of the result holds every jittered frustum.
  const m = camera.viewProj, sx = rasterWidth / (rasterWidth + 1), sy = rasterHeight / (rasterHeight + 1);
  widened.set(m);
  for (let k = 0; k < 16; k += 4) { widened[k] = m[k] * sx; widened[k + 1] = m[k + 1] * sy; }
  frustumPlanes(r.planes, widened);
}
