import { fail } from '../core/assert.ts';
import { DrawScene, QUAD_FLOATS, type Scene2D, type SpriteOptions2D } from './scene.ts';

export interface GroupOptions2D {
  x?: number;
  y?: number;
  /** Clockwise radians around the group's local origin. */
  angle?: number;
  /** Uniform positive scale, preserving the local angles. */
  scale?: number;
}

export interface SpriteGroup2D {
  /** Live sprite handles in insertion order. The group owns their lifetime, poses, visibility and regions. */
  readonly handles: readonly number[];
  readonly destroyed: boolean;
  addSprite(options: SpriteOptions2D): number;
  setTransform(x: number, y: number, angle?: number, scale?: number): void;
  setVisible(visible: boolean): void;
  remove(handle: number): void;
  destroy(): void;
}

interface Child {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly pivotX: number;
  readonly pivotY: number;
}

const LIMIT = 2 ** 128 - 2 ** 103;

class Group implements SpriteGroup2D {
  readonly handles: number[] = [];
  readonly #children: Child[] = [];
  readonly #scene: DrawScene;
  #closed = false;
  #visible = true;
  #x = 0;
  #y = 0;
  #scale = 1;
  #angle = 0;
  #cos = 1;
  #sin = 0;

  constructor(scene: Scene2D, options: GroupOptions2D) {
    if (!(scene instanceof DrawScene) || scene.destroyed) fail('2D group: expected a live scene');
    this.#scene = scene;
    this.setTransform(options.x ?? 0, options.y ?? 0, options.angle, options.scale);
  }

  get destroyed(): boolean { return this.#closed || this.#scene.destroyed; }

  #checkOpen(): void {
    if (this.destroyed) fail('2D group was destroyed');
  }

  addSprite(options: SpriteOptions2D): number {
    this.#checkOpen();
    const child: Child = {
      x: options.x ?? 0, y: options.y ?? 0, angle: options.angle ?? 0,
      width: options.width ?? options.region?.width ?? options.texture.width,
      height: options.height ?? options.region?.height ?? options.texture.height,
      pivotX: options.pivotX ?? 0, pivotY: options.pivotY ?? 0,
    };
    const handle = this.#scene.addSprite(options);
    try {
      this.#validate(child, this.#x, this.#y, this.#angle, this.#scale);
      this.#place(child, handle);
      if (!this.#visible) this.#scene.setVisible(handle, false);
    } catch (error) {
      this.#scene.remove(handle);
      throw error;
    }
    this.handles.push(handle);
    this.#children.push(child);
    return handle;
  }

  #validate(child: Child, x: number, y: number, angle: number, scale: number): void {
    // Conservatively bound all rotations before changing any child in a group.
    const extent = (Math.abs(child.x) + Math.abs(child.y) + child.width + child.height) * scale;
    if (!(Math.abs(x) + extent < LIMIT && Math.abs(y) + extent < LIMIT) ||
      !Number.isFinite(angle + child.angle) || !Math.fround(scale * Math.min(child.width, child.height))) {
      fail('2D group: transformed sprite is outside the drawable range');
    }
  }

  #place(child: Child, handle: number): void {
    const scene = this.#scene, slot = scene.slotOf(handle), at = slot * QUAD_FLOATS;
    // Keep the entire composed pose in the typed-array writer. Passing computed
    // doubles to separate setters would box each argument in a large group.
    const x = this.#x + child.x * this.#cos - child.y * this.#sin;
    const y = this.#y + child.x * this.#sin + child.y * this.#cos;
    const c = Math.cos(child.angle + this.#angle) * this.#scale, s = Math.sin(child.angle + this.#angle) * this.#scale;
    const xx = c * child.width, xy = s * child.width, yx = -s * child.height, yy = c * child.height;
    const q = scene.records;
    q[at] = x - child.pivotX * xx - child.pivotY * yx;
    q[at + 1] = y - child.pivotX * xy - child.pivotY * yy;
    q[at + 2] = xx; q[at + 3] = xy; q[at + 4] = yx; q[at + 5] = yy;
    scene.pickIndex?.moved(slot);
    scene.touch();
  }

  setTransform(x: number, y: number, angle = 0, scale = 1): void {
    this.#checkOpen();
    if (!(Math.abs(x) < LIMIT && Math.abs(y) < LIMIT && scale > 0 && scale < LIMIT) || !Number.isFinite(angle)) {
      fail('2D group: expected a finite position, angle and positive scale');
    }
    if (x === this.#x && y === this.#y && angle === this.#angle && scale === this.#scale) return;
    for (let i = 0; i < this.handles.length; i++) this.#validate(this.#children[i], x, y, angle, scale);
    this.#x = x; this.#y = y; this.#angle = angle; this.#scale = scale;
    this.#cos = Math.cos(angle) * scale;
    this.#sin = Math.sin(angle) * scale;
    for (let i = 0; i < this.handles.length; i++) this.#place(this.#children[i], this.handles[i]);
  }

  setVisible(visible: boolean): void {
    this.#checkOpen();
    if (typeof visible !== 'boolean') fail('2D group visibility: expected a boolean');
    this.#visible = visible;
    for (let i = 0; i < this.handles.length; i++) this.#scene.setVisible(this.handles[i], visible);
  }

  remove(handle: number): void {
    this.#checkOpen();
    const index = this.handles.indexOf(handle);
    if (index < 0) fail('2D group: expected a member sprite');
    this.#scene.remove(handle);
    this.handles.splice(index, 1);
    this.#children.splice(index, 1);
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#scene.destroyed) for (let i = this.handles.length - 1; i >= 0; i--) this.#scene.remove(this.handles[i]);
    this.handles.length = this.#children.length = 0;
  }
}

/** Adds ordinary sprite handles to the scene and transforms them as a unit. */
export function createGroup(scene: Scene2D, options: GroupOptions2D = {}): SpriteGroup2D {
  return new Group(scene, options);
}
