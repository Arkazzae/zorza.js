import { QUAD_BYTES, QUAD_FLOATS } from './quad-layout.ts';
import type { PackedBlocks } from './many.ts';
import type { DrawScene, Scene2D } from './scene.ts';
import type { Group2D } from './sprite-objects.ts';

export type GroupDraw = (scene: Parameters<PackedBlocks['draw']>[0], projection: Float32Array,
  transform: Float32Array<ArrayBuffer>, pass?: GPURenderPassEncoder) => void;

type Base = import('./renderer.ts').Renderer2D['base'];
const pipelines = new WeakMap<Base, Promise<GroupDraw | undefined>>();
// A pending root may be replaced before ready. An installed wrapper owns the scene until it detaches.
const roots = new WeakMap<DrawScene, Group2D | true>();

async function load(base: Base, view: NonNullable<DrawScene['link']>['viewport']) {
  try {
    if ('gpu' in base) {
      const module = await import('./group-webgpu.ts');
      if (!view.frame) return await module.createGroupDraw(base);
    } else {
      const module = await import('./group-gl.ts');
      if (!view.frame) return await module.createGroupDraw(base);
    }
  } catch (error) {
    pipelines.delete(base);
    if ('gpu' in base) {
      if (base.mem.released || base.gpu.lost) throw error;
    } else base.checkActive();
  }
}

/** A normal root group. In a scene containing just its sprites, movement can reuse the previous upload. */
export function addRenderGroup(scene: Scene2D): Group2D {
  const root = scene.addGroup(), s = scene as DrawScene, link = s.link;
  const owner = roots.get(s);
  if (!link || owner === true || owner?.alive || s.direct || s.styles ||
    s.shapeStream || s.emissionBuffer || 'addText' in s) return root;
  const base = link.base;
  if (base.options.renderTargets || base.options.bloom || base.options.spriteHookDefinitions?.size) return root;
  let pipeline = pipelines.get(base);
  if (!pipeline) {
    if (link.viewport.frame) return root;
    pipeline = load(base, link.viewport);
    pipelines.set(base, pipeline);
  }
  roots.set(s, root);
  s.ready = Promise.all([s.ready, pipeline]).then(([, draw]) => {
    if (roots.get(s) !== root) return;
    if (draw && root.alive && !s.styles && !s.direct) {
      install(s, root, draw);
      roots.set(s, true);
    } else roots.delete(s);
  });
  s.ready.catch(() => { if (roots.get(s) === root) roots.delete(s); });
  return root;
}

