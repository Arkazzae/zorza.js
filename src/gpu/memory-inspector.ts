// The opt-in memory inspector over the resource ledger (resources.ts): who holds which tracked GPU object, how many
// bytes, and how that changed between two moments. Nothing in a start imports it, and the ledger has no hook for it:
// while it is on, it replaces the ledger's scope factory so that each new scope records into a Map it can see, and the
// WebGL 2 creation functions so that it learns their formats. Off, the engine runs its own code and keeps only the
// ledger's byte counters.
//
// "Tracked" means what the ledger records: the buffers, textures and renderbuffers the engine creates, at the size
// computed from their descriptions. It is not device-wide video memory: driver padding, the canvas's own buffers,
// pipelines, programs, framebuffers and other applications are not in it.
//
// Turn it on before createEngine: a scope that exists already is not observed, so what it holds is missing, and so is
// what its scenes and views allocate later. Draws are not observed by it: a resource's own last use (`lastUsedFrame`)
// comes from the frames the devtools frame debugger records, and `ownerFrame` is the last frame a view drew.

import { watchGlCompressedShapes } from './block-textures-gl.ts';
import { watchGlShapes, type GlShape } from './resources-gl.ts';
import {
  COUNT_BUFFER, COUNT_NONE, COUNT_TARGET, COUNT_TEXTURE, watchMemory, type GpuMemory, type OwnedGpuObject,
} from './resources.ts';
import { setViewWatch } from './view-watch.ts';

/** What a tracked resource is for. */
export type MemoryGroup = 'textures' | 'buffers' | 'shadow atlases' | 'histories' | 'render targets';

/** The stats counter a resource's bytes are in (RenderStats bufferBytes, textureBytes, targetBytes). */
export type MemoryCounter = 'buffer' | 'texture' | 'target';

export interface MemoryResource {
  /** Creation order, unique for as long as the page lives. */
  readonly id: number;
  /**
   * 'engine', 'scene 2', 'views 1' (what a view list shares) or 'views 1, view 0'. Another temporary scope of the engine
   * (an environment bake, a 2D bloom chain) is 'engine, scope 3'. A ray query host (`zorzajs/gi/rays`) has a scope of
   * its own, 'rays'.
   */
  readonly owner: string;
  readonly group: MemoryGroup;
  readonly counter: MemoryCounter;
  readonly kind: 'buffer' | 'texture' | 'renderbuffer';
  readonly label: string;
  /** A WebGPU format, or the name of a WebGL internal format; null for a buffer. */
  readonly format: string | null;
  /** Texels; 0 for a buffer. */
  readonly width: number;
  readonly height: number;
  /** Array layers, cube faces or depth; 0 for a buffer. */
  readonly depthOrLayers: number;
  readonly mips: number;
  readonly samples: number;
  readonly bytes: number;
  /** For a view's own resources, the last frame that view drew; null for every other owner. */
  readonly ownerFrame: number | null;
  /**
   * The last frame the frame debugger recorded in which a pass or draw used the resource; null when no recorded frame
   * did. Draws are observed only while a frame is recorded.
   */
  readonly lastUsedFrame: number | null;
}

/** What one owner holds of one group. */
export interface MemoryOwnerGroup {
  readonly group: MemoryGroup;
  readonly bytes: number;
  readonly peakBytes: number;
}

/** One holder of tracked resources: the engine, a scene, a view list or one of its views. */
export interface MemoryOwner {
  readonly name: string;
  readonly bytes: number;
  /** The most this owner has held since the inspector was turned on. */
  readonly peakBytes: number;
  readonly groups: readonly MemoryOwnerGroup[];
}

/** Plain data (it survives JSON): every tracked resource, once, and the totals by owner. */
export interface MemorySnapshot {
  /** Bytes of everything tracked. Each resource is recorded by one owner, so shared resources count once. */
  readonly trackedBytes: number;
  /** The most that has been tracked at once since the inspector was turned on. */
  readonly peakBytes: number;
  readonly counters: { readonly bufferBytes: number; readonly textureBytes: number; readonly targetBytes: number };
  /**
   * Video memory the whole device uses, which is not what is tracked: null, as neither WebGPU nor WebGL 2 reports it.
   */
  readonly deviceBytes: null;
  /** An owner stays, at 0 bytes, until its scene, view list or engine is released. */
  readonly owners: readonly MemoryOwner[];
  /** In creation order. */
  readonly resources: readonly MemoryResource[];
}

