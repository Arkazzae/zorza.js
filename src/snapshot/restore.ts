// restoreScene: a new scene from the assets the game resolves, brought to what the snapshot says through the public
// scene methods. The snapshot is checked whole (check.ts) and the assets' hashes compared before anything is made; a
// failure after that destroys the new scene and puts the engine's post settings back.

import { addAuthoredModel, type AuthoredModel } from '../asset/authored-visibility.ts';
import type { LoadedModel } from '../asset/loaded-model.ts';
import type { PackContent } from '../asset/pack-reader.ts';
import { EngineError, fail } from '../core/assert.ts';
import { create, transformQuat } from '../core/math/vec3.ts';
import type { Engine, Scene, SceneOptions } from '../engine.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../render/instance-layout.ts';
import type { PostSettings } from '../render/post-settings.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { SceneNode } from '../scene/groups.ts';
import type { AddOptions, Instance } from '../scene/instance.ts';
import type { Light } from '../scene/light-object.ts';
import { addMany, type Many } from '../scene/many.ts';
import { indexByName } from '../scene/instance-transform.ts';
import type { VariantContent, VariantPack } from '../scene/variants.ts';
import { parseSnapshot, type SnapshotMigrations } from './check.ts';
import { hashAsset, inspect, itemOf, meshNames, objectIds, screenPasses, serials, type SnapshotVariants } from './save.ts';
import type {
  SceneSnapshot, SnapshotAsset, SnapshotLight, SnapshotNode, SnapshotPart, SnapshotPlacement, SnapshotRef,
} from './types.ts';

/** What the game loads for a snapshot's assets. */
export interface ResolvedAssets {
  /** The content createScene takes: the meshes, materials, textures and statics the saved scene was made from. */
  readonly content: Parameters<Engine['createScene']>[0];
  /** The options of createScene the saved scene was made with (environment, fog, stretch, instanceFields, lines …). */
  readonly options?: SceneOptions;
  /** The pack content that placements are placed from (addAuthoredModel). */
  readonly pack?: PackContent;
  /** The bytes of each asset of the snapshot by name, or hashes of them from hashAsset. */
  readonly assets?: Readonly<Record<string, Uint8Array | ArrayBuffer | string>>;
}

export interface RestoreOptions {
  /** Loads the assets the snapshot names. */
  resolve(assets: readonly SnapshotAsset[]): ResolvedAssets | Promise<ResolvedAssets>;
  /** Cameras to write into, by name; one that is not here is made by engine.createCamera. */
  readonly cameras?: Readonly<Record<string, Camera>>;
  readonly variants?: SnapshotVariants;
  /** For snapshots of an older version. */
  readonly migrations?: SnapshotMigrations;
}

export interface RestoredScene {
  readonly scene: Scene;
  readonly cameras: Readonly<Record<string, Camera>>;
  /** Mesh and model instances by their id in the snapshot. */
  readonly instances: ReadonlyMap<string, Instance>;
  /** Groups and linked objects by id. */
  readonly nodes: ReadonlyMap<string, SceneNode>;
  readonly placements: Readonly<Record<string, AuthoredModel>>;
  /** The node or object a subtree snapshot starts at; undefined for a whole scene. */
  readonly root?: SceneNode | Instance;
  /** The addMany blocks, in the snapshot's order. */
  readonly blocks: readonly Many[];
  /** Variants that could not be chosen: those objects have their authored materials. */
  readonly missing: readonly { readonly id: string; readonly variant: string }[];
}

export interface AddSubtreeOptions {
  /** The node the subtree goes under; without one its root is a root of the scene. */
  readonly parent?: SceneNode;
  /** The pack content that placements are placed from: the content the scene was made from. */
  readonly pack?: PackContent;
  /** Cameras to write into, by name; one that is not here is made by engine.createCamera. */
  readonly cameras?: Readonly<Record<string, Camera>>;
  readonly variants?: SnapshotVariants;
  /** The bytes or hash of the snapshot's assets, to refuse a changed one. */
  readonly assets?: ResolvedAssets['assets'];
  /** Writes the saved material values into the scene's materials, which every object using them shares. @default false */
  readonly materialValues?: boolean;
  /** For snapshots of an older version. */
  readonly migrations?: SnapshotMigrations;
}

