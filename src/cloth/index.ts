// `zorzajs/cloth`: curtains, laundry, flags and coats. A net of points solved on the CPU (world.ts) drives a finer
// skinned mesh (mesh.ts, draw.ts). The engine never imports it.

export { createClothWorld, ClothWorld, Cloth, ClothCapsule, type ClothWorldOptions, type ClothDef } from './world.ts';
export { clothMesh, clothSkin, type ClothGrid, type ClothMeshInput } from './mesh.ts';
export { type ClothScene, type ClothInstanceOptions } from './draw.ts';
export { MAX_CLOTH_POINTS, type ClothShape } from './net.ts';