/** How one owner's bytes differ between two snapshots. */
export interface MemoryOwnerChange {
  readonly name: string;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  /** Bytes of this owner's resources in `after` that `before` did not have. */
  readonly retainedBytes: number;
}

/** What {@link diffMemory} returns. */
export interface MemoryDiff {
  /** after.trackedBytes - before.trackedBytes. */
  readonly bytes: number;
  /** Resources in `after` only: with `before` taken before a load and `after` after its release, what was retained. */
  readonly added: readonly MemoryResource[];
  /** Resources in `before` only. */
  readonly removed: readonly MemoryResource[];
  readonly retainedBytes: number;
  readonly releasedBytes: number;
  /** Owners of either snapshot. */
  readonly owners: readonly MemoryOwnerChange[];
}

/** The inspector {@link inspectMemory} turns on. */
export interface MemoryInspector {
  snapshot(): MemorySnapshot;
  /** Notes that frame `frame` used these tracked objects (the frame debugger's report); others are ignored. */
  used(objects: Iterable<object>, frame: number): void;
  /** Stops observing and forgets everything. A later inspectMemory() starts empty. */
  stop(): void;
}

interface Tally {
  bytes: number;
  peakBytes: number;
}

interface Owner extends Tally {
  readonly view: number;
  readonly groups: Map<MemoryGroup, Tally>;
  frame: number | null;
}

/** The engine's root scope, or a direct child of it: deeper scopes (edits, uploads) belong to the child above them. */
interface Node {
  readonly mem: GpuMemory;
  /** Null for a root. */
  readonly root: Node | null;
  /** 'engine 2', 'scene 1', 'views 1'; empty until the scope is known to be one of them. */
  name: string;
  /** The view that is allocating (view-watch.ts), or -1. */
  view: number;
  /** By view index; -1 is the scope itself. */
  readonly owners: Map<number, Owner>;
}

interface Shape {
  format: string;
  mips: number;
  layers: number;
}

interface Entry {
  readonly id: number;
  readonly node: Node;
  readonly owner: Owner;
  readonly counter: number;
  readonly bytes: number;
  readonly group: MemoryGroup;
  /** The Map that holds the object now: an adopted edit scope hands its objects to its scene's (adoptScope). */
  holder: object;
  shape: Shape | null;
  lastUsed: number | null;
}

/** The fields read off the recorded objects: WebGPU's own, and the WebGL records of resources.ts. */
interface Described {
  readonly label?: string;
  readonly gl?: WebGL2RenderingContext;
  readonly format?: string;
  readonly width?: number;
  readonly height?: number;
  readonly depthOrArrayLayers?: number;
  readonly layers?: number;
  readonly mipLevelCount?: number;
  readonly sampleCount?: number;
  readonly samples?: number;
}

const COUNTER_NAMES: Readonly<Record<number, MemoryCounter>> = {
  [COUNT_BUFFER]: 'buffer', [COUNT_TEXTURE]: 'texture', [COUNT_TARGET]: 'target',
};

/** By label where the label says what it is, else by the counter the bytes are in. */
function groupOf(label: string, counter: number): MemoryGroup {
  if (label.startsWith('shadow atlas')) return 'shadow atlases';
  if (/history|^taa previous/.test(label)) return 'histories';
  return counter === COUNT_TARGET ? 'render targets' : counter === COUNT_TEXTURE ? 'textures' : 'buffers';
}

/** Labels only a scene's scope records: the 3D renderers' material table and the 2D renderers' instances. */
const SCENE_MARKS: readonly string[] = ['material params', '2d instances'];

let ids = 0;
let current: MemoryInspector | null = null;

