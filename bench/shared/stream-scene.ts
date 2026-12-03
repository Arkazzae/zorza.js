import type { LoadedScene } from './load-scene.ts';
import type { CameraPose } from './types.ts';

export const STREAM_TILE_COUNT = 16;
export const STREAM_TILE_LENGTH = 16;
export const STREAM_TILE_FRAMES = 24;
export const STREAM_SHOT = 16;
export const streamTileName = (tile: number): string => `tile-${String(tile).padStart(2, '0')}`;

export const STREAM_SCENE: LoadedScene = {
  fovY: (50 * Math.PI) / 180, near: 0.1, far: 80, lights: [],
};

export function streamTileAt(frame: number): number {
  return Math.min(STREAM_TILE_COUNT - 1, Math.floor(frame / STREAM_TILE_FRAMES));
}

export function streamCamera(frame: number, out: CameraPose): void {
  const end = STREAM_TILE_COUNT * STREAM_TILE_FRAMES - 1;
  const z = (Math.min(frame, end) / STREAM_TILE_FRAMES) * STREAM_TILE_LENGTH;
  const x = 1.65 * Math.sin(z * 0.09);
  out.eye[0] = x; out.eye[1] = 9; out.eye[2] = z;
  out.target[0] = x * 0.3; out.target[1] = 0; out.target[2] = z + 6;
}
