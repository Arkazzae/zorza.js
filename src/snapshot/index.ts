// The entry of `zorzajs/snapshot` (package.json "exports"): a scene as versioned JSON and back. A game that does not
// import it downloads none of it.

export { hashAsset, saveScene, type SaveOptions, type SnapshotOmission, type SnapshotVariants } from './save.ts';
export { addSubtree, restoreScene, type AddedSubtree, type AddSubtreeOptions, type ResolvedAssets, type RestoredScene, type RestoreOptions } from './restore.ts';
export { parseSnapshot, snapshotToJson, type SnapshotMigrations } from './check.ts';
export {
  SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type SceneSnapshot, type SnapshotAsset, type SnapshotBlock, type SnapshotCamera,
  type SnapshotData, type SnapshotLight, type SnapshotMaterial, type SnapshotNode, type SnapshotParams, type SnapshotPart,
  type SnapshotPlacement, type SnapshotRef, type SnapshotSettings,
} from './types.ts';