export interface AddedSubtree {
  /** The copy of the root. */
  readonly root: SceneNode | Instance;
  /** Objects, groups and placements of this copy, by the ids of the snapshot. */
  readonly instances: ReadonlyMap<string, Instance>;
  readonly nodes: ReadonlyMap<string, SceneNode>;
  readonly lights: readonly Light[];
  readonly cameras: Readonly<Record<string, Camera>>;
  readonly placements: Readonly<Record<string, AuthoredModel>>;
  readonly missing: RestoredScene['missing'];
  /** Removes everything this copy added, and the tags of its cameras. A second call does nothing. */
  remove(): void;
}

/** What apply() needs beside the snapshot: a new scene, or (`live`) one that runs. */
interface Target {
  readonly live: boolean;
  readonly parent?: SceneNode;
  readonly pack?: PackContent;
  readonly cameras?: Readonly<Record<string, Camera>>;
  readonly variants?: SnapshotVariants;
  readonly materialValues: boolean;
  /** Shared writes to undo on failure only. A successful copy can later be removed independently. */
  readonly rollback?: (() => void)[];
}

/** Runs `fn`, with `path` of the snapshot in front of what it refuses. */
function at<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof EngineError || error instanceof TypeError || (error as Error)?.name === 'PackError')) throw error;
    const message = (error as Error).message;
    return fail(message.startsWith('snapshot.') ? message : `${path}: ${message}`);
  }
}

function checkAssets(wanted: readonly SnapshotAsset[], resolved: ResolvedAssets['assets']): void {
  wanted.forEach(({ name, hash }, i) => {
    const given = resolved !== undefined && Object.hasOwn(resolved, name) ? resolved[name] : undefined;
    if (given === undefined) fail(`snapshot.assets[${i}]: the resolver gave no asset '${name}'`);
    const found = typeof given === 'string' ? given : hashAsset(given);
    if (found !== hash) fail(`snapshot.assets[${i}]: the asset '${name}' changed since the scene was saved (saved ${hash}, resolved ${found})`);
  });
}

/**
 * Makes the scene a snapshot describes: asks `resolve` for the assets, refuses one whose bytes changed, creates the
 * scene and restores groups, instances, placements, lights, cameras, live values and tags. Call it at load time.
 * @throws {EngineError} Naming the path in the snapshot: a malformed or newer snapshot, a missing or changed asset, a
 * mesh, material or model the content does not have. Nothing is left of the scene then.
 * @example
 * const { scene, cameras } = await restoreScene(engine, text, {
 *   resolve: () => ({ content: pack, pack, assets: { level: packBytes } }),
 * });
 */
