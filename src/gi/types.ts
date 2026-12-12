/**
 * A world-space vector or RGB triplet for the diffuse GI producer.
 * @experimental
 */
export type DiffuseGiVec3 = readonly [number, number, number];

/** @experimental */
export interface DiffuseGiGrid {
  readonly bounds: { readonly min: DiffuseGiVec3; readonly max: DiffuseGiVec3 };
  readonly size: DiffuseGiVec3;
  /** x-fast, six contiguous linear RGB E/π values per probe. */
  readonly irradiance: Float32Array;
  /** x-fast, six (mean distance, second moment) pairs, normalized to maxRayDistance. */
  readonly visibility: Float32Array;
  readonly maxRayDistance: number;
}

/** @experimental */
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

/** @experimental */
export type DiffuseGiLight = (LightCommon & {
  readonly kind: 'point';
  readonly position: ArrayLike<number>;
  /** Smooth finite range, in world units. Defaults to no range cutoff. */
  readonly range?: number;
}) | (LightCommon & {
  readonly kind: 'directional';
  /** Direction the light travels. */
  readonly direction: ArrayLike<number>;
});

/** @experimental */
export interface DiffuseGiOptions {
  readonly bounds: DiffuseGiGrid['bounds'];
  readonly size: ArrayLike<number>;
  readonly maxRayDistance: number;
  readonly raysPerProbe?: number;
  readonly meshes: readonly DiffuseGiMesh[];
  readonly lights: readonly DiffuseGiLight[];
}

/** @experimental */
export interface DiffuseGiUpdate {
  readonly start: number;
  readonly count: number;
  readonly complete: boolean;
  /** Ray queries traced: primary rays whose cached hit could not be reused, plus shadow rays. */
  readonly rays: number;
}

/**
 * Caller-owned storage for an update result. Omit it to receive an independent snapshot, which allocates.
 * @experimental
 */
export type DiffuseGiUpdateTarget = { -readonly [K in keyof DiffuseGiUpdate]: DiffuseGiUpdate[K] };

/** @experimental */
export interface DiffuseGi {
  readonly grid: DiffuseGiGrid;
  readonly pendingProbes: number;
  readonly raysPerProbe: number;
  /** Replace the rigid pose and invalidate the grid. Omitted rotation retains the current orientation. */
  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void;
  setLight(index: number, light: DiffuseGiLight): void;
  /**
   * Solve one contiguous range, up to 8 probes by default. Cursor wraps between calls. Without `out` the result is a
   * new object, a convenience for occasional calls; a frame loop passes a record made once and allocates nothing.
   */
  update(maxProbes?: number, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate;
  /** Recompute the whole grid for the latest scene and return its stable payload. */
  bake(): DiffuseGiGrid;
}
