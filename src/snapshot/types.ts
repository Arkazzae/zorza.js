// The JSON of a scene snapshot, version 1. Plain records only: numbers, strings, booleans, arrays and objects. A
// node's fields are named as GltfNode's (src/exchange/gltf-export.ts) where they mean the same: id, name, parent,
// position, rotation (a quaternion), scale, visible, mesh, materials, tint, camera, light. Here meshes, materials and
// cameras are named, not numbered among an export's own lists.

/** The `format` field of a snapshot. */
export const SNAPSHOT_FORMAT = 'zorzajs-scene';
/** The newest `version` this build writes and reads. */
export const SNAPSHOT_VERSION = 1;

/** Application data kept with a group or a linked object (SceneNode.data): what JSON can hold. */
export type SnapshotData = null | boolean | number | string | readonly SnapshotData[] | { readonly [key: string]: SnapshotData };

/** One asset the scene's content was made from. The bytes are never in the snapshot. */
export interface SnapshotAsset {
  readonly name: string;
  /** 'sha256:' and 64 hex digits of the asset's bytes (hashAsset). */
  readonly hash: string;
}

/** A mesh or a material of the content: its name, or its index when it has no name of its own. */
export type SnapshotRef = string | number;

/** Instance field or hook parameter values by name. */
export type SnapshotParams = Readonly<Record<string, number | readonly number[]>>;

/**
 * A group, or one object of the scene. At most one of `mesh`, `model`, `camera`, `light` and `placement` is set; a
 * node with none is a group. A parent is listed before its children.
 */
export interface SnapshotNode {
  readonly id: string;
  readonly name?: string;
  /** The id of a group (the node was added to it) or of a mesh or model instance (instance.parent); absent for a root. */
  readonly parent?: string;
  /** Local to the parent. */
  readonly position: readonly number[];
  /** Quaternion [x, y, z, w]. */
  readonly rotation: readonly number[];
  /** The Euler angles in radians and their order, where the object knows them (rotation.y += d works after a restore). */
  readonly euler?: readonly [number, number, number, 'XYZ' | 'YXZ' | 'ZXY' | 'ZYX' | 'YZX' | 'XZY'];
  /** One number for all axes, or three. */
  readonly scale: number | readonly number[];
  /** The object's own flag: a hidden parent still hides it. */
  readonly visible: boolean;
  readonly data?: SnapshotData;
  readonly tags?: readonly string[];
  readonly mesh?: SnapshotRef;
  /** A model of the content (scene.add of a loaded model). */
  readonly model?: string;
  /** The name of a camera in `cameras`. */
  readonly camera?: string;
  /** An index into `lights`. */
  readonly light?: number;
  /** The id of a placement in `placements`, with `source`: a packed node of it, linked into a group. */
  readonly placement?: string;
  /** The glTF source index of that packed node. */
  readonly source?: number;
  /** The material of each submesh. */
  readonly materials?: readonly SnapshotRef[];
  /** The chosen material variant (SnapshotVariants), in place of `materials`. */
  readonly variant?: string;
  /** Linear RGBA. */
  readonly tint?: readonly number[];
  readonly user?: readonly number[];
  /** scaleU, scaleV, offsetU, offsetV. */
  readonly uv?: readonly number[];
  /** Instance field values (SceneOptions.instanceFields). */
  readonly params?: SnapshotParams;
  readonly castShadows?: boolean;
  readonly visibility?: number;
  readonly lightMask?: number;
  /** For a child of an instance. */
  readonly onParentRemoved?: 'remove' | 'detach';
  /** Morph target weights of a mesh instance, or of each part of a model instance. */
  readonly morph?: readonly (readonly number[])[];
  /** What casts, the visibility bits and the light mask of each part of a model whose pack gives its nodes flags. */
  readonly parts?: readonly { readonly castShadows: boolean; readonly visibility: number; readonly lightMask: number }[];
}

export interface SnapshotLight {
  /** Its slot in the scene's light list. */
  readonly slot: number;
  readonly name?: string;
  readonly kind: 'point' | 'spot' | 'directional';
  readonly color: readonly number[];
  readonly intensity: number;
  /** Absent for a light in a group: its node holds its place. */
  readonly position?: readonly number[];
  readonly direction?: readonly number[];
  readonly range?: number;
  /** Local light radius in metres. When absent, keep the radius of the resolved light. */
  readonly radius?: number;
  readonly innerAngle?: number;
  readonly outerAngle?: number;
  readonly layer: number;
  readonly channels: number;
  readonly castShadows: boolean;
  readonly visible: boolean;
  readonly tags?: readonly string[];
}

