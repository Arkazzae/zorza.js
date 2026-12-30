// The simulation runs on the CPU. The same skinned meshes work on both rendering backends.
export { createClothWorld, ClothWorld, type ClothWorldOptions } from './simulation.ts';
export { Cloth, type ClothDef, type Detail } from './cloth.ts';
export { ClothCapsule, Backdrop } from './contact.ts';
export { fabrics, type Fabric } from './fabric.ts';
export { type ClothBudget, type ClothView } from './detail.ts';
export { type ClothShape } from './rest.ts';
export { clothMesh, clothSkin, type ClothGrid, type ClothMeshInput } from './mesh.ts';
export { clothPatches, clothGridPatches, type ClothPatch, type HungMesh, type NetShape } from './patches.ts';
export { type DrawPatch } from './patch-draw.ts';
export { type ClothScene, type ClothInstanceOptions } from './draw.ts';
export { MAX_CLOTH_POINTS } from './net.ts';
