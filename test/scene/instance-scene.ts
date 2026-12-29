// A real Scene in Node on the fake WebGPU of test/render/fakes.ts, for the tests of scene objects (instance.test.ts) and
// their allocation probe. Its canvas takes pointer listeners, and press() sends one DOM-like pointer event to them.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneOptions } from '../../src/engine.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { PointerInput } from '../../src/scene/instance-events.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { pickBox } from './pick-box.ts';

/** tri, quad, wedge: plain meshes; box: a pickable 2 m box; with `stretch`, sbox (pickable) and stri take a scale per axis. */
export function meshes(stretch: boolean): MeshDesc[] {
  const list: MeshDesc[] = [
    buildMesh({ name: 'tri', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }),
    buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] }),
    buildMesh({ name: 'wedge', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3, 0, 3, 1] }),
    { ...pickBox('box'), pick: true },
  ];
  if (stretch) {
    list.push({ ...pickBox('sbox'), pick: true, stretch: true });
    list.push({ ...buildMesh({ name: 'stri', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }), stretch: true });
  }
  return list;
}

export interface ObjectScene {
  engine: Engine;
  scene: Scene;
  /** Looks at the origin from (0, 0, 10). */
  camera: Camera;
  /** One engine frame: the flush (removals, attachment policies), the resolver, prepare and the fake submit. */
  frame(): void;
  /** One pointer event at CSS pixel (x, y) of the 64 × 48 canvas; the centre is (32, 24). */
  press(type: string, x?: number, y?: number, options?: { pointerId?: number; pointerType?: string; button?: number }): void;
  /** How the page shows the canvas: its rectangle, and the client position of canvas pixel (x, y). */
  show(width: number, height: number, client: (x: number, y: number) => [number, number]): void;
  /** Listeners on the canvas, by DOM type. */
  listeners: Map<string, ((e: PointerInput) => void)[]>;
  /** Waits until the pointer events' module, loaded by the first on(), listens to the canvas. */
  listening(): Promise<void>;
  close(): void;
}

let now = 0;

export async function objectScene(options: SceneOptions & { stretchMeshes?: boolean } = {}): Promise<ObjectScene> {
  const gpu = installFakeWebGpu();
  const listeners = new Map<string, ((e: PointerInput) => void)[]>();
  const shown = { width: 64, height: 48, client: (x: number, y: number): [number, number] => [x, y] };
  Object.assign(gpu.canvas, {
    addEventListener(type: string, fn: (e: PointerInput) => void) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type: string, fn: (e: PointerInput) => void) { listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: shown.width, height: shown.height }),
  });
  Object.defineProperties(gpu.canvas, { clientWidth: { value: 64, configurable: true }, clientHeight: { value: 48, configurable: true } });
  const { stretchMeshes, ...sceneOptions } = options;
  const engine = await createEngine(gpu.canvas, { backend: 'webgpu' });
  const scene = await engine.createScene({ meshes: meshes(stretchMeshes === true) }, sceneOptions);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 10, 0, 0, 0);
  return {
    engine, scene, camera, listeners,
    frame() { now += 16; engine.frame(scene, camera, now); },
    press(type, x = 32, y = 24, o = {}) {
      const [clientX, clientY] = shown.client(x, y);
      const e = { type, target: gpu.canvas, offsetX: x, offsetY: y, clientX, clientY, pointerId: o.pointerId ?? 1, pointerType: o.pointerType ?? 'mouse', button: o.button ?? (type === 'pointermove' ? -1 : 0) };
      for (const fn of listeners.get(type) ?? []) fn(e);
    },
    show(width, height, client) { Object.assign(shown, { width, height, client }); },
    async listening() {
      for (let i = 0; i < 200 && !(listeners.get('pointerdown')?.length); i++) await new Promise((r) => setTimeout(r, 5));
      if (!listeners.get('pointerdown')?.length) throw new Error('the pointer events did not start');
    },
    close() { engine.destroy(); gpu.restore(); },
  };
}
