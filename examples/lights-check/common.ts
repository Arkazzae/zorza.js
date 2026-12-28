// What the checks of this page share: a floor seen straight down by an orthographic camera, drawn with no tone curve, no
// dither and no environment, so a pixel's linear radiance is its sRGB decode.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { readCanvas } from '../lifecycle/harness.ts';

export const SIZE = 256;
/** The floor's extent the view covers, in metres: pixel (0, 0) is at x = z = -VIEW / 2. */
export const VIEW = 4;
export const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** The world x (or z) of pixel column (or row) p's centre. */
export const world = (p: number): number => ((p + 0.5) / SIZE - 0.5) * VIEW;

export const floorMesh = buildMesh({ name: 'floor', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });

export const WHITE: MaterialDesc = { name: 'white', color: [0.8, 0.8, 0.8], roughness: 1, metallic: 0 };

export function floorContent(lights: LightDesc[], material: MaterialDesc = WHITE, extra: Partial<SceneContent> = {}): SceneContent {
  return { meshes: [floorMesh], materials: [material], statics: [{ mesh: 0, position: [0, 0, 0] }], lights, ...extra };
}

export interface Shot {
  readonly pixels: Uint8ClampedArray;
  /** Linear red, green and blue at pixel (x, y). */
  at(x: number, y: number): [number, number, number];
  late: number;
  errors: number;
}

const decode = (v: number): number => v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;

export function shotOf(pixels: Uint8ClampedArray, late: number, errors: number): Shot {
  return {
    pixels, late, errors,
    at: (x, y) => { const i = (y * SIZE + x) * 4; return [decode(pixels[i]), decode(pixels[i + 1]), decode(pixels[i + 2])]; },
  };
}

/** The pictures of every case on one canvas, the first of the page (tools/shot.ts takes it), to look at afterwards. */
const COLUMNS = 8, ROWS = 5;
const sheet = document.createElement('canvas');
sheet.width = COLUMNS * SIZE; sheet.height = ROWS * SIZE;
sheet.style.cssText = `width:${COLUMNS * SIZE / 2}px;height:${ROWS * SIZE / 2}px`;
document.body.prepend(sheet);
let shown = 0;

function show(name: string, source: HTMLCanvasElement): void {
  const ctx = sheet.getContext('2d')!;
  const x = (shown % COLUMNS) * SIZE, y = Math.floor(shown / COLUMNS) * SIZE;
  shown++;
  ctx.drawImage(source, x, y);
  ctx.strokeStyle = '#444';
  ctx.strokeRect(x + 0.5, y + 0.5, SIZE - 1, SIZE - 1);
  ctx.fillStyle = '#ff0';
  ctx.font = '14px monospace';
  ctx.fillText(name, x + 6, y + 16);
}

export async function render(
  name: string, content: SceneContent, options: SceneOptions = {}, live?: (scene: Scene, engine: Engine) => void,
  /** A perspective view of the origin from here, in place of the one straight down. */
  eye?: readonly [number, number, number],
): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE; canvas.height = SIZE;
  canvas.style.cssText = 'position:absolute;left:-4000px';
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', maxDpr: 1, fixedDt: 1 / 60, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    engine.post.toneMapper = "none";
    const scene = await engine.createScene(content, { mergeStatics: false, ...options });
    scene.envIntensity = 0;
    scene.clearColor.set([0, 0, 0]);
    const camera = engine.createCamera(eye === undefined ? { projection: 'orthographic', height: VIEW, up: [0, 0, -1] } : {});
    lookAt(camera, ...(eye ?? [0, 5, 0] as const), 0, 0, 0);
    let t = 0;
    const draw = (): void => { engine.frame(scene, camera, t += 16); };
    draw(); draw();
    if (live !== undefined) { live(scene, engine); draw(); draw(); }
    draw();
    const pixels = readCanvas(canvas);
    show(name, canvas);
    await new Promise(resolve => setTimeout(resolve, 60));
    draw();
    await new Promise(resolve => setTimeout(resolve, 60));
    const shot = shotOf(pixels, engine.stats.lateCompiles, engine.stats.gpuErrors);
    scene.destroy();
    return shot;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** The message createScene or a factory fails with, or null. */
export async function refusal(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