export async function restoreScene(engine: Engine, input: SceneSnapshot | string, options: RestoreOptions): Promise<RestoredScene> {
  const snapshot = parseSnapshot(input, options.migrations);
  const resolved = await options.resolve(snapshot.assets);
  checkAssets(snapshot.assets, resolved?.assets);
  if (snapshot.placements.length > 0 && !resolved.pack) fail('snapshot.placements: the resolver gave no pack to place them from');
  const post = snapshot.post === undefined ? undefined : checkPost(engine.post, snapshot.post);

  const allLights = [...snapshot.lights, ...snapshot.placements.flatMap(p => p.nodes.flatMap(n => (n.light ? [n.light] : [])))];
  const slots = allLights.reduce((max, l) => Math.max(max, l.slot + 1), 0);
  const tagged = [...snapshot.nodes, ...snapshot.lights, ...snapshot.cameras, ...snapshot.placements.flatMap(p => p.nodes.flatMap(n => n.parts))];
  const grouped = snapshot.nodes.some(n => n.parent !== undefined || (n.mesh === undefined && n.model === undefined))
    || tagged.some(t => t.tags !== undefined) || snapshot.root !== undefined;
  const given = resolved.options ?? {};
  // Before createScene, which prepares the pipelines the settings ask for: a scene made first draws its first frames
  // without what a later setting turns on (bloom).
  const before = post === undefined ? undefined : { ...engine.post };
  if (post !== undefined) Object.assign(engine.post, post);
  let scene: Scene | undefined;
  try {
    scene = await engine.createScene(resolved.content, {
      ...given,
      ...(grouped ? { groups: true } : {}),
      ...(slots > (given.maxLights ?? 64) ? { maxLights: slots } : {}),
    }) as Scene;
    return apply(engine, scene, snapshot, { live: false, pack: resolved.pack, cameras: options.cameras, variants: options.variants, materialValues: true }, []);
  } catch (error) {
    scene?.destroy();
    if (before !== undefined) Object.assign(engine.post, before);
    throw error;
  }
}

/**
 * Adds the subtree of a snapshot (SaveOptions.root) to a scene that runs, any number of times: each copy has ids, tags,
 * lights and cameras of its own. The scene must hold the meshes, materials and models already. On a refusal nothing of
 * the copy stays. It allocates: call it outside the frame loop.
 * @throws {EngineError} Naming what the scene lacks, or the path in the snapshot of what is wrong.
 * @example
 * const room = saveScene(scene, { root: node });
 * const { root } = addSubtree(engine, scene, room, { parent: house });
 */
export function addSubtree(engine: Engine, scene: Scene, input: SceneSnapshot | string, options: AddSubtreeOptions = {}): AddedSubtree {
  const snapshot = parseSnapshot(input, options.migrations);
  if (snapshot.root === undefined) fail('addSubtree: this is a snapshot of a whole scene; restoreScene reads it');
  if (options.assets !== undefined) checkAssets(snapshot.assets, options.assets);
  if (snapshot.placements.length > 0 && !options.pack) fail('addSubtree: the snapshot has placements; give options.pack, the content to place them from');
  checkHeld(scene, snapshot);
  if (options.parent !== undefined && scene.findById(options.parent.id) !== options.parent) fail('addSubtree: options.parent is not a node of this scene');
  const made: (() => unknown)[] = [], rollback: (() => void)[] = [];
  const remove = (): void => { while (made.length > 0) made.pop()!(); };
  try {
    const out = apply(engine, scene, snapshot, {
      live: true, parent: options.parent, pack: options.pack, cameras: options.cameras, variants: options.variants,
      materialValues: options.materialValues === true, rollback,
    }, made);
    rollback.length = 0;
    return {
      root: out.root!, instances: out.instances, nodes: out.nodes, lights: out.lights, cameras: out.cameras,
      placements: out.placements, missing: out.missing, remove,
    };
  } catch (error) {
    while (rollback.length) rollback.pop()!();
    remove();
    throw error;
  }
}

