import { buildMesh, createEngine, geometry, type Camera, type CameraOptions, type Engine, type EngineOptions, type Scene } from '../engine.ts';
import { fail } from '../core/assert.ts';
import { fromHex, rgbaFromHex } from '../core/math/color.ts';

type Triple = readonly [number, number, number];

export interface AppOptions extends EngineOptions {
  /** sRGB #RRGGBB or 0xRRGGBB. Omit for the engine's default clear colour. */
  background?: string | number;
  /** Watch the canvas and window for size changes. Defaults to true. */
  autoResize?: boolean;
}

export interface AppBoxOptions {
  /** Full side length or [width, height, depth]. Defaults to 1. */
  size?: number | Triple;
  position?: Triple;
  /** sRGB #RRGGBB or 0xRRGGBB. Defaults to white. */
  color?: string | number;
}

export interface AppSunOptions {
  /** Direction of travel of the light. */
  direction?: Triple;
  intensity?: number;
  color?: string | number;
}

export interface AppBox {
  /** Instance handle for use with app.scene. */
  readonly handle: number;
  /** Add radians to this box's yaw. */
  rotateY(radians: number): void;
  setPosition(x: number, y: number, z: number): void;
  remove(): void;
}

export interface App {
  readonly engine: Engine;
  readonly scene: Scene;
  box(options?: AppBoxOptions): AppBox;
  /** Add or replace the scene's directional light. */
  sun(options?: AppSunOptions): void;
  /** Update the pose of the active camera and return it. Omitted fields keep their values. */
  camera(options?: Pick<CameraOptions, 'position' | 'target'>): Camera;
  /** Match the drawing buffer to the canvas layout and current pixel ratio. */
  resize(): void;
  /** Start or replace the frame callback. Both arguments are in seconds. */
  loop(update?: (dt: number, time: number) => void): void;
  stop(): void;
  destroy(): void;
}

function hex(color: string | number): number {
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) return Number.parseInt(color.slice(1), 16);
  if (typeof color === 'number' && Number.isInteger(color) && color >= 0 && color <= 0xffffff) return color;
  return fail('createApp: expected a colour in #RRGGBB or 0xRRGGBB format');
}

function checkOptions(options: object, what: string): void {
  if (!options || typeof options !== 'object' || Array.isArray(options) || ArrayBuffer.isView(options)) {
    fail(`${what}: expected an options object`);
  }
}

function finite32(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(Math.fround(value));
}

function finite(v: Triple): boolean {
  return (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && finite32(v[0]) && finite32(v[1]) && finite32(v[2]);
}

function positiveSize(size: number | Triple): boolean {
  if (typeof size === 'number') return finite32(size) && Math.fround(size) > 0;
  if (!finite(size)) return false;
  // Stretch stores the largest side and the three ratios as separate float32 values.
  const min = Math.min(...size);
  return Math.fround(min) > 0 && Math.fround(min / Math.max(...size)) > 0;
}

function addBox(scene: Scene, options: AppBoxOptions): AppBox {
  checkOptions(options, 'box');
  const { color = 0xffffff, size = 1, position = [0, 0, 0] } = options;
  if (!finite(position)) fail('box: expected a finite position');
  if (!positiveSize(size)) {
    fail('box: side lengths must be positive');
  }
  const handle = scene.spawn('box', { scale: size, position, tint: rgbaFromHex(hex(color)) });
  let yaw = 0;
  return {
    handle,
    rotateY(radians) {
      if (!finite32(radians) || !finite32(yaw + radians)) fail('rotateY: expected finite radians and yaw');
      const next = yaw + radians;
      scene.setRotation(handle, 'y', next);
      yaw = next;
    },
    setPosition(x, y, z) { scene.setPosition(handle, x, y, z); },
    remove() { scene.despawn(handle); },
  };
}

/** Create one ready-to-draw scene with a shared box mesh and a camera looking at the origin. */
export async function createApp(target: string | HTMLCanvasElement, options: AppOptions = {}): Promise<App> {
  const canvas = typeof target === 'string'
    ? (typeof document === 'undefined' ? null : document.querySelector<HTMLCanvasElement>(target))
    : target;
  if (!canvas || typeof canvas.getContext !== 'function') return fail('createApp: expected a canvas or a selector matching a canvas');
  checkOptions(options, 'createApp');
  const { background, autoResize = true, ...settings } = options;
  if (typeof autoResize !== 'boolean') fail('createApp: autoResize must be a boolean');
  const clear = background === undefined ? undefined : hex(background);
  const engine = await createEngine(canvas, settings);
  const win = canvas.ownerDocument?.defaultView;
  let observer: ResizeObserver | undefined;
  const resize = (): void => {
    if (engine.destroyed) return;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!(width > 0 && height > 0)) return;
    const ratio = win?.devicePixelRatio ?? 1;
    engine.resize(width, height, ratio);
    // An unsized canvas takes its CSS dimensions from its pixel buffer. Keep
    // it at 1× when scaling that buffer would resize the element again.
    if (ratio !== 1 && (canvas.clientWidth !== width || canvas.clientHeight !== height)) engine.resize(width, height, 1);
  };
  function destroy(): void {
    observer?.disconnect();
    win?.removeEventListener('resize', resize);
    engine.destroy();
  }
  try {
    const scene = await engine.createScene({
      meshes: [buildMesh({ name: 'box', ...geometry.box() })],
      materials: [{ roughnessFactor: 0.4 }],
    }, { dynamicCapacity: 16, stretch: true, maxLights: 1 });
    if (clear !== undefined) fromHex(scene.clearColor, clear);
    const camera = engine.createCamera({ position: [3, 2, 4] });
    resize();
    if (autoResize) {
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(resize);
        observer.observe(canvas);
      }
      win?.addEventListener('resize', resize);
    }
    return {
      engine, scene, resize, destroy,
      box: (opts = {}) => addBox(scene, opts),
      sun(options: AppSunOptions = {}) {
        checkOptions(options, 'sun');
        const { direction = [-0.45, -1, -0.35], intensity = 3, color = 0xffffff } = options;
        if (!finite(direction) || !direction.some(v => Math.fround(v) !== 0)) fail('sun: expected a finite nonzero direction');
        if (!finite32(intensity) || intensity < 0) fail('sun: intensity must be finite and nonnegative');
        scene.setLight(0, { kind: 'directional', direction, intensity, color: rgbaFromHex(hex(color)) });
      },
      camera(options = {}) {
        checkOptions(options, 'camera');
        const { position, target } = options;
        if ((position !== undefined && !finite(position)) || (target !== undefined && !finite(target))) fail('camera: expected finite position and target');
        if (position) camera.position.set(position);
        if (target) camera.target.set(target);
        return camera;
      },
      loop(update) {
        if (update !== undefined && typeof update !== 'function') fail('loop: expected an update function');
        engine.start(scene, camera, update);
      },
      stop() { engine.stop(); },
    };
  } catch (error) {
    destroy();
    throw error;
  }
}
