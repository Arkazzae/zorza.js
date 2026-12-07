type Vector = readonly [number, number, number];

interface DirectedLight {
  /** Unit direction in which light travels, in world space. */
  readonly direction: Vector;
  readonly color: Vector;
  readonly intensity: number;
}

interface Spot extends DirectedLight {
  readonly position: Vector;
  readonly range: number;
  /** Inner and outer half-angles in radians. */
  readonly inner: number;
  readonly outer: number;
}

export interface ShadowLighting {
  readonly enabled: boolean;
  readonly sun: DirectedLight;
  /** Shadowed spots: the shadow scene's two; none in S16 sway (sway-scene.ts SWAY_LIGHTING). */
  readonly spots: readonly Spot[];
  readonly resolution: number;
  readonly cascades: number;
  readonly distance: number;
  readonly split: number;
  /** Dedicated ground material, for the one receiver that does not cast. */
  readonly groundMaterial: number;
}

function direction(x: number, y: number, z: number): Vector {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

export const SHADOW_LIGHTING: ShadowLighting = {
  enabled: true,
  sun: { color: [1, 0.96, 0.9], intensity: 3, direction: direction(-0.45, -1, -0.5) },
  spots: [
    { color: [1, 0.9, 0.77], intensity: 160, position: [-14, 12, 28], direction: direction(0.35, -1, -0.2), range: 48, inner: 0.48, outer: 0.65 },
    { color: [0.83, 0.91, 1], intensity: 160, position: [18, 12, -24], direction: direction(-0.3, -1, -0.2), range: 48, inner: 0.48, outer: 0.65 },
  ],
  resolution: 1024, cascades: 4, distance: 120, split: 0.75, groundMaterial: 0,
};
