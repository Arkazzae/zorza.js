// The plan of an ordered list of camera views (src/scene-contract/views.ts has the rules and the types): whether the list is
// valid, which texture targets each view samples and what must be resolved before each view draws. Apart from
// views.ts, which every scene loads for its visibility bits: a backend loads this with its camera views, for the first
// list a scene prepares.

import type { ParticleStats } from './stats.ts';
import { fail } from '../core/assert.ts';
import { admits, ALL_VISIBILITY, CANVAS, type ViewDesc, type ViewPlan, type ViewRect, type ViewTargetSize } from '../scene-contract/views.ts';

/**
 * Checks the ordered views against the canvas and the targets, and plans them. `samplers[t]`: the union of the
 * visibility bits of the placements whose materials sample target t (0 or absent: none does).
 */
export function planViews(views: readonly ViewDesc[], canvas: ViewTargetSize, targets: readonly ViewTargetSize[], samplers: ArrayLike<number>): ViewPlan {
  if (!Array.isArray(views) || views.length === 0) fail('views: give at least one view');
  checkSize(canvas, 'views: the canvas');
  targets.forEach((t, i) => checkSize(t, `views: target ${i}`));
  const rects: ViewRect[] = [], masks: number[] = [];
  views.forEach((v, i) => {
    if (v === null || typeof v !== 'object') fail(`view ${i}: not a view description`);
    const d = v.destination;
    if (d !== CANVAS && !(Number.isInteger(d) && d >= 0 && d < targets.length)) {
      fail(`view ${i}: destination ${String(d)} is neither CANVAS (−1) nor one of the ${targets.length} targets`);
    }
    const scale = v.temporalScale;
    if (scale !== undefined && (!Number.isFinite(scale) || scale < 0.5 || scale > 1 || (d === CANVAS && scale !== 1))) {
      fail(`view ${i}: temporalScale must be 1 for canvas or 0.5–1 for a texture target`);
    }
    const size = d === CANVAS ? canvas : targets[d];
    const mask = v.mask ?? ALL_VISIBILITY;
    if (!(Number.isInteger(mask) && mask >= -0x80000000 && mask <= ALL_VISIBILITY)) fail(`view ${i}: mask ${String(mask)} is not a 32-bit integer`);
    masks.push(mask >>> 0);
    rects.push(rectOf(v.rect ?? null, size, i, d));
  });
  // Who draws each target, in order.
  const drawers: number[][] = targets.map(() => []);
  views.forEach((v, i) => { if (v.destination !== CANVAS) drawers[v.destination].push(i); });
  const samples: number[][] = masks.map((mask) => {
    const out: number[] = [];
    for (let t = 0; t < targets.length; t++) if (admits(mask, samplers[t] ?? 0)) out.push(t);
    return out;
  });
  views.forEach((v, i) => {
    for (const t of samples[i]) {
      if (t === v.destination) {
        fail(`view ${i} samples target ${t}, which it draws into: leave the placements showing target ${t} out of its camera's mask`);
      }
    }
  });
  const cycle = findCycle(views, samples, drawers);
  if (cycle !== null) {
    fail(`views ${cycle.join(' → ')} sample each other's targets in the same frame (a cycle); break it with the views' masks`);
  }
  views.forEach((_, i) => {
    for (const t of samples[i]) {
      const later = drawers[t].find((j) => j > i);
      if (later !== undefined) fail(`view ${i} samples target ${t}, which view ${later} draws later in the frame; put view ${later} before view ${i}`);
    }
  });
  const dirty = new Set<number>(), resolves: number[][] = [];
  views.forEach((v, i) => {
    const now: number[] = [];
    for (const t of samples[i]) if (dirty.delete(t)) now.push(t);
    resolves.push(now);
    if (v.destination !== CANVAS) dirty.add(v.destination);
  });
  return { rects, samples, resolves };
}

const particleSum = { drawn: 0, sorted: 0, draws: 0, spawned: 0, dropped: 0, uploadBytes: 0 };

/**
 * Makes `p`, which view `index` of a frame has just written, the figures of the frame's views so far. Only the first
 * spawns; emitters and live are every view's alike.
 */
export function sumParticles(index: number, p: ParticleStats): void {
  const s = particleSum;
  if (index === 0) s.drawn = s.sorted = s.draws = s.spawned = s.dropped = s.uploadBytes = 0;
  p.drawn = s.drawn += p.drawn; p.sorted = s.sorted += p.sorted; p.draws = s.draws += p.draws;
  p.spawned = s.spawned += p.spawned; p.dropped = s.dropped += p.dropped; p.uploadBytes = s.uploadBytes += p.uploadBytes;
}