/** Refuses, before anything is added, a mesh, a material or a shadow that the live scene cannot give. */
function checkHeld(scene: Scene, s: SceneSnapshot): void {
  const state = inspect(scene, 'addSubtree');
  const meshes = new Set(meshNames(state).values()), names = new Set(state.materialNames), lacking = new Set<string>();
  const mesh = (ref: SnapshotRef): void => {
    if (typeof ref === 'string' ? !meshes.has(ref) : ref >= state.core.arena.submeshCount.length) lacking.add(`mesh ${typeof ref === 'string' ? `'${ref}'` : ref}`);
  };
  const material = (ref: SnapshotRef): void => {
    if (typeof ref === 'string' ? !names.has(ref) : ref >= state.materialNames.length) lacking.add(`material ${typeof ref === 'string' ? `'${ref}'` : ref}`);
  };
  for (const n of s.nodes) {
    if (n.mesh !== undefined) mesh(n.mesh);
    n.materials?.forEach(material);
  }
  for (const p of s.placements) for (const n of p.nodes) for (const part of n.parts) {
    mesh(part.mesh);
    // A chosen variant is applied by name; its materials are not asked for.
    if (part.variant === undefined) part.materials.forEach(material);
  }
  if (lacking.size > 0) {
    fail(`addSubtree: the scene has no ${[...lacking].join(', ')}; a scene takes no new meshes or materials while it runs, so add them to its content`);
  }
  const shadowed = [...s.lights, ...s.placements.flatMap(p => p.nodes.flatMap(n => (n.light ? [n.light] : [])))].filter(l => l.castShadows);
  if (shadowed.length > 0) {
    fail(`addSubtree: ${shadowed.map(l => (l.name === undefined ? `light ${l.slot}` : `light '${l.name}'`)).join(', ')} casts shadows, and shadow views are made with the scene`);
  }
}

/** The saved post settings, refused unless each is a setting of `live` of the same type. */
function checkPost(live: PostSettings, saved: Readonly<Record<string, number | boolean | string>>): Partial<PostSettings> {
  for (const [key, value] of Object.entries(saved)) {
    if (!Object.hasOwn(live, key)) fail(`snapshot.post.${key}: no such post setting`);
    const current = (live as unknown as Record<string, unknown>)[key];
    if (typeof current !== typeof value) fail(`snapshot.post.${key}: expected a ${typeof current}`);
    if (key === 'toneMapper' && !['neutral', 'aces', 'agx', 'none'].includes(value as string)) fail('snapshot.post.toneMapper: unknown tone mapper');
  }
  return saved as Partial<PostSettings>;
}

const PLACEHOLDER: LightDesc = { kind: 'point', position: [0, 0, 0], range: 1, intensity: 0 };

/**
 * Runs `fn` with `wanted` as the first free light slots, so what it adds lands where the saved lights were: addLight
 * takes the lowest free slot, so the slots below are held by lights of intensity 0 meanwhile.
 */
function inSlots<T>(scene: Scene, wanted: readonly number[], fn: () => T): T {
  if (wanted.length === 0) return fn();
  const top = Math.max(...wanted), bySlot = inspect(scene, 'restoreScene').lights.bySlot, held: Light[] = [];
  // A slot with shadow views is never handed out again, so the loop also ends when the slot passes `top`.
  while (bySlot.some((l, i) => l === null && i <= top)) {
    let light: Light;
    try { light = scene.addLight(PLACEHOLDER); } catch { break; }
    held.push(light);
    if (light.index >= top) break;
  }
  for (const light of held) if (wanted.includes(light.index)) light.remove();
  try {
    return fn();
  } finally {
    for (const light of held) light.remove();
  }
}

/**
 * A light linked by a packed node is saved without its place: it is the file's, moved as the node's movement says.
 */
function carried(light: Light, saved: SnapshotLight, at: readonly number[]): { position?: number[]; direction?: number[] } {
  const turn = at.slice(4), out = create(), fields: { position?: number[]; direction?: number[] } = {};
  if (saved.position === undefined && saved.kind !== 'directional') {
    transformQuat(out, light.position, turn);
    fields.position = [at[3] * out[0] + at[0], at[3] * out[1] + at[1], at[3] * out[2] + at[2]];
  }
  if (saved.direction === undefined && saved.kind !== 'point') fields.direction = Array.from(transformQuat(out, light.direction, turn));
  return fields;
}

/** The fields of a saved light for Light.set or addLight; a place its node holds is left out. */
function lightFields(saved: SnapshotLight): Record<string, unknown> {
  const { slot: _slot, name: _name, tags: _tags, ...fields } = saved;
  return fields;
}

