import type { Engine } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';

export const params = new URLSearchParams(location.search);
export const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
export const height = (width: number) => Math.round(width * 804 / 1920);
export const progress = (text: string) => { document.getElementById('status')!.textContent = text; };
export const bytes = ({ stats: s }: Engine) => s.targetBytes + s.bufferBytes + s.textureBytes;
export function plane(name: string, w: number, h: number, material = 0) {
  return buildMesh({ name, material, positions: [-w, -h, 0, w, -h, 0, w, h, 0, -w, h, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
}

export function destroy(engine: Engine, canvas: HTMLCanvasElement): void {
  engine.destroy();
  if (!engine.destroyed || bytes(engine) !== 0) throw new Error('Resource counters after teardown ' + bytes(engine));
  // These canvases are discarded. WebGL contexts otherwise remain available for reuse on their canvas.
  if (engine.backend === 'webgl2') canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
  canvas.remove();
}