function start(): MemoryInspector {
  const entries = new Map<OwnedGpuObject, Entry>();
  const nodes = new Set<Node>();
  const nodeOfMem = new WeakMap<GpuMemory, Node>();
  const made = { scene: 0, views: 0, scope: 0 };
  const total: Tally = { bytes: 0, peakBytes: 0 };
  const glNames = new Map<number, string>();
  let on = true;

  const add = (tally: Tally, bytes: number): void => {
    tally.bytes += bytes;
    if (tally.bytes > tally.peakBytes) tally.peakBytes = tally.bytes;
  };

  /** The lowest free 'engine', 'engine 2', … (or 'rays', …): a released root's name is given again. */
  const rootName = (base = 'engine'): string => {
    const taken = new Set([...nodes].map(n => n.name));
    let n = 1, name = base;
    while (taken.has(name)) name = `${base} ${++n}`;
    return name;
  };

  const nodeOf = (mem: GpuMemory): Node => {
    let top = mem;
    while (top.parent !== null && top.parent.parent !== null) top = top.parent;
    let node = nodeOfMem.get(top);
    if (node === undefined) {
      const root = top.parent === null ? null : nodeOf(top.parent);
      node = { mem: top, root, name: root === null ? rootName() : '', view: -1, owners: new Map() };
      nodeOfMem.set(top, node);
      nodes.add(node);
    }
    return node;
  };

  const ownerOf = (node: Node): Owner => {
    let owner = node.owners.get(node.view);
    if (owner === undefined) node.owners.set(node.view, owner = { view: node.view, bytes: 0, peakBytes: 0, groups: new Map(), frame: null });
    return owner;
  };

  /** A child scope of the engine that nothing marked is numbered when it is first reported. */
  const nameOf = (node: Node, view: number): string => {
    if (node.name === '') node.name = `${node.root!.name}, scope ${++made.scope}`;
    return view < 0 ? node.name : `${node.name}, view ${view}`;
  };

  const account = (entry: Entry, bytes: number): void => {
    let group = entry.owner.groups.get(entry.group);
    if (group === undefined) entry.owner.groups.set(entry.group, group = { bytes: 0, peakBytes: 0 });
    add(group, bytes);
    add(entry.owner, bytes);
    add(total, bytes);
  };

  const forget = (object: OwnedGpuObject, holder: object): void => {
    const entry = entries.get(object);
    if (entry === undefined || entry.holder !== holder) return;
    entries.delete(object);
    account(entry, -entry.bytes);
  };

  /** A scope's record of what it holds, watched: every change the ledger makes to a scope goes through these three. */
  class Watched extends Map<OwnedGpuObject, { readonly bytes: number; readonly counter: number }> {
    readonly mem: GpuMemory;

    constructor(mem: GpuMemory) {
      super();
      this.mem = mem;
    }

    override set(object: OwnedGpuObject, value: { readonly bytes: number; readonly counter: number }): this {
      super.set(object, value);
      // Framebuffers and query sets hold no counted memory.
      if (!on || value.counter === COUNT_NONE) return this;
      const known = entries.get(object);
      if (known !== undefined) {
        known.holder = this;
        return this;
      }
      const node = nodeOf(this.mem), label = (object as Described).label ?? '';
      if (node.root !== null && node.name === '' && SCENE_MARKS.includes(label)) node.name = `scene ${++made.scene}`;
      // A root that is no engine's: a ray query host's, known by its first resource.
      if (node.root === null && node.owners.size === 0 && label.startsWith('rays.')) { node.name = ''; node.name = rootName('rays'); }
      const entry: Entry = {
        id: ++ids, node, owner: ownerOf(node), counter: value.counter, bytes: value.bytes, group: groupOf(label, value.counter), holder: this, shape: null, lastUsed: null,
      };
      entries.set(object, entry);
      account(entry, value.bytes);
      return this;
    }

    override delete(object: OwnedGpuObject): boolean {
      if (on) forget(object, this);
      return super.delete(object);
    }

    override clear(): void {
      if (on) {
        for (const object of this.keys()) forget(object, this);
        // releaseScope, not adoptScope, has marked the scope released by now.
        const node = nodeOfMem.get(this.mem);
        if (node !== undefined && this.mem.released) nodes.delete(node);
      }
      super.clear();
    }
  }

  const shape: GlShape = (object, format, levels, layers) => {
    const entry = entries.get(object);
    if (entry !== undefined) entry.shape = { format: typeof format === 'string' ? format : glName(object.gl, format), mips: levels, layers };
  };

  /** A WebGL enum's name on its context, or its hexadecimal value. */
  function glName(gl: WebGL2RenderingContext, value: number): string {
    let name = glNames.get(value);
    if (name === undefined) {
      const constants = gl as unknown as Record<string, unknown>;
      for (const key in constants) {
        if (constants[key] === value && /^[A-Z0-9_]+$/.test(key)) { name = key; break; }
      }
      glNames.set(value, name ??= `0x${value.toString(16)}`);
    }
    return name;
  }

  const undo = [
    watchMemory(mem => { (mem as { owned: GpuMemory['owned'] }).owned = new Watched(mem); }),
    watchGlShapes(shape),
    watchGlCompressedShapes(shape),
  ];
  setViewWatch((mem, index, frame) => {
    const node = nodeOf(mem);
    if (node.name === '') node.name = `views ${++made.views}`;
    node.view = index;
    const own = node.owners.get(index);
    if (frame !== undefined && index >= 0 && own !== undefined) own.frame = frame;
  });

  const describe = ([object, e]: [OwnedGpuObject, Entry]): MemoryResource => {
    const o = object as Described;
    const gl = o.gl !== undefined;
    // A WebGL record has `samples` when it is a renderbuffer and `layers` when it is a texture.
    const kind = gl ? (o.samples !== undefined ? 'renderbuffer' : o.layers !== undefined ? 'texture' : 'buffer')
      : o.format !== undefined ? 'texture' : 'buffer';
    const image = kind !== 'buffer';
    return {
      id: e.id, owner: nameOf(e.node, e.owner.view), group: e.group, counter: COUNTER_NAMES[e.counter], kind, label: o.label ?? '',
      format: e.shape?.format ?? o.format ?? null,
      width: image ? o.width! : 0,
      height: image ? o.height! : 0,
      depthOrLayers: image ? e.shape?.layers ?? o.depthOrArrayLayers ?? o.layers ?? 1 : 0,
      mips: image ? e.shape?.mips ?? o.mipLevelCount ?? 1 : 1,
      samples: Math.max(1, o.sampleCount ?? o.samples ?? 1),
      bytes: e.bytes,
      ownerFrame: e.owner.frame,
      lastUsedFrame: e.lastUsed,
    };
  };

  const inspector: MemoryInspector = {
    snapshot() {
      const resources = [...entries].map(describe);
      const counters = { bufferBytes: 0, textureBytes: 0, targetBytes: 0 };
      for (const r of resources) counters[`${r.counter}Bytes`] += r.bytes;
      const owners: MemoryOwner[] = [];
      for (const node of nodes) {
        for (const o of node.owners.values()) {
          owners.push({
            name: nameOf(node, o.view), bytes: o.bytes, peakBytes: o.peakBytes,
            groups: [...o.groups].map(([group, t]) => ({ group, bytes: t.bytes, peakBytes: t.peakBytes })),
          });
        }
      }
      return { trackedBytes: total.bytes, peakBytes: total.peakBytes, counters, deviceBytes: null, owners, resources };
    },
    used(objects, frame) {
      for (const object of objects) {
        const entry = entries.get(object as OwnedGpuObject);
        if (entry !== undefined) entry.lastUsed = frame;
      }
    },
    stop() {
      if (!on) return;
      on = false;
      current = null;
      for (const off of undo) off();
      setViewWatch(undefined);
      entries.clear();
      nodes.clear();
      // Nothing is listed any more, so nothing is tracked; the peak stays as what was seen.
      total.bytes = 0;
    },
  };
  return inspector;
}

