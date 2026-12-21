// restoreScene: a new scene from the assets the game resolves, brought to what the snapshot says through the public
// scene methods. The snapshot is checked whole (check.ts) and the assets' hashes compared before anything is made; a
// failure after that destroys the new scene and puts the engine's post settings back.

import { addAuthoredModel, type AuthoredModel } from '../asset/authored-visibility.ts';
import type { PackContent } from '../asset/pack-reader.ts';
import { EngineError, fail } from '../core/assert.ts';
import type { Engine, Scene, SceneOptions } from '../engine.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../render/instance-layout.ts';
import type { PostSettings } from '../render/post-settings.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { SceneNode } from '../scene/groups.ts';
import type { AddOptions, Instance } from '../scene/instance.ts';
import type { Light } from '../scene/light-object.ts';
import { addMany, type Many } from '../scene/many.ts';
import { indexByName } from '../scene/object-names.ts';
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
  /** The addMany blocks, in the snapshot's order. */
  readonly blocks: readonly Many[];
  /** Variants that could not be chosen: those objects have their authored materials. */
  readonly missing: readonly { readonly id: string; readonly variant: string }[];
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
    || tagged.some(t => t.tags !== undefined);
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
    return apply(engine, scene, snapshot, resolved, options);
  } catch (error) {
    scene?.destroy();
    if (before !== undefined) Object.assign(engine.post, before);
    throw error;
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

/** The fields of a saved light for Light.set or addLight; a place its node holds is left out. */
function lightFields(saved: SnapshotLight): Record<string, unknown> {
  const { slot: _slot, name: _name, tags: _tags, ...fields } = saved;
  return fields;
}

function apply(engine: Engine, scene: Scene, s: SceneSnapshot, resolved: ResolvedAssets, options: RestoreOptions): RestoredScene {
  const state = () => inspect(scene, 'restoreScene');
  const { core } = state();
  const names = state().materialNames;
  const meshes = meshNames(state());
  const missing: { id: string; variant: string }[] = [];
  const materialIndex = (ref: SnapshotRef): number => {
    const index = typeof ref === 'number' ? ref : indexByName(names, ref, 'material');
    return index < names.length ? index : fail(`no material ${index}`);
  };

  // Scene values.
  const { settings } = s;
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

  s.materials.forEach((saved, i) => at(`snapshot.materials[${i}]`, () => {
    const live = scene.materials[materialIndex(saved.material)];
    const { material: _material, params, ...values } = saved;
    Object.assign(live, values);
    if (params) Object.assign(live.params, params);
  }));
  const passes = screenPasses(state());
  s.screen.forEach(({ name, params }, i) => at(`snapshot.screen[${i}]`, () => {
    if (!passes.some(p => p.name === name)) fail(`no screen pass '${name}' with parameters`);
    Object.assign(scene.screen!.pass(name).params, params);
  }));

  // Lights of the content that the snapshot keeps are set; the others go.
  const lights: (Light | undefined)[] = new Array(s.lights.length);
  const bySlot = state().lights.bySlot;
  const kept = new Set<Light>();
  s.lights.forEach((saved, i) => {
    const light = bySlot[saved.slot];
    if (light && (light.name ?? undefined) === saved.name) { lights[i] = light; kept.add(light); }
  });
  for (const light of [...bySlot]) if (light && !kept.has(light)) light.remove();
  s.lights.forEach((saved, i) => at(`snapshot.lights[${i}]`, () => { lights[i]?.set(lightFields(saved)); }));

  const placements: Record<string, AuthoredModel> = {};
  s.placements.forEach((saved, i) => at(`snapshot.placements[${i}]`, () => {
    const wanted = saved.nodes.flatMap(n => (n.light ? [n.light.slot] : []));
    placements[saved.id] = inSlots(scene, wanted, () => addAuthoredModel(scene, resolved.pack!, saved.model, { defaultRange: 1 }));
    applyPlacement(placements[saved.id], saved, `snapshot.placements[${i}]`);
  }));

  s.lights.map((saved, i) => ({ saved, i })).sort((a, b) => a.saved.slot - b.saved.slot).forEach(({ saved, i }) => {
    if (lights[i]) return;
    at(`snapshot.lights[${i}]`, () => {
      // A light in a group has no place of its own: its node gives it one.
      const desc = {
        ...(saved.kind === 'directional' ? {} : { position: [0, 0, 0] }),
        ...(saved.kind === 'point' ? {} : { direction: [0, -1, 0] }),
        ...lightFields(saved), ...(saved.name === undefined ? {} : { name: saved.name }),
      } as unknown as LightDesc;
      lights[i] = inSlots(scene, [saved.slot], () => scene.addLight(desc));
    });
  });
  s.lights.forEach((saved, i) => at(`snapshot.lights[${i}]`, () => { if (saved.tags) lights[i]!.tags.add(...saved.tags); }));

  const cameras: Record<string, Camera> = {};
  for (const saved of s.cameras) {
    const camera = options.cameras && Object.hasOwn(options.cameras, saved.name) ? options.cameras[saved.name] : engine.createCamera();
    camera.projection = saved.projection;
    camera.fovY = saved.fovY;
    camera.near = saved.near;
    camera.height = saved.height;
    camera.far = saved.far;
    camera.safeArea = saved.safeArea === undefined ? undefined : { ...saved.safeArea };
    if (saved.position) camera.position.set(saved.position);
    if (saved.target) camera.target.set(saved.target);
    if (saved.up) camera.up.set(saved.up);
    cameras[saved.name] = camera;
  }
  const cameraTags = (name: string): void => {
    const tags = s.cameras.find(c => c.name === name)!.tags;
    if (tags) scene.tags(cameras[name]).add(...tags);
  };
  for (const saved of s.cameras) if (saved.tags && !s.nodes.some(n => n.camera === saved.name)) cameraTags(saved.name);

  const instances = new Map<string, Instance>();
  const nodes = new Map<string, SceneNode>();
  let serial = 0;
  const choose = (o: Instance, variant: string | undefined, id: string): void => {
    if (variant !== undefined && !(options.variants?.select(o, variant) ?? false)) missing.push({ id, variant });
  };

  const addInstance = (n: SnapshotNode): Instance => {
    const parent = n.parent === undefined ? undefined : instances.get(n.parent);
    const o = scene.add((n.model ?? n.mesh) as string, {
      visible: n.visible, tint: n.tint as number[] | undefined,
      ...(n.materials ? { materials: n.materials.map(materialIndex) } : {}),
      user: n.user as number[] | undefined, params: n.params, castShadows: n.castShadows, visibility: n.visibility, lightMask: n.lightMask,
      ...(parent ? { parent, onParentRemoved: n.onParentRemoved } : {}),
    } as AddOptions);
    if (n.materials && n.materials.length !== core.arena.submeshCount[state().dyn.mesh[o.slot]]) fail('materials: not one for each submesh');
    if (n.uv) { o.uvScale.set(n.uv[0], n.uv[1]); o.uvOffset.set(n.uv[2], n.uv[3]); }
    choose(o, n.variant, n.id);
    instances.set(n.id, o);
    objectIds.set(o, n.id);
    const match = /^obj-(\d{1,15})$/.exec(n.id);
    if (match) serial = Math.max(serial, Number(match[1]));
    return o;
  };

  const place = (target: Instance | SceneNode, n: SnapshotNode): void => {
    const [x, y, z] = n.position, [qx, qy, qz, qw] = n.rotation;
    target.position.set(x, y, z);
    if (n.euler) target.rotation.set(n.euler[0], n.euler[1], n.euler[2], n.euler[3]);
    else target.quaternion.set(qx, qy, qz, qw);
    target.scale = n.scale;
  };

  s.nodes.forEach((n, i) => at(`snapshot.nodes[${i}]`, () => {
    // An instance in a group has a node too, but its children hang from the instance (instance.parent).
    const group = n.parent === undefined || instances.has(n.parent) ? undefined : nodes.get(n.parent);
    const link = { id: n.id, ...(n.name === undefined ? {} : { name: n.name }), ...(n.data === undefined ? {} : { data: n.data }) };
    if (n.mesh !== undefined || n.model !== undefined) {
      if (typeof n.mesh === 'string' && ![...meshes.values()].includes(n.mesh)) fail(`no mesh '${n.mesh}' in the content`);
      const o = addInstance(n);
      if (group) {
        const node = group.add(o, link);
        nodes.set(n.id, node);
        place(node, n);
      } else place(o, n);
      if (n.tags) o.tags.add(...n.tags);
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
    nodes.set(n.id, node);
    place(node, n);
    node.visible = n.visible;
    if (n.tags) node.tags.add(...n.tags);
  }));
  serials.set(scene, serial);

  const blocks = s.blocks.map((saved, i) => at(`snapshot.blocks[${i}]`, () => {
    const block = addMany(scene, saved.mesh, saved.capacity);
    block.transforms.set(saved.transforms);
    block.changed();
    block.count = saved.count;
    return block;
  }));

  return { scene, cameras, instances, nodes, placements, blocks, missing };

  function applyPlacement(placement: AuthoredModel, saved: SnapshotPlacement, path: string): void {
    const sources = placement.sources();
    if (sources.length !== saved.nodes.length) fail(`${path}.nodes: the model has ${sources.length} nodes`);
    for (const node of saved.nodes) placement.setVisible(node.source, node.visible);
    saved.nodes.forEach((node, k) => at(`${path}.nodes[${k}]`, () => {
      // Instances removed before the save are missing from `parts`: match the others by mesh, in order.
      let next = 0;
      for (const o of [...placement.instances(node.source)]) {
        const part = node.parts[next];
        const mesh = state().dyn.mesh[o.slot];
        if (part === undefined || (meshes.get(mesh) ?? mesh) !== part.mesh) { o.remove(); continue; }
        next++;
        applyPart(o, part, `${saved.id}/${node.source}`);
      }
      if (next !== node.parts.length) fail('parts: the model does not have these meshes');
      const light = placement.light(node.source);
      if (light && !node.light) light.remove();
      else if (node.light) {
        const target = light ?? fail('light: the node has none');
        target.set(lightFields(node.light));
        if (node.light.tags) target.tags.add(...node.light.tags);
      }
    }));
  }

  function applyPart(o: Instance, part: SnapshotPart, id: string): void {
    o.tint = part.tint as number[];
    if (part.variant === undefined) {
      const dyn = state().dyn, slot = o.slot;
      if (part.materials.length !== dyn.itemCount[slot]) fail('materials: not one for each submesh');
      part.materials.forEach((ref, k) => {
        const index = materialIndex(ref);
        if (dyn.recordsU32[itemOf(dyn, slot, k) * INSTANCE_FLOATS + I_MATERIAL] !== index) o.setMaterial(index, k);
      });
    } else choose(o, part.variant, id);
    o.visible = part.visible;
    if (part.position) o.position.set(part.position[0], part.position[1], part.position[2]);
    if (part.rotation) o.quaternion.set(part.rotation[0], part.rotation[1], part.rotation[2], part.rotation[3]);
    if (part.scale !== undefined) o.scale = part.scale;
    if (part.tags) o.tags.add(...part.tags);
  }
}