/** Material and parameter accessors copy vector values on read. A setter can reject partway through a patch. */
function patch<T extends object>(live: T, values: Partial<T>, rollback?: (() => void)[]): void {
  if (!rollback) { Object.assign(live, values); return; }
  for (const key of Object.keys(values) as (keyof T)[]) {
    const before = live[key];
    live[key] = values[key]!;
    rollback.push(() => { live[key] = before; });
  }
}

type Applied = RestoredScene & { readonly lights: readonly Light[] };

/** Writes `s` into `scene`; every object it makes pushes its removal to `made`. */
function apply(engine: Engine, scene: Scene, s: SceneSnapshot, target: Target, made: (() => unknown)[]): Applied {
  const state = () => inspect(scene, 'restoreScene');
  const { core } = state();
  const names = state().materialNames;
  const meshes = meshNames(state());
  const missing: { id: string; variant: string }[] = [];
  const materialIndex = (ref: SnapshotRef): number => {
    const index = typeof ref === 'number' ? ref : indexByName(names, ref, 'material');
    return index < names.length ? index : fail(`no material ${index}`);
  };

  // The game's own `variants` when given; else what zorzajs/variants keeps on a model object or on the pack content.
  const select = (o: Instance, variant: string, model: string | undefined): boolean => {
    if (target.variants) return target.variants.select(o, variant);
    if (model !== undefined) return (target.pack as VariantContent)._variants?.select(o, model, variant) ?? false;
    return ((o as { readonly _packed?: readonly [LoadedModel] })._packed?.[0].pack as VariantPack | undefined)?._variants?.select(o, variant) ?? false;
  };
  const choose = (o: Instance, variant: string | undefined, id: string, model?: string): void => {
    if (variant !== undefined && !select(o, variant, model)) missing.push({ id, variant });
  };

  // Scene values; a subtree has none.
  const { settings } = s;
  if (settings !== undefined && !target.live) {
    scene.exposure = settings.exposure;
    scene.envIntensity = settings.envIntensity;
    if (settings.clearColor.length !== scene.clearColor.length) fail(`snapshot.settings.clearColor: expected ${scene.clearColor.length} numbers`);
    scene.clearColor.set(settings.clearColor);
    if (settings.layers.length !== core.layers.length) fail(`snapshot.settings.layers: expected ${core.layers.length} numbers`);
    settings.layers.forEach((v, i) => scene.setLayerIntensity(i, v));
    if (settings.fog) {
      const fog = scene.fog ?? fail('snapshot.settings.fog: the scene was created without SceneOptions.fog');
      fog.color.set(settings.fog.color);
      fog.density = settings.fog.density;
    }
    scene.ambient.sky.set(settings.ambient.sky);
    scene.ambient.ground.set(settings.ambient.ground);
    scene.ambient.direction.set(settings.ambient.direction);
    scene.ambient.intensity = settings.ambient.intensity;
    scene.lightCulling = settings.lightCulling;
  }

  if (target.materialValues) s.materials.forEach((saved, i) => at(`snapshot.materials[${i}]`, () => {
    if (saved.variantOnly && !names.includes(saved.material as string)) return;
    const live = scene.materials[materialIndex(saved.material)];
    const { material: _material, variantOnly: _only, params, ...values } = saved;
    patch(live, values, target.rollback);
    if (params) patch(live.params, params, target.rollback);
  }));
  const passes = screenPasses(state());
  s.screen.forEach(({ name, params, enabled }, i) => at(`snapshot.screen[${i}]`, () => {
    if (!passes.some(p => p.name === name && (enabled === false || p.params.length > 0))) fail(`no screen pass '${name}' with parameters`);
    const pass = scene.screen!.pass(name);
    Object.assign(pass.params, params);
    if (enabled === false) pass.enabled = false;
  }));

  // Lights of the content that the snapshot keeps are set; of a whole scene the others go. A live scene's stay as they are.
  const lights: (Light | undefined)[] = new Array(s.lights.length);
  if (!target.live) {
    const bySlot = state().lights.bySlot;
    const kept = new Set<Light>();
    s.lights.forEach((saved, i) => {
      const light = bySlot[saved.slot];
      if (light && (light.name ?? undefined) === saved.name) { lights[i] = light; kept.add(light); }
    });
    if (s.root === undefined) for (const light of [...bySlot]) if (light && !kept.has(light)) light.remove();
    s.lights.forEach((saved, i) => at(`snapshot.lights[${i}]`, () => { lights[i]?.set(lightFields(saved)); }));
  }

  const placements: Record<string, AuthoredModel> = {};
  s.placements.forEach((saved, i) => at(`snapshot.placements[${i}]`, () => {
    const wanted = target.live ? [] : saved.nodes.flatMap(n => (n.light ? [n.light.slot] : []));
    const placement = inSlots(scene, wanted, () => addAuthoredModel(scene, target.pack!, saved.model, { defaultRange: 1 }));
    made.push(() => placement.remove());
    placements[saved.id] = placement;
    (target.pack as VariantContent)._variants?.link(placement, saved.model);
    applyPlacement(placements[saved.id], saved, `snapshot.placements[${i}]`);
  }));

  s.lights.map((saved, i) => ({ saved, i })).sort((a, b) => a.saved.slot - b.saved.slot).forEach(({ saved, i }) => {
    if (lights[i]) return;
    at(`snapshot.lights[${i}]`, () => {
      // A scene's light names are its own: a copy of a named light takes the name with a number behind it.
      let name = saved.name;
      if (target.live && name !== undefined) {
        const taken = (candidate: string): boolean => state().lights.bySlot.some(l => l?.name === candidate);
        for (let k = 2; taken(name); k++) name = `${saved.name}#${k}`;
      }
      // A light in a group has no place of its own: its node gives it one.
      const desc = {
        ...(saved.kind === 'directional' ? {} : { position: [0, 0, 0] }),
        ...(saved.kind === 'point' ? {} : { direction: [0, -1, 0] }),
        ...lightFields(saved), ...(name === undefined ? {} : { name }),
      } as unknown as LightDesc;
      const light = inSlots(scene, target.live ? [] : [saved.slot], () => scene.addLight(desc));
      made.push(() => light.remove());
      lights[i] = light;
    });
  });
  s.lights.forEach((saved, i) => at(`snapshot.lights[${i}]`, () => { if (saved.tags) lights[i]!.tags.add(...saved.tags); }));

  const cameras: Record<string, Camera> = {};
  for (const saved of s.cameras) {
    const camera = target.cameras && Object.hasOwn(target.cameras, saved.name) ? target.cameras[saved.name] : engine.createCamera();
    camera.projection = saved.projection;
    camera.fovY = saved.fovY;
    camera.near = saved.near;
    camera.height = saved.height;
    camera.far = saved.far;
    camera.safeArea = saved.safeArea === undefined ? undefined : { ...saved.safeArea };
    camera.mask = saved.mask ?? -1;
    if (saved.position) camera.position.set(saved.position);
    if (saved.target) camera.target.set(saved.target);
    if (saved.up) camera.up.set(saved.up);
    cameras[saved.name] = camera;
  }
  const cameraTags = (name: string): void => {
    const tags = s.cameras.find(c => c.name === name)!.tags;
    if (!tags) return;
    scene.tags(cameras[name]).add(...tags);
    made.push(() => scene.destroyed || scene.tags(cameras[name]).remove(...tags));
  };
  for (const saved of s.cameras) if (saved.tags && !s.nodes.some(n => n.camera === saved.name)) cameraTags(saved.name);

  const instances = new Map<string, Instance>();
  const nodes = new Map<string, SceneNode>();
  let serial = 0;
  const addInstance = (n: SnapshotNode): Instance => {
    const parent = n.parent === undefined ? undefined : instances.get(n.parent);
    const o = scene.add((n.model ?? n.mesh) as string, {
      visible: n.visible, tint: n.tint as number[] | undefined,
      ...(n.materials ? { materials: n.materials.map(materialIndex) } : {}),
      user: n.user as number[] | undefined, params: n.params, castShadows: n.castShadows, visibility: n.visibility, lightMask: n.lightMask,
      ...(parent ? { parent, onParentRemoved: n.onParentRemoved } : {}),
    } as AddOptions);
    made.push(() => o.remove());
    if (n.materials && n.materials.length !== core.arena.submeshCount[state().dyn.mesh[o.slot]]) fail('materials: not one for each submesh');
    if (n.uv) { o.uvScale.set(n.uv[0], n.uv[1]); o.uvOffset.set(n.uv[2], n.uv[3]); }
    if (n.morph) setMorph(o, n.morph);
    if (n.parts) setFlags(o, n.parts);
    choose(o, n.variant, n.id);
    instances.set(n.id, o);
    // A copy in a live scene gets an id at its next save: the saved one may be taken.
    if (!target.live) {
      objectIds.set(o, n.id);
      const match = /^obj-(\d{1,15})$/.exec(n.id);
      if (match) serial = Math.max(serial, Number(match[1]));
    }
    return o;
  };

  const place = (target: Instance | SceneNode, n: SnapshotNode): void => {
    const [x, y, z] = n.position, [qx, qy, qz, qw] = n.rotation;
    target.position.set(x, y, z);
    if (n.euler) target.rotation.set(n.euler[0], n.euler[1], n.euler[2], n.euler[3]);
    else target.quaternion.set(qx, qy, qz, qw);
    target.scale = n.scale;
  };

  // The saved id, or with a number behind it where the scene has that one.
  const free = (id: string): string => {
    if (!target.live) return id;
    let out = id;
    for (let k = 2; scene.findById(out) !== null; k++) out = `${id}#${k}`;
    return out;
  };
  let root: SceneNode | Instance | undefined;

  s.nodes.forEach((n, i) => at(`snapshot.nodes[${i}]`, () => {
    // An instance in a group has a node too, but its children hang from the instance (instance.parent).
    const group = n.parent === undefined ? (n.id === s.root ? target.parent : undefined) : instances.has(n.parent) ? undefined : nodes.get(n.parent);
    const link = { id: n.mesh !== undefined || n.model !== undefined ? (group ? free(n.id) : n.id) : free(n.id), ...(n.name === undefined ? {} : { name: n.name }), ...(n.data === undefined ? {} : { data: n.data }) };
    if (n.mesh !== undefined || n.model !== undefined) {
      if (typeof n.mesh === 'string' && ![...meshes.values()].includes(n.mesh)) fail(`no mesh '${n.mesh}' in the content`);
      const o = addInstance(n);
      if (group) {
        const node = group.add(o, link);
        made.push(() => node.remove());
        nodes.set(n.id, node);
        place(node, n);
      } else place(o, n);
      if (n.tags) o.tags.add(...n.tags);
      if (n.id === s.root) root = o;
      return;
    }
    let node: SceneNode;
    if (n.camera !== undefined) {
      const saved = s.cameras.find(c => c.name === n.camera)!;
      node = group!.add(cameras[n.camera], link);
      node._aim!.set(saved.aim ?? fail(`camera '${n.camera}' is in a group and has no aim`));
      cameraTags(n.camera);
    } else if (n.light !== undefined) {
      node = group!.add(lights[n.light]!, link);
    } else if (n.placement !== undefined) {
      node = group!.add(placements[n.placement].node(n.source!), link);
    } else {
      node = scene.createGroup({ ...link, ...(group ? { parent: group } : {}) });
    }
    made.push(() => node.remove());
    nodes.set(n.id, node);
    place(node, n);
    node.visible = n.visible;
    if (n.tags) node.tags.add(...n.tags);
    if (n.id === s.root) root = node;
  }));
  if (!target.live) serials.set(scene, serial);

  const blocks = s.blocks.map((saved, i) => at(`snapshot.blocks[${i}]`, () => {
    const block = addMany(scene, saved.mesh, saved.capacity);
    block.transforms.set(saved.transforms);
    block.changed();
    block.count = saved.count;
    return block;
  }));

  return { scene, cameras, instances, nodes, placements, blocks, missing, root, lights: lights as Light[] };

  function applyPlacement(placement: AuthoredModel, saved: SnapshotPlacement, path: string): void {
    const sources = placement.sources();
    if (sources.length !== saved.nodes.length) fail(`${path}.nodes: the model has ${sources.length} nodes`);
    for (const node of saved.nodes) {
      placement.setVisible(node.source, node.visible);
      // Before anything is linked: linking takes the node's pose and its light's place from here.
      if (node.at) placement.movement(node.source).set(node.at);
    }
    saved.nodes.forEach((node, k) => at(`${path}.nodes[${k}]`, () => {
      // Instances removed before the save are missing from `parts`: match the others by mesh, in order.
      let next = 0;
      for (const o of [...placement.instances(node.source)]) {
        const part = node.parts[next];
        const mesh = state().dyn.mesh[o.slot];
        if (part === undefined || (meshes.get(mesh) ?? mesh) !== part.mesh) { o.remove(); continue; }
        next++;
        applyPart(o, part, `${saved.id}/${node.source}`, saved.model);
      }
      if (next !== node.parts.length) fail('parts: the model does not have these meshes');
      const light = placement.light(node.source);
      if (light && !node.light) light.remove();
      else if (node.light) {
        const target = light ?? fail('light: the node has none');
        target.set({ ...lightFields(node.light), ...(node.at ? carried(target, node.light, node.at) : {}) });
        if (node.light.tags) target.tags.add(...node.light.tags);
      }
    }));
  }

  /** The weights of each part of an instance; its prototype's setter, as a model instance's own takes the whole model. */
  function setMorph(o: Instance, morph: readonly (readonly number[])[]): void {
    const parts = (o as { readonly _modelParts?: readonly Instance[] })._modelParts ?? [o];
    if (morph.length !== parts.length) fail(`morph: the object has ${parts.length} parts`);
    const set = (Object.getPrototypeOf(o) as Instance).setMorphWeights;
    parts.forEach((part, k) => { if (morph[k].length > 0) set.call(part, morph[k]); });
  }

  /** The flags of each part of a model, over those its pack gives. */
  function setFlags(o: Instance, flags: NonNullable<SnapshotNode['parts']>): void {
    const parts = (o as { readonly _modelParts?: readonly Instance[] })._modelParts ?? [o];
    if (flags.length !== parts.length) fail(`parts: the object has ${parts.length} parts`);
    for (const name of ['castShadows', 'visibility', 'lightMask'] as const) {
      const { get, set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(o), name)!;
      parts.forEach((part, k) => { if (get!.call(part) !== flags[k][name]) set!.call(part, flags[k][name]); });
    }
  }

  function applyPart(o: Instance, part: SnapshotPart, id: string, model: string): void {
    o.tint = part.tint as number[];
    if (part.variant === undefined) {
      const dyn = state().dyn, slot = o.slot;
      if (part.materials.length !== dyn.itemCount[slot]) fail('materials: not one for each submesh');
      part.materials.forEach((ref, k) => {
        const index = materialIndex(ref);
        if (dyn.recordsU32[itemOf(dyn, slot, k) * INSTANCE_FLOATS + I_MATERIAL] !== index) o.setMaterial(index, k);
      });
    } else choose(o, part.variant, id, model);
    o.visible = part.visible;
    if (part.morph && part.morph.length > 0) o.setMorphWeights(part.morph);
    if (part.position) o.position.set(part.position[0], part.position[1], part.position[2]);
    if (part.rotation) o.quaternion.set(part.rotation[0], part.rotation[1], part.rotation[2], part.rotation[3]);
    if (part.scale !== undefined) o.scale = part.scale;
    if (part.tags) o.tags.add(...part.tags);
  }
}
