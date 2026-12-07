// What asks a scene's frames to split its main pass around an opaque colour capture (ARCHITECTURE §20), shared by
// both renderers: forward-pass.ts on WebGPU, gl/renderer.ts on WebGL 2. Kept without WGSL so WebGL 2 code can import it.

/**
 * What asks a scene's frames to split the main pass. Test switches for now (viewer `split=1|depth|show`,
 * `blend=0`); the engine's glass will add the flag its cull sets. Read every frame, written at any time.
 */
export interface SplitRequest {
  /** Split on every frame, as a frame with glass in view will (ARCHITECTURE §20, piece G2's proof). */
  force: boolean;
  /**
   * Split, and make part A's depth single-sampled between the parts for a part-B reader (none exists yet:
   * the glass reads none). Only where the tier has scene depth (knobs.depthOfField) and MSAA: the
   * nearest-sample resolve of §7 into the shared scene depth.
   */
  depth: boolean;
  /** Split, and let the output pass read opaqueColor in place of the scene colour. */
  show: boolean;
  /**
   * Draw only what part A draws: no glass and no blended item (static blend bundles, dynamic blended items and the late
   * draws): the picture `show` should give.
   */
  skipBlended: boolean;
}

export function createSplitRequest(): SplitRequest {
  return { force: false, depth: false, show: false, skipBlended: false };
}
