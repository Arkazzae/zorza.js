// The properties a KHR_animation_pointer channel can move besides a texture transform (glTF 2.0 extension
// KHR_animation_pointer, with the object model of KHR_lights_punctual, KHR_node_visibility and
// KHR_materials_emissive_strength). One row per property: the packer matches a pointer against `object` and `path`,
// the pack stores `name`, the reader checks `size`, and the player clamps to `min`..`max` (cubic splines overshoot).
// A further material factor is a row here and a case in src/anim/property-tracks.ts.

/** Which glTF array a pointer's index is in. */
export type PointerObject = 'material' | 'light' | 'camera' | 'node';
/** The type of a value: a number, a linear RGB colour, a colour with alpha, or a switch (stepped only). */
export type PointerValueType = 'number' | 'color' | 'color-alpha' | 'boolean';

export interface PointerProperty {
  /** The name the pack stores; unique over all objects. */
  readonly name: string;
  readonly object: PointerObject;
  /** The JSON pointer below `/materials/{i}/`, `/cameras/{i}/` and so on. */
  readonly path: string;
  readonly type: PointerValueType;
  readonly min: number;
  readonly max: number;
}

const BIG = 3.4e38;
const row = (object: PointerObject, name: string, path: string, type: PointerValueType, min = 0, max = BIG): PointerProperty =>
  ({ object, name, path, type, min, max });

export const POINTER_PROPERTIES: readonly PointerProperty[] = [
  row('material', 'baseColor', 'pbrMetallicRoughness/baseColorFactor', 'color-alpha', 0, 1),
  row('material', 'metallic', 'pbrMetallicRoughness/metallicFactor', 'number', 0, 1),
  row('material', 'roughness', 'pbrMetallicRoughness/roughnessFactor', 'number', 0, 1),
  row('material', 'normalScale', 'normalTexture/scale', 'number', -BIG),
  row('material', 'occlusionStrength', 'occlusionTexture/strength', 'number', 0, 1),
  row('material', 'emissive', 'emissiveFactor', 'color'),
  row('material', 'emissiveStrength', 'extensions/KHR_materials_emissive_strength/emissiveStrength', 'number'),
  row('light', 'lightColor', 'color', 'color'),
  row('light', 'intensity', 'intensity', 'number'),
  row('light', 'range', 'range', 'number', 1e-6),
  row('light', 'innerAngle', 'spot/innerConeAngle', 'number', 0, Math.PI / 2),
  row('light', 'outerAngle', 'spot/outerConeAngle', 'number', 0, Math.PI / 2),
  row('camera', 'fovY', 'perspective/yfov', 'number', 1e-4, Math.PI - 1e-4),
  // glTF's ymag is half the view's height; its sign only mirrors.
  row('camera', 'ymag', 'orthographic/ymag', 'number', -BIG),
  row('node', 'visible', 'extensions/KHR_node_visibility/visible', 'boolean', 0, 1),
];

/** Floats per value of a property. */
export function pointerSize(type: PointerValueType): number {
  return type === 'color' ? 3 : type === 'color-alpha' ? 4 : 1;
}

export function pointerProperty(name: unknown): PointerProperty | undefined {
  return POINTER_PROPERTIES.find((p) => p.name === name);
}
