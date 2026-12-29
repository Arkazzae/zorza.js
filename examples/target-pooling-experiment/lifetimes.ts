// T3, resource pooling (docs/development/experiments/resource-pooling.md): when in a frame each render target is first
// and last used, read from frame debugger recordings, and the bytes a pool of whole textures could give back. WebGPU
// cannot alias memory, so only textures of one shape whose uses never overlap can stand in for each other.

import type { FrameAttachment, FramePass, FrameRecording } from '../../src/devtools/frame-record.ts';

export interface Target {
  readonly label: string;
  /** What two targets must share to be one texture: format, size of the top level and sample count. */
  readonly shape: string;
  /** All levels written in the frames, all samples. */
  readonly bytes: number;
  /** Passes, by index in the first frame. */
  readonly first: number;
  readonly last: number;
  /** Null for a target a pool may hand on; otherwise why its contents must stay. */
  readonly kept: 'carried' | 'loaded' | 'unread' | null;
}

export interface Pooling {
  readonly targets: readonly Target[];
  /** Bytes of every target, and of what a pool would still hold. */
  readonly bytes: number;
  readonly pooledBytes: number;
  /** Targets that could share a texture, in groups. */
  readonly shared: readonly (readonly string[])[];
  /** False when the frame has compute passes, whose reads a recording does not list: such a result is an upper bound. */
  readonly complete: boolean;
}

/** Bytes a texel of the formats the engine renders into. */
const TEXEL: Readonly<Record<string, number>> = {
  r8unorm: 1, r16float: 2, rg8unorm: 2, rg16float: 4, r32float: 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rgba8unorm: 4,
  'rgba8unorm-srgb': 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, depth32float: 4, 'depth24plus-stencil8': 4, depth24plus: 4,
  depth16unorm: 2, rgba16float: 8, rg32float: 8, rgba32float: 16,
};

interface Use {
  first: number;
  last: number;
  /** The first use reads the contents, or keeps them while drawing over them. */
  starts: 'write' | 'read' | 'load';
  read: boolean;
  shape: string;
  levels: Map<number, number>;
}

/** Each pass's reads and writes by texture label, in the order the GPU sees them. */
function uses(passes: readonly FramePass[]): Map<string, Use> {
  const out = new Map<string, Use>();
  const at = (label: string, pass: number, how: Use['starts']): Use => {
    let use = out.get(label);
    if (use === undefined) out.set(label, use = { first: pass, last: pass, starts: how, read: false, shape: '', levels: new Map() });
    use.last = pass;
    return use;
  };
  const write = (a: FrameAttachment, pass: number, load: boolean): void => {
    const use = at(a.label, pass, load ? 'load' : 'write'), level = a.mipLevel ?? 0, samples = a.samples ?? 1;
    const bpp = TEXEL[a.format ?? ''];
    if (bpp === undefined) return;
    use.levels.set(level * 4096 + (a.layer ?? 0), a.width! * a.height! * samples * bpp);
    if (level === 0) use.shape = `${a.format} ${a.width}x${a.height} x${samples}`;
  };
  for (const pass of passes) {
    for (const draw of pass.draws) for (const binding of draw.bindings) for (const e of binding.entries ?? []) {
      if (e.kind === 'texture') at(e.label, pass.index, 'read').read = true;
    }
    for (const a of [...pass.color, ...pass.depth ? [pass.depth] : []]) {
      // The canvas has no size in a recording, and no pool could hold it.
      if (a.width === undefined) continue;
      write(a, pass.index, a.loadOp === 'load');
      if (a.resolve) write({ ...a.resolve, slot: a.slot }, pass.index, false);
    }
  }
  return out;
}

/**
 * The lifetimes of the targets `frames` render into, and what a pool would save. Give at least two consecutive frames:
 * a history that swaps between two textures is told only by what the next frame reads.
 */
export function pooling(frames: readonly FrameRecording[]): Pooling {
  const all = frames.map(f => uses(f.passes));
  const targets: Target[] = [];
  for (const [label, use] of all[0]) {
    // A texture no pass renders into is an asset, not a target.
    if (use.shape === '') continue;
    const each = all.map(m => m.get(label)).filter(u => u !== undefined);
    const kept = each.some(u => u.starts === 'read') ? 'carried' : each.some(u => u.starts === 'load') ? 'loaded'
      : each.some(u => !u.read) ? 'unread' : null;
    let bytes = 0;
    for (const size of use.levels.values()) bytes += size;
    targets.push({ label, shape: use.shape, bytes, first: use.first, last: use.last, kept });
  }
  // Interval colouring, which is optimal for one shape: each target takes the first texture that is free again.
  const slots: { shape: string; free: number; bytes: number; labels: string[] }[] = [];
  let pooled = 0;
  for (const t of [...targets].sort((a, b) => a.first - b.first)) {
    if (t.kept !== null) { pooled += t.bytes; continue; }
    const slot = slots.find(s => s.shape === t.shape && s.free < t.first);
    if (slot === undefined) slots.push({ shape: t.shape, free: t.last, bytes: t.bytes, labels: [t.label] });
    else {
      slot.free = t.last;
      slot.bytes = Math.max(slot.bytes, t.bytes);
      slot.labels.push(t.label);
    }
  }
  for (const slot of slots) pooled += slot.bytes;
  return {
    targets, bytes: targets.reduce((sum, t) => sum + t.bytes, 0), pooledBytes: pooled,
    shared: slots.filter(s => s.labels.length > 1).map(s => s.labels),
    complete: frames.every(f => f.passes.every(p => p.type !== 'compute')),
  };
}