/** A prepared list as either backend keeps it, for setViewMask. */
export interface MaskedViews {
  plan: ViewPlan;
  readonly specs: readonly (ViewDesc & { readonly lent?: ViewTargetSize })[];
  readonly slots: readonly { readonly dest: { mask: number } }[];
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  /** Null once released. */
  readonly scene: {
    readonly viewTargets: readonly ViewTargetSize[];
    readonly viewStaticBits: ArrayLike<number>;
    readonly dynamic: { readonly targetBits: ArrayLike<number> };
  } | null;
}

/**
 * Changes one view's mask in a prepared list, from the next frame. Targets, histories and pipelines stay. Allocation-free
 * unless the view then samples another set of view targets: the list is planned again, and a mask under which it no longer
 * holds fails naming the view and changes nothing.
 */
export function setViewMask(views: MaskedViews, index: number, mask: number): void {
  const scene = views.scene;
  if (scene === null) fail('setMask: the view list was released');
  if (!(Number.isInteger(index) && index >= 0 && index < views.slots.length)) fail(`setMask: view ${index} out of range (the list has ${views.slots.length})`);
  if (!(Number.isInteger(mask) && mask >= -0x80000000 && mask <= ALL_VISIBILITY)) fail(`setMask: view ${index}: mask ${String(mask)} is not a 32-bit integer`);
  const spec = views.specs[index] as { mask?: number }, now = views.plan.samples[index];
  const fixed = scene.viewTargets, moving = scene.dynamic.targetBits;
  let replan = false;
  // admits() without its unsigned shift, whose result is a boxed number for a mask with the top bit.
  for (let t = 0; t < fixed.length; t++) replan ||= ((mask & (scene.viewStaticBits[t] | (moving[t] ?? 0))) !== 0) !== now.includes(t);
  if (replan) views.plan = planWith(views, index, mask);
  spec.mask = mask;
  views.slots[index].dest.mask = mask >>> 0;
}

/** The list's plan with one view's mask changed. A function of its own: its closures would cost setViewMask a context a call. */
function planWith(views: MaskedViews, index: number, mask: number): ViewPlan {
  const scene = views.scene!, moving = scene.dynamic.targetBits;
  const targets = [...scene.viewTargets, ...views.specs.flatMap((v) => v.lent ?? [])];
  return planViews(views.specs.map((v, i) => (i === index ? { ...v, mask } : v)), { width: views.canvasWidth, height: views.canvasHeight },
    targets, Uint32Array.from(scene.viewStaticBits, (b, t) => (b | (moving[t] ?? 0)) >>> 0));
}

function checkSize(s: ViewTargetSize, where: string): void {
  if (s === null || typeof s !== 'object' || !(Number.isInteger(s.width) && s.width > 0 && Number.isInteger(s.height) && s.height > 0)) {
    fail(`${where}: size ${s?.width} × ${s?.height} is not a positive whole number of pixels`);
  }
}

function rectOf(r: ViewRect | null, size: ViewTargetSize, i: number, d: number): ViewRect {
  if (r === null) return { x: 0, y: 0, width: size.width, height: size.height };
  const where = `view ${i}: rectangle`;
  if (typeof r !== 'object') fail(`${where}: expected { x, y, width, height }`);
  for (const key of ['x', 'y', 'width', 'height'] as const) if (!Number.isInteger(r[key])) fail(`${where}: ${key} ${String(r[key])} is not a whole number of pixels`);
  const dest = d === CANVAS ? 'the canvas' : `target ${d}`;
  if (r.width < 1 || r.height < 1) fail(`${where} ${r.width} × ${r.height} has no area`);
  if (r.x < 0 || r.y < 0 || r.x + r.width > size.width || r.y + r.height > size.height) {
    fail(`${where} ${r.width} × ${r.height} at (${r.x}, ${r.y}) does not lie inside ${dest}, ${size.width} × ${size.height}`);
  }
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/** A cycle of views each sampling a target the next draws (view i → view j: i samples what j draws), or null. */
function findCycle(views: readonly ViewDesc[], samples: readonly (readonly number[])[], drawers: readonly (readonly number[])[]): number[] | null {
  const state = new Uint8Array(views.length), stack: number[] = [];
  const visit = (i: number): number[] | null => {
    state[i] = 1;
    stack.push(i);
    for (const t of samples[i]) {
      for (const j of drawers[t]) {
        if (state[j] === 1) return [...stack.slice(stack.indexOf(j)), j];
        if (state[j] === 0) {
          const c = visit(j);
          if (c !== null) return c;
        }
      }
    }
    stack.pop();
    state[i] = 2;
    return null;
  };
  for (let i = 0; i < views.length; i++) {
    if (state[i] !== 0) continue;
    const c = visit(i);
    if (c !== null) return c;
  }
  return null;
}
