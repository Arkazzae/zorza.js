import { fail } from '../core/assert.ts';
import { Labels, dropLabel, type AddLabelOptions, type Label, type LabelHost, type LabelKind, type LabelsOptions, type LabelTable } from '../ui/labels.ts';
import type { Scene2D, DrawScene } from './scene.ts';
import { Sprite2D, type Group2D } from './sprite-objects.ts';

export type Labels2D = Labels<Sprite2D>;
export type Label2D = Label<Sprite2D>;
export type LabelOptions2D = AddLabelOptions<Sprite2D>;
export type { LabelsOptions };

/** @internal Called with the exact CSS origin and zoom used to draw. No camera or DOM measurements here. */
export function projectLabels2D(t: LabelTable<Sprite2D>, zoom: number, x: number, y: number, width: number, height: number): void {
  for (let i = 0; i < t.count; i++) {
    if (t.owner[i] === null) continue;
    let u = t.place[i * 3], v = t.place[i * 3 + 1];
    const sprite = t.follow[i];
    if (sprite !== null) {
      if (!sprite.alive) { dropLabel(t, i); continue; }
      // The sprite's anchor is its local origin. Compose its group chain from the inside out.
      for (let node: Sprite2D | Group2D | null = sprite; node; node = node.parent) {
        const p = node.p, o = node.o, angle = p[o + 2], scale = p[o + 3];
        const c = Math.cos(angle) * scale, s = Math.sin(angle) * scale;
        const next = p[o] + u * c - v * s;
        v = p[o + 1] + u * s + v * c;
        u = next;
      }
    }
    const px = x + zoom * u, py = y + zoom * v;
    t.x[i] = px; t.y[i] = py;
    t.visible[i] = px >= 0 && py >= 0 && px <= width && py <= height ? 1 : 0;
  }
}

const kind: LabelKind<number, Sprite2D> = {
  dimensions: 2,
  checkFollow(scene, sprite) {
    if (!(sprite instanceof Sprite2D) || sprite.h.scene !== scene || !sprite.alive) {
      fail('labels.add: follow must be a live sprite of this scene');
    }
  },
  project(t, _scene, zoom, x, y, width, height) { projectLabels2D(t, zoom, x, y, width, height); },
};

/** Add HTML elements at world positions or use follow to attach them to a sprite. */
export function createLabels2D(scene: Scene2D, options?: LabelsOptions): Labels2D {
  const host = (scene as DrawScene)?.labelHost;
  if (!host) fail('createLabels2D: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createLabels2D: the scene was destroyed');
  return new Labels<Sprite2D>(host as LabelHost<unknown>, kind, scene, options);
}
