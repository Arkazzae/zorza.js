// The scene of the teardown tests (teardown.test.ts), with every kind of GPU object a scene can own; the memory
// inspector's tests (memory-inspector.test.ts) check their totals on the same one.
import type { SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';

export function mesh(name: string, layout: 'static' | 'skinned', material: number, size = 1): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  return {
    name, layout, vertexCount: 4, vertices: new Uint8Array(4 * stride),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-size, 0, -size], aabbMax: [size, size, size], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

export function material(name: string, m: Partial<MaterialDesc> = {}): MaterialDesc {
  return {
    name, color: [1, 1, 1], emissive: [0, 0, 0], roughness: 0.5, metallic: 0,
    normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, ...m,
  };
}

export const image = (): ImageBitmap => ({ width: 8, height: 8, close() {} }) as unknown as ImageBitmap;

/**
 * Textures (mipped), a material parameter buffer, static meshes merged and instanced, a blended and a
 * skinned mesh, lightmaps, shadowed spot, point and directional lights (atlases, view buffers, depth
 * bundles) and enough lights for clusters. `extra` adds materials (other pipeline variants).
 */
export function content(extra: MaterialDesc[] = []) {
  const lights: NonNullable<SceneContent['lights']>[number][] = [
    { kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true },
    { kind: 'point', position: [2, 3, 0], color: [1, 0.8, 0.6], intensity: 20, range: 10, layer: 0, castShadows: true },
    { kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true },
  ];
  for (let i = 0; i < 12; i++) lights.push({ kind: 'point', position: [i - 6, 1, -3], color: [1, 1, 1], intensity: 2, range: 4, layer: 0 });
  return {
    meshes: [mesh('floor', 'static', 0, 8), mesh('crate', 'static', 1), mesh('glass', 'static', 2), mesh('figure', 'skinned', 3), mesh('rock', 'static', 1, 2)],
    textures: [
      { name: 'albedo', usage: 'color', colorSpace: 'srgb', image: image() },
      { name: 'normal', usage: 'normal', colorSpace: 'linear', image: image() },
      { name: 'orm', usage: 'orm', colorSpace: 'linear', image: image() },
    ],
    materials: [
      material('floor', { colorTexture: 0, normalTexture: 1, ormTexture: 2 }),
      material('crate'),
      material('glass', { alphaMode: 'blend', color: [1, 1, 1], alpha: 0.4 }),
      material('cloth', { alphaMode: 'mask', doubleSided: true, colorTexture: 0 }),
      ...extra,
    ],
    statics: [
      { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1, lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } },
      { mesh: 1, position: [-2, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
      { mesh: 1, position: [2, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
      { mesh: 1, position: [0, 0, 30], rotation: [0, 0, 0, 1], scale: 1 },
      { mesh: 2, position: [0, 1, 1], rotation: [0, 0, 0, 1], scale: 1 },
      { mesh: 4, position: [4, 0, -4], rotation: [0, 0, 0, 1], scale: 1, castShadows: false },
    ],
    lights,
    lightmaps: { width: 4, height: 4, layersPerAtlas: 1, atlasCount: 1, data: new Uint16Array(4 * 4 * 4) },
  } satisfies SceneContent;
}
