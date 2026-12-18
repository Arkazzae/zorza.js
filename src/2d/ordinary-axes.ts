import { QUAD_BYTES, QUAD_FLOATS } from './quad-layout.ts';
import type { DrawScene, TextureRecord } from './scene.ts';
import type { Group2D, Sprite2D } from './sprite-objects.ts';

export interface SpriteAxes {
  root: Group2D | null;
  tables: { order: Uint32Array; readonly count: number };
  pixels: number;
}

// Experimental CPU path. The ordinary gather still updates every world pose,
// culls, sorts and uploads every changed sprite. Only the two origin fields
// in the upload use sprite axes relative to a shared translation.
function encode<R extends TextureRecord, B>(scene: DrawScene<R, B>, state: SpriteAxes): boolean {
  const { tables: { order }, pixels } = state;
  let root = scene.objects.parents[order[0]];
  if (!root) return false;
  while (root.parent) root = root.parent;
  if (root.clip) return false;
  const h = scene.objects, sc = h.scalars, l = h.layout;
  const q = scene.upload;
  for (let i = 0; i < scene.visible; i++) {
    const slot = order[i], o = slot * 4, j = i * QUAD_FLOATS;
    if (!h.isSprite(slot) || (h.owners[slot] as Sprite2D).uv) return false;
    let x = sc[o], y = sc[o + 1], angle = sc[o + 2], scale = sc[o + 3];
    let distance = Math.abs(x) + Math.abs(y), turn = Math.abs(angle);
    for (let parent = h.parents[slot]; parent !== root; parent = parent.parent) {
      if (!parent || parent.clip) return false;
      const p = parent.p, c = Math.cos(p[2]) * p[3], s = Math.sin(p[2]) * p[3];
      const u = x;
      x = p[0] + c * x - s * y;
      y = p[1] + s * u + c * y;
      angle += p[2];
      scale *= p[3];
      distance = Math.abs(p[0]) + Math.abs(p[1]) + p[3] * distance;
      turn += Math.abs(p[2]);
    }
    const c = Math.cos(angle), s = Math.sin(angle), w = l[o + 2] * scale, height = l[o + 3] * scale;
    const u = (c * x + s * y) / w - l[o], v = (c * y - s * x) / height - l[o + 1];
    // Both endpoints must survive conversion to float32. Bound intermediate
    // coordinates in backing pixels, including cancellation along the path.
    const p = root.p;
    const radius = distance + (1 + Math.abs(l[o])) * w + (1 + Math.abs(l[o + 1])) * height;
    if (!(turn + Math.abs(p[2]) <= 65536 && (Math.max(Math.abs(p[0]), Math.abs(p[1])) + radius * p[3]) * pixels < 65536 &&
      Number.isFinite(u) && Number.isFinite(v) && Math.fround(u) === u && Math.fround(v) === v &&
      Math.fround(u + 1) === u + 1 && Math.fround(v + 1) === v + 1 && u + 1 !== u && v + 1 !== v)) return false;
    q[j] = u;
    q[j + 1] = v;
  }
  state.root = root;
  return true;
}

export function projectSprites<R extends TextureRecord, B>(scene: DrawScene<R, B>, state: SpriteAxes, changed: boolean): Group2D | null {
  if (changed) state.root = null;
  if (!scene.visible || scene.packed || scene.styles || scene.direct || scene.shapeStream || scene.emissionBuffer ||
    scene.layers || 'addText' in scene) return null;
  if (!changed) return state.root;
  // A partial gather can leave the untouched ends of the stream in the old
  // basis. Rebuild from world records before choosing either representation.
  // This also compacts hidden slots in the new painter order.
  if (scene.firstUpload || scene.uploadCount !== scene.visible) {
    scene.touch();
    scene.prepareView();
    scene.firstUpload = 0;
    scene.uploadCount = scene.visible;
    if (scene.packed || !scene.visible) return null;
  }
  if (scene.visible !== state.tables.count || !scene.objects.parents[state.tables.order[0]]) return null;
  if (!encode(scene, state)) {
    // The upload is in painter order. World records stay in slot order.
    for (let i = 0; i < scene.visible; i++) {
      const j = i * QUAD_FLOATS, k = state.tables.order[i] * QUAD_FLOATS;
      scene.upload[j] = scene.records[k];
      scene.upload[j + 1] = scene.records[k + 1];
    }
  }
  return state.root;
}

/** Render and capture share the upload, so both must interpret its origin in the same basis. */
export function prepareProjection<R extends TextureRecord, B>(
  scene: DrawScene<R, B>, projection: Float32Array, origin: Float64Array, width: number, height: number,
  pixelsX: number, pixelsY: number,
): number {
  const x = origin[0], y = origin[1], zoom = scene.view[4];
  projection[0] = 2 * zoom / width; projection[1] = -2 * zoom / height;
  projection[2] = 2 * x / width - 1; projection[3] = 1 - 2 * y / height;
  const view = scene.view;
  view[0] = -x / zoom; view[1] = -y / zoom; view[2] = (width - x) / zoom; view[3] = (height - y) / zoom;
  view[5] = pixelsX / width;
  scene.layers?.update();
  const axes = scene.axes, pixels = axes ? zoom * Math.max(pixelsX / width, pixelsY / height) : 0;
  if (axes && axes.pixels !== pixels) scene.touch();
  const changed = scene.prepareView();
  // Passing fractional backing density as a number boxes it without inlining.
  if (axes) axes.pixels = pixels;
  const root = axes && projectSprites(scene, axes, changed);
  if (root) {
    // Positive zoom leaves the horizontal sign free to select the vertex layout.
    projection[0] *= -1;
    projection[2] = 2 * (x + zoom * root.p[0]) / width - 1;
    projection[3] = 1 - 2 * (y + zoom * root.p[1]) / height;
  }
  return changed ? scene.packed?.bytes ?? scene.uploadCount * QUAD_BYTES : 0;
}