/**
 * Turns the memory inspector on, or returns the one that is on. Call it before createEngine to see everything: a scope
 * that exists already is not observed. Exported by `zorzajs/devtools`.
 *
 * @example
 * const inspector = inspectMemory();
 * const engine = await createEngine(canvas);
 * console.log(inspector.snapshot().trackedBytes);
 */
export function inspectMemory(): MemoryInspector {
  return current ??= start();
}

/** The inspector that is on, or null: asking does not turn it on. */
export function memoryInspector(): MemoryInspector | null {
  return current;
}

/** What changed from `before` to `after`, two snapshots of one inspector. */
export function diffMemory(before: MemorySnapshot, after: MemorySnapshot): MemoryDiff {
  const had = new Set(before.resources.map(r => r.id)), has = new Set(after.resources.map(r => r.id));
  const added = after.resources.filter(r => !had.has(r.id)), removed = before.resources.filter(r => !has.has(r.id));
  const sum = (list: readonly MemoryResource[]): number => list.reduce((n, r) => n + r.bytes, 0);
  const names = new Set([...before.owners, ...after.owners].map(o => o.name));
  return {
    bytes: after.trackedBytes - before.trackedBytes,
    added, removed,
    retainedBytes: sum(added),
    releasedBytes: sum(removed),
    owners: [...names].map(name => ({
      name,
      beforeBytes: before.owners.find(o => o.name === name)?.bytes ?? 0,
      afterBytes: after.owners.find(o => o.name === name)?.bytes ?? 0,
      retainedBytes: sum(added.filter(r => r.owner === name)),
    })),
  };
}
