import type { LoadedScene } from './load-scene.ts';
import type { CameraPose } from './types.ts';

export const GLASS_COUNTS = [1, 64] as const;
export const GLASS_MATERIAL_MODES = ['glass', 'opaque'] as const;

export const GLASS_SCENE: LoadedScene = {
  fovY: (50 * Math.PI) / 180, near: 0.1, far: 100,
  lights: [
    { light: { color: [1, 0.94, 0.88], intensity: 165, range: 40 }, position: [-4, 8, 5] },
    { light: { color: [0.86, 0.93, 1], intensity: 140, range: 40 }, position: [4, 6, 5] },
  ],
};

/** A short lateral dolly keeps all 64 placements in view at both benchmark aspects. */
export function glassCamera(frame: number, out: CameraPose): void {
  const x = Math.sin(frame / 180) * 0.55;
  out.eye[0] = x; out.eye[1] = 5.3; out.eye[2] = 14.5;
  out.target[0] = x * 0.3; out.target[1] = 5.3; out.target[2] = 0;
}

export function glassAssetName(params: URLSearchParams): string {
  const count = params.get('count') ?? '64';
  const glass = params.get('glass') ?? '1';
  if (count !== '1' && count !== '64') throw new Error('glass count expects 1 or 64');
  if (glass !== '0' && glass !== '1') throw new Error('glass expects 0 or 1');
  return `${glass === '0' ? 'opaque' : 'glass'}-${count}`;
}
