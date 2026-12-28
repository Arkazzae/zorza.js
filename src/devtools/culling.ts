// Why did an object disappear? The decisions one camera took, copied at the moment of asking, so that another camera
// can look around while they stay: each instance's cull sphere and each static chunk's box, and what rejected it.
// Read from the scene's own tables with the engine's tests (frustum planes, core/math/mat4.ts; the cutoff's state,
// render/cutoff.ts), and drawn with the scene's line sets.
import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import { TRANSFORM_FLOATS } from '../render/instance-layout.ts';
import type { HiddenStatic } from '../render/occlusion-stats.ts';
import type { StaticWorld } from '../render/static-world.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { meshOf } from './frame-scene.ts';

/**
 * What rejected a bound. 'behind': wholly behind the camera. The plane names: wholly outside that frustum plane.
 * 'distance' and 'size': the scene's cutoff. 'hidden': not visible by the game's choice. 'masked': its visibility bits
 * are not in the view's mask. 'occluded': hidden
 * behind others, as occlusion culling found it (the `occluded` option).
 */
export type RejectionReason = 'hidden' | 'masked' | 'behind' | 'left' | 'right' | 'bottom' | 'top' | 'near' | 'far' | 'distance' | 'size' | 'occluded';

/** The bound that was tested. */
export type Bound =
  | { kind: 'sphere'; center: [number, number, number]; radius: number }
  | { kind: 'box'; min: [number, number, number]; max: [number, number, number] };

/** One rejected bound. */
export interface Rejection {
  bound: Bound;
  reason: RejectionReason;
  /** The mip level and depth an occlusion test compared, for 'occluded'. */
  tested?: { mip: number; depth: number };
}

/** An instance, a static chunk or a hidden static instance, and what the camera decided. */
export interface CulledItem {
  type: 'instance' | 'chunk' | 'static';
  /** The instance's slot, the chunk's index, or the static instance record. */
  id: number;
  mesh: string | null;
  bound: Bound;
  /** Null when the camera keeps it. */
  rejection: Rejection | null;
}

/** A camera's decisions, frozen. */
export interface FrozenCulling {
  items: CulledItem[];
  /** The items the camera rejected. */
  rejected: (CulledItem & { rejection: Rejection })[];
  /**
   * Draws the frozen frustum and a box around each rejected bound, coloured by reason, into the scene. The scene needs
   * SceneOptions.lines. `length` is how far the frustum lines reach. Returns the call that removes them.
   */
  draw(options?: { length?: number; kept?: boolean }): () => void;
}

/** A camera view draws a placement whose visibility bits its mask shares (scene-contract/views.ts, `admits`). */
const admits = (mask: number, bits: number): boolean => ((mask & bits) >>> 0) !== 0;
/** The bits of content that names none, and the mask of a camera that names none (scene-contract/views.ts). */
const DEFAULT_VISIBILITY = 1, ALL_VISIBILITY = 0xffffffff;

/** Line colour of each reason (linear). */
export const REJECTION_COLOURS: Readonly<Record<RejectionReason, readonly [number, number, number]>> = {
  hidden: [0.3, 0.3, 0.3], masked: [0.5, 0.25, 0], behind: [1, 0, 1], left: [1, 0, 0], right: [1, 0.3, 0], bottom: [1, 1, 0], top: [1, 0.6, 0.6],
  near: [0.6, 0, 1], far: [0, 0.3, 1], distance: [0, 1, 1], size: [0, 0.4, 0.4], occluded: [1, 1, 1],
};

const PLANES = ['left', 'right', 'bottom', 'top', 'near', 'far'] as const;

interface CutoffStates {
  readonly states: WeakMap<Camera, { slots: Uint8Array; chunks: Uint8Array }>;
}

/** The corners of a bound, as (x, y, z) triples in the order of the bits of their index. */
function corners(b: Bound): number[][] {
  const min = b.kind === 'box' ? b.min : b.center.map(v => v - b.radius);
  const max = b.kind === 'box' ? b.max : b.center.map(v => v + b.radius);
  return Array.from({ length: 8 }, (_, i) => [0, 1, 2].map(a => (i >> a & 1 ? max : min)[a]));
}

const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]] as const;

/**
 * What `camera` decides about everything in `scene`. Call it after a frame drew the camera. It reads planes of the
 * camera itself: under a temporal resolve the engine widens them by half a pixel. For a camera view, give its `mask`;
 * a single camera draws everything. Static instances are listed by their chunk; `occluded` adds those that
 * zorzajs/occlusion found hidden (`await culling.readHidden()`, after the frame that drew the camera).
 */
