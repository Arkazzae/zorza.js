import { createEngine } from '../../src/engine.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';
import { panel } from './shared.ts';

// A thin emissive layer puts all of its light on one march row. A black wall begins just below the depth texel that
// the row should select. Picking the depth texel below that one cuts off the only ray that can see the layer.
export async function silhouettes(backend: 'webgpu' | 'webgl2'): Promise<void> {
  for (const [tier, height, renderHeight, divisor] of [['medium', 90, 90, 2], ['medium', 91, 91, 2],
    ['low', 108, 92, 4], ['low', 107, 91, 4]] as const) {
    const width = 160;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    document.body.append(canvas);
    const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
    try {
      Object.assign(engine.post, { directOutput: false, toneMapper: 'none', dither: 0, sharpen: 0 });
      const rows = Math.ceil(renderHeight / divisor), centre = (Math.floor(rows / 2) + 0.5) / rows;
      const wallEdge = Math.ceil(centre * renderHeight);
      const top = 1 - 2 * wallEdge / renderHeight;
      const scene = await engine.createScene({
        materials: [{ unlit: true, baseColorFactor: [0, 0, 0, 1] }],
        meshes: [panel('wall', 4, (top + 2) / 2)],
        statics: [{ mesh: 0, position: [0, (top - 2) / 2, 1] }],
      }, { volumes: [{
        position: [0, 1 - 2 * centre, -1], halfSize: [4, 0.8 / rows, 0.75], size: { width: 4, height: 4, depth: 4 },
        density: new Uint8Array(64).fill(255), medium: { scattering: [0, 0, 0], extinction: 0, emission: [0, 1, 0] },
      }] });
      scene.clearColor.fill(0);
      const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20,
        position: [0, 0, 5], target: [0, 0, 0] });
      engine.frame(scene, camera, 0);
      await new Promise(resolve => setTimeout(resolve, 70));
      engine.frame(scene, camera, 17);
      const image = readCanvas(canvas);
      const edge = Math.ceil(wallEdge * height / renderHeight);
      // A low-tier output enlarges the render rectangle with a bilinear tap. The last sky texel contributes up to
      // half a source pixel past the edge. At full scale it contributes only to its own output row.
      const lastSkyRow = Math.ceil((wallEdge + 0.5) * height / renderHeight - 0.5) - 1;
      const column = Math.floor(width / 2);
      const green = (row: number): number => image[(row * width + column) * 4 + 1];
      let peak = 0, lastLit = 0;
      for (let y = edge - 2 * divisor; y < edge + 2 * divisor; y++) {
        const level = green(y);
        if (level > 30) lastLit = y;
        peak = Math.max(peak, level);
      }
      const { gpuErrors, lateCompiles, renderHeight: actualHeight } = engine.stats;
      check(`fog silhouette at ${renderHeight} rendered rows and divisor ${divisor}`, actualHeight === renderHeight
        && peak > 70 && lastLit === lastSkyRow && gpuErrors === 0 && lateCompiles === 0,
      { edge, lastSkyRow, lastLit, peak, actualHeight, gpuErrors, lateCompiles });
    } finally { engine.destroy(); canvas.remove(); }
  }
}