function install(s: DrawScene, root: Group2D, draw: GroupDraw): void {
  const host = s.objects, tables = s.tables(), p = root.p, transform = new Float32Array(4);
  const packed: PackedBlocks = { bytes: 0, draw(scene, projection, pass) { draw(scene, projection, transform, pass); } };
  const prepare = s.prepareView.bind(s), flush = s.flushObjects.bind(s), mark = host.groupMoved.bind(host);
  let pending = false, rendering = false;
  let reach = 0, turn = 0, pivotX = 0, pivotY = 0;
  let x = 0, y = 0, angle = 0, scale = 1, cx = 0, cy = 0, rx = 0, ry = 0;

  // Preserve world-space records for picking. Shift only the upload, and only
  // when subtracting the root leaves each stored origin exactly representable.
  function remember(): void {
    if (!root.alive || root.clip || s.direct || s.styles || host.followers?.size || !s.visible ||
      s.visible !== tables.count || Math.abs(p[2]) > 65536) return;
    reach = turn = 0;
    pivotX = Math.round(p[0]); pivotY = Math.round(p[1]);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let i = 0; i < s.visible; i++) {
      const slot = tables.order[i];
      if (!host.isSprite(slot) || tables.textures[slot]!.linear) return;
      // A small final quad can hide cancellation in intermediate translations or angles.
      // Bound the entire path before cancellation, then recheck it at each new root pose.
      const o = slot * 4, sc = host.scalars;
      let distance = Math.abs(sc[o]) + Math.abs(sc[o + 1]) + (host.layout[o + 2] + host.layout[o + 3]) * sc[o + 3];
      let rotation = Math.abs(sc[o + 2]);
      let parent = host.parents[slot];
      while (parent?.parent) {
        const t = parent.p;
        distance = Math.abs(t[0]) + Math.abs(t[1]) + t[3] * distance;
        rotation += Math.abs(t[2]);
        parent = parent.parent;
      }
      if (parent !== root) return;
      reach = Math.max(reach, distance);
      turn = Math.max(turn, rotation);
      const q = s.upload, j = i * QUAD_FLOATS;
      if (pivotX && Math.fround(q[j] - pivotX) + pivotX !== q[j]) pivotX = 0;
      if (pivotY && Math.fround(q[j+1] - pivotY) + pivotY !== q[j+1]) pivotY = 0;
      for (let k = 0; k < 4; k++) {
        const u = q[j] + (k & 1 ? q[j + 2] : 0) + (k & 2 ? q[j + 4] : 0);
        const v = q[j + 1] + (k & 1 ? q[j + 3] : 0) + (k & 2 ? q[j + 5] : 0);
        left = Math.min(left, u); right = Math.max(right, u);
        top = Math.min(top, v); bottom = Math.max(bottom, v);
      }
    }
    x = p[0]; y = p[1]; angle = p[2]; scale = p[3];
    cx = (left + right) / 2; cy = (top + bottom) / 2;
    rx = (right - left) / 2; ry = (bottom - top) / 2;
    if (Math.abs(cx - pivotX) > Math.abs(cx)) pivotX = 0;
    if (Math.abs(cy - pivotY) > Math.abs(cy)) pivotY = 0;
    if (fits()) {
      if (pivotX || pivotY) for (let j = 0; j < s.visible * QUAD_FLOATS; j += QUAD_FLOATS) {
        s.upload[j] -= pivotX;
        s.upload[j+1] -= pivotY;
      }
      packed.bytes = s.visible * QUAD_BYTES;
      s.packed = packed;
    }
  }

  function fits(): boolean {
    if (!root.alive || root.clip || host.followers?.size || s.direct || Math.abs(p[2]) + turn > 65536) return false;
    const v = s.view, ratio = p[3] / scale, a = p[2] - angle;
    const c = Math.cos(a) * ratio, d = Math.sin(a) * ratio;
    const tx = p[0] - c * x + d * y, ty = p[1] - d * x - c * y;
    const u = tx + c * cx - d * cy, w = ty + d * cx + c * cy;
    const dx = Math.abs(c) * rx + Math.abs(d) * ry, dy = Math.abs(c) * ry + Math.abs(d) * rx;
    const pixels = v[4] * v[5], pad = 1 / pixels;
    const extent = Math.max(Math.abs(cx) + rx, Math.abs(cy) + ry);
    if (!((Math.max(Math.abs(p[0]), Math.abs(p[1])) + reach * p[3]) * pixels < 65536 &&
      ratio > 1e-6 && ratio < 1e6 && (Math.max(Math.abs(tx), Math.abs(ty)) + 2 * extent * ratio) * pixels < 65536 &&
      u - dx > v[0] + pad && w - dy > v[1] + pad && u + dx < v[2] - pad && w + dy < v[3] - pad)) return false;
    transform[0] = p[0] - c * (x - pivotX) + d * (y - pivotY);
    transform[1] = p[1] - d * (x - pivotX) - c * (y - pivotY);
    transform[2] = c; transform[3] = d;
    return true;
  }

  // Specialise only this scene. Defer just the root mark, never edits to descendants.
  // Any world-space reader outside preparation (including picking) drains the mark.
  host.groupMoved = group => {
    if (group === root && s.packed === packed) pending = true;
    else mark(group);
  };
  function drain(): void {
    if (pending) { pending = false; mark(root); }
  }
  s.flushObjects = () => {
    if (!rendering) drain();
    flush();
  };
  s.prepareView = () => {
    if (s.packed === packed) {
      if (fits()) {
        rendering = true;
        try {
          if (!prepare()) return false;
          // With no deferred root motion this gather already contains the current world.
          if (!pending) {
            s.packed = undefined;
            remember();
            return true;
          }
        } finally { rendering = false; }
      }
      // A child, order, texture or view changed, or a corner may cross the viewport.
      // Rebuild every quad in world space before ordinary culling and batching.
      s.packed = undefined;
      drain();
      s.touch();
    }
    const changed = prepare();
    if (!root.alive) {
      host.groupMoved = mark;
      s.flushObjects = flush;
      s.prepareView = prepare;
      roots.delete(s);
    } else if (changed && !s.packed) remember();
    return changed;
  };
}
