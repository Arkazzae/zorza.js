/**
 * A world-space vector or RGB triplet for the diffuse GI producer.
 */
export type DiffuseGiVec3 = readonly [number, number, number];

export interface DiffuseGiGrid {
  readonly bounds: { readonly min: DiffuseGiVec3; readonly max: DiffuseGiVec3 };
  readonly size: DiffuseGiVec3;
  /** x-fast, six contiguous linear RGB E/π values per probe. */
  readonly irradiance: Float32Array;
  /** x-fast, six (mean distance, second moment) pairs, normalized to maxRayDistance. */
  readonly visibility: Float32Array;
  readonly maxRayDistance: number;
  /**
   * x-fast, three world-space floats per probe: how far the producer moved a probe it found inside geometry from its
   * lattice point, toward the outside, at most 0.45 of a probe spacing on each axis. Zero for a probe at its lattice
   * point. The receiver reads each probe's visibility from there and keeps the trilinear weights of the lattice.
   * The producer always sets it; a grid without it has every probe at its lattice point.
   */
  readonly offsets?: Float32Array;
  /**
   * True when the producer was given a sky: the field holds the sky's light, so the receiver replaces the scene's
   * ambient diffuse with it instead of adding the sky a second time.
   */
  readonly includesSky?: boolean;
}

export interface DiffuseGiMesh {
  /** Indexed opaque, consistently wound triangles in local space. */
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly albedo: ArrayLike<number>;
  /** Linear outgoing radiance independent of direct lighting. Defaults to zero. */
  readonly emission?: ArrayLike<number>;
  readonly position?: ArrayLike<number>;
  /** Local-to-world quaternion [x, y, z, w]. Defaults to identity. */
  readonly rotation?: ArrayLike<number>;
  /** Opaque backsides always occlude. This also lets them emit and bounce. */
  readonly doubleSided?: boolean;
}

interface LightCommon { readonly intensity: number; readonly color?: ArrayLike<number> }

export type DiffuseGiLight = (LightCommon & {
  readonly kind: 'point';
  readonly position: ArrayLike<number>;
  /** Smooth finite range, in world units. Defaults to no range cutoff. */
  readonly range?: number;
}) | (LightCommon & {
  readonly kind: 'spot';
  readonly position: ArrayLike<number>;
  /** Axis from the light into the scene. Cone half-angles in radians. */
  readonly direction: ArrayLike<number>;
  readonly innerAngle: number;
  readonly outerAngle: number;
  readonly range?: number;
}) | (LightCommon & {
  readonly kind: 'directional';
  /** Direction the light travels. */
  readonly direction: ArrayLike<number>;
});

export interface DiffuseGiOptions {
  readonly bounds: DiffuseGiGrid['bounds'];
  readonly size: ArrayLike<number>;
  readonly maxRayDistance: number;
  readonly raysPerProbe?: number;
  readonly meshes: readonly DiffuseGiMesh[];
  readonly lights: readonly DiffuseGiLight[];
  /**
   * Radiance beyond maxRayDistance. One linear RGB triplet for a constant sky or six consecutive
   * triplets (+X, −X, +Y, −Y, +Z, −Z) blended by squared world direction components. Defaults to black.
   */
  readonly sky?: ArrayLike<number>;
  /**
   * Generations of bounced light after the direct one, from 0 (default, one bounce of direct light) to 8. Each
   * generation lights every hit by albedo × the previous generation's field there, as the receiver reads it.
   */
  readonly bounces?: number;
}

export interface DiffuseGiUpdate {
  readonly start: number;
  readonly count: number;
  readonly complete: boolean;
  /** Ray queries traced: primary rays whose cached hit could not be reused, plus shadow rays. */
  readonly rays: number;
}

/**
 * Caller-owned storage for an update result. Omit it to receive an independent snapshot, which allocates.
 */
export type DiffuseGiUpdateTarget = { -readonly [K in keyof DiffuseGiUpdate]: DiffuseGiUpdate[K] };

export interface DiffuseGi {
  readonly grid: DiffuseGiGrid;
  readonly pendingProbes: number;
  readonly raysPerProbe: number;
  /** Replace the rigid pose and invalidate the grid. Omitted rotation retains the current orientation. */
  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void;
  setLight(index: number, light: DiffuseGiLight): void;
  /** Replace the sky (3 or 18 values, as in DiffuseGiOptions.sky) and invalidate the grid. Allocates nothing, so it can run every frame. */
  setSky(radiance: ArrayLike<number>): void;
  /** Replace a mesh's emission, linear outgoing radiance, and invalidate the grid. Allocates nothing. */
  setMeshEmission(index: number, emission: ArrayLike<number>): void;
  /**
   * Solve one contiguous range, up to 8 probes by default. Cursor wraps between calls. Without `out` the result is a
   * new object, a convenience for occasional calls; a frame loop passes a record made once and allocates nothing.
   */
  update(maxProbes?: number, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate;
  /** Recompute the whole grid for the latest scene and return its stable payload. */
  bake(): DiffuseGiGrid;
}

export interface DynamicDiffuseGiOptions extends DiffuseGiOptions {
  /** Keep the last solve while a probe is stale (default), or black out the stale irradiance until it is replaced. */
  readonly stale?: 'keep' | 'dark';
}

/** Reused on every update. Consume the first rangeCount entries of both arrays before calling update again.
 */
export interface DynamicDiffuseGiUpdate extends Omit<DiffuseGiUpdate, 'start'> {
  /** Total probes to upload, including any blackouts. count only counts solves. */
  readonly changed: number;
  readonly rangeCount: number;
  /** Sorted non-overlapping spans suitable for whole-grid uploads. */
  readonly starts: Uint16Array;
  readonly counts: Uint16Array;
}

/** One-bounce probe field with automatic spatial invalidation. */
export interface DynamicDiffuseGi extends Omit<DiffuseGi, 'update' | 'setMeshTransform' | 'setSky' | 'setMeshEmission'> {
  /** Replace the rigid pose and invalidate intersecting primary and shadow paths at either pose. */
  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void;
  /** Replace the sky radiance and invalidate the probes with a ray that left the scene. An unchanged sky does nothing. */
  setSky(radiance: ArrayLike<number>): void;
  /** Replace a mesh's emission and invalidate the probes with a ray that hit its lit side. Unchanged does nothing. */
  setMeshEmission(index: number, emission: ArrayLike<number>): void;
  /** False before the first solve and after a potentially relevant change, even if stale irradiance was retained. */
  isProbeValid(index: number): boolean;
  /** Solve at most maxProbes pending probes (default 8). Zero only publishes pending blackouts. */
  update(maxProbes?: number): DynamicDiffuseGiUpdate;
}
