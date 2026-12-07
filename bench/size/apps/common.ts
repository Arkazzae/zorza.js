// What every minimal app reports to tools/size.ts: frames drawn, the backend it really runs on, and an error.
export interface SizeState { frames: number; backend: string; error: string | null }

export const state: SizeState = ((globalThis as { __size?: SizeState }).__size = { frames: 0, backend: '', error: null });

/** The backend the page asks for (?backend=webgl2, else WebGPU). */
export const wanted: 'webgpu' | 'webgl2' = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

export function fail(e: unknown): void {
  state.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
}

/** The scene every app draws: a metallic ball over a matte floor, lit by a shadowing sun and a sky/ground ambient. */
export const SCENE = {
  ball: { radius: 1, y: 1, color: [0.9, 0.6, 0.3] as const, roughness: 0.35, metallic: 1 },
  floor: { half: 8, color: [0.6, 0.6, 0.6] as const, roughness: 0.8 },
  sun: { direction: [-0.5, -1, -0.3] as const, intensity: 3 },
  ambient: { sky: [0.6, 0.7, 0.9] as const, ground: [0.3, 0.25, 0.2] as const, intensity: 0.6 },
  eye: [3, 2.5, 5] as const, target: [0, 0.8, 0] as const, fovY: 50,
};