export function freezeCulling(
  scene: Scene, camera: Camera, options: { readonly mask?: number; readonly occluded?: readonly HiddenStatic[] } = {},
): FrozenCulling {
  const mask = (options.mask ?? ALL_VISIBILITY) >>> 0;
  if (scene.destroyed) fail('freezeCulling: the scene was destroyed');
  const core = scene.internal, set = core.dynamic;
  const planes = Float32Array.from(camera.planes), view = camera.view;
  if (planes.every(v => v === 0)) fail('freezeCulling: draw a frame with this camera first');
  const eye = [camera.position[0], camera.position[1], camera.position[2]];
  const forward = [-view[2], -view[6], -view[10]];
  const cut = (set.cutoff as unknown as CutoffStates | null)?.states.get(camera);

  /** `reach(n, d)`: the largest signed distance of the bound from the plane. */
  const decide = (bound: Bound, state: number): RejectionReason | null => {
    const points = bound.kind === 'box' ? corners(bound) : null;
    const reach = (n: ArrayLike<number>, d: number): number => points === null
      ? n[0] * (bound as { center: number[] }).center[0] + n[1] * (bound as { center: number[] }).center[1]
        + n[2] * (bound as { center: number[] }).center[2] + d + (bound as { radius: number }).radius
      : Math.max(...points.map(p => n[0] * p[0] + n[1] * p[1] + n[2] * p[2] + d));
    if (reach(forward, -(forward[0] * eye[0] + forward[1] * eye[1] + forward[2] * eye[2])) < 0) return 'behind';
    if (state & 2) return 'distance';
    if (state & 1) return 'size';
    // The far plane of a perspective camera is degenerate and always passes.
    for (let p = 0; p < 6; p++) if (reach(planes.subarray(p * 4, p * 4 + 3), planes[p * 4 + 3]) < 0) return PLANES[p];
    return null;
  };

  const items: CulledItem[] = [];
  const add = (type: CulledItem['type'], id: number, mesh: string | null, bound: Bound, reason: RejectionReason | null): void => {
    items.push({ type, id, mesh, bound, rejection: reason === null ? null : { bound, reason } });
  };
  const seen = new Set<number>();
  const instance = (item: number): void => {
    const slot = set.itemInstance[item];
    // Slot 0 is where removed items point.
    if (slot === 0 || seen.has(slot)) return;
    seen.add(slot);
    const o = slot * TRANSFORM_FLOATS, t = set.transforms;
    const bound: Bound = { kind: 'sphere', center: [t[o], t[o + 1], t[o + 2]], radius: Math.abs(set.cullRadius[slot] * t[o + 3]) };
    add('instance', slot, meshOf(core, set.itemGeometry[item]).mesh, bound,
      set.visible[slot] === 0 ? 'hidden' : !admits(mask, set.visibility?.[slot] ?? DEFAULT_VISIBILITY) ? 'masked'
        : decide(bound, cut?.slots[slot] ?? 0));
  };
  for (let i = 0; i < set.solidCount; i++) instance(set.sortedSolid[i]);
  for (let i = 0; i < set.blendCount; i++) instance(set.blendItems[i]);
  const world = (core as unknown as { world?: StaticWorld }).world;
  for (let c = 0; world !== undefined && c < world.chunkCount; c++) {
    const b = world.chunkAabb.subarray(c * 6, c * 6 + 6);
    // A chunk nothing was built into has an inverted box.
    if (b[0] > b[3]) continue;
    const bound: Bound = { kind: 'box', min: [b[0], b[1], b[2]], max: [b[3], b[4], b[5]] };
    add('chunk', c, null, bound, admits(mask, world.chunkVisibility?.[c] ?? DEFAULT_VISIBILITY) ? decide(bound, cut?.chunks[c] ?? 0) : 'masked');
  }

  for (const h of options.occluded ?? []) {
    add('static', h.record, meshOf(core, h.geometry).mesh, { kind: 'box', min: h.min, max: h.max }, 'occluded');
  }

  // The frustum's basis and tangents, copied now.
  const right = [view[0], view[4], view[8]], up = [view[1], view[5], view[9]];
  const ortho = camera.projection === 'orthographic';
  const halfHeight = ortho ? camera.height / 2 : Math.tan(camera.fovY / 2), aspect = camera.aspect, near = camera.near;

  return {
    items,
    rejected: items.filter((i): i is CulledItem & { rejection: Rejection } => i.rejection !== null),
    draw({ length = 50, kept = false } = {}) {
      if (!(length > near)) fail(`draw: length must be beyond the near plane (${near}), not ${length}`);
      const positions: number[] = [], colors: number[] = [];
      const segment = (a: number[], b: number[], c: readonly number[]): void => {
        positions.push(...a, ...b);
        colors.push(c[0], c[1], c[2], 1, c[0], c[1], c[2], 1);
      };
      for (const item of items) {
        if (item.rejection === null && !kept) continue;
        const colour = item.rejection === null ? [0, 1, 0] : REJECTION_COLOURS[item.rejection.reason];
        const p = corners(item.bound);
        for (const [a, b] of EDGES) segment(p[a], p[b], colour);
      }
      const frustum = Array.from({ length: 8 }, (_, i) => {
        const z = i & 4 ? length : near, h = ortho ? halfHeight : halfHeight * z;
        const x = (i & 1 ? 1 : -1) * h * aspect, y = (i & 2 ? 1 : -1) * h;
        return [0, 1, 2].map(a => eye[a] + right[a] * x + up[a] * y + forward[a] * z);
      });
      for (const [a, b] of EDGES) segment(frustum[a], frustum[b], [1, 1, 1]);
      const lines = scene.createLines({ kind: 'segments', positions, colors }, { onTop: true });
      return () => lines.remove();
    },
  };
}