export interface SnapshotCamera {
  readonly name: string;
  readonly projection: 'perspective' | 'orthographic';
  readonly fovY: number;
  readonly near: number;
  readonly height: number;
  readonly far: number;
  readonly safeArea?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /** `Camera.mask`, kept only when it leaves a bit out. From 0.9.0. */
  readonly mask?: number;
  /** Absent, with target and up, for a camera in a group: its node holds them. */
  readonly position?: readonly number[];
  readonly target?: readonly number[];
  readonly up?: readonly number[];
  /** The target offset and the up vector of a camera in a group, in its node's space. */
  readonly aim?: readonly number[];
  readonly tags?: readonly string[];
}

/** One instance of a packed node of a placement. */
export interface SnapshotPart {
  readonly mesh: SnapshotRef;
  readonly visible: boolean;
  readonly tint: readonly number[];
  readonly materials: readonly SnapshotRef[];
  readonly variant?: string;
  readonly tags?: readonly string[];
  /** Absent, with rotation and scale, while a group moves the part's packed node. */
  readonly position?: readonly number[];
  readonly rotation?: readonly number[];
  readonly scale?: number | readonly number[];
  /** Morph target weights. */
  readonly morph?: readonly number[];
}

/** One placement of addAuthoredModel. */
export interface SnapshotPlacement {
  readonly id: string;
  /** The model's name in the pack. */
  readonly model: string;
  /** Every node of the placement. `parts` lists the instances still alive, `light` is absent without one. */
  readonly nodes: readonly {
    readonly source: number;
    /** The node's own flag (AuthoredModel.setVisible). */
    readonly visible: boolean;
    readonly parts: readonly SnapshotPart[];
    readonly light?: SnapshotLight;
    /**
     * Where groups moved what the file baked for this node (AuthoredModel.movement): translation, scale, rotation
     * quaternion. Absent while they have not.
     */
    readonly at?: readonly number[];
  }[];
}

/** An addMany block. */
export interface SnapshotBlock {
  readonly mesh: SnapshotRef;
  readonly capacity: number;
  readonly count: number;
  /** capacity × 8 numbers, as Many.transforms. */
  readonly transforms: readonly number[];
}

/** The live values of one material (Scene.materials). */
export interface SnapshotMaterial {
  readonly material: SnapshotRef;
  /** A material only a variant uses: a scene without it (a model without withVariants) skips these values. */
  readonly variantOnly?: boolean;
  readonly color: readonly number[];
  readonly alpha: number;
  readonly emissive?: readonly number[];
  readonly metallic?: number;
  readonly roughness?: number;
  readonly normalScale?: number;
  readonly occlusionStrength?: number;
  /** Hook parameters. */
  readonly params?: SnapshotParams;
}

/** The live values of the scene itself. */
export interface SnapshotSettings {
  readonly exposure: number;
  readonly envIntensity: number;
  readonly clearColor: readonly number[];
  /** Scene.setLayerIntensity, one number a layer. */
  readonly layers: readonly number[];
  readonly fog?: { readonly color: readonly number[]; readonly density: number };
  readonly lightCulling: 'auto' | 'flat' | 'clustered';
  readonly ambient: {
    readonly sky: readonly number[];
    readonly ground: readonly number[];
    readonly intensity: number;
    readonly direction: readonly number[];
  };
}

export interface SceneSnapshot {
  readonly format: typeof SNAPSHOT_FORMAT;
  readonly version: number;
  readonly assets: readonly SnapshotAsset[];
  readonly nodes: readonly SnapshotNode[];
  readonly lights: readonly SnapshotLight[];
  readonly cameras: readonly SnapshotCamera[];
  readonly placements: readonly SnapshotPlacement[];
  readonly blocks: readonly SnapshotBlock[];
  readonly materials: readonly SnapshotMaterial[];
  /** Parameters of screen passes, and which passes of a list rest (`enabled: false`). */
  readonly screen: readonly { readonly name: string; readonly params: SnapshotParams; readonly enabled?: false }[];
  /** The scene's own values; absent in a snapshot of a subtree. */
  readonly settings?: SnapshotSettings;
  /** The id of the node a subtree snapshot starts at (SaveOptions.root); absent in a snapshot of a whole scene. */
  readonly root?: string;
  /** Engine.post, when saveScene was given it. */
  readonly post?: Readonly<Record<string, number | boolean | string>>;
}
