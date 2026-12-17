// The rail under motion that the rail gate (history.ts, frames 5–9 after a cut) does not see: rails settled for 64
// frames, then (reveal) an occluder over them leaves in one frame, (cross) it crosses them at 0.3, 1 and 3 output pixels
// a frame, or (pan) the source camera pans at 0.1, 0.3 and 0.6. Each sequence starts from a cut, so frame f has the same
// jitter in every one, and neutral (nothing over the rails, nothing moving) is the reference at the same phase.
// harness.stats.motion[mode][stimulus] holds the green channel of the rail row (h / 4) from frame SETTLE − 1 on,
// gzip, base64, read offline against another commit's. It only measures: its one check is that the sequences ran
// without GPU errors (docs/development/temporal-0.7.2.md, checking portal trails, has the command).
import { lookAt } from '../../src/engine.ts';
import { check, harness } from '../lifecycle/harness.ts';
import type { Mode, open as Open } from './history.ts';
import { destroy, height, progress } from './shared.ts';

const SETTLE = 64;
type Stimulus = { name: string; frames: number; occluder?: number; pan?: number };
const stimuli: Stimulus[] = [
  { name: 'neutral', frames: 31 },
  { name: 'reveal', frames: 11, occluder: 0 },
  ...[0.3, 1, 3].map(v => ({ name: 'cross' + v, frames: 31, occluder: v })),
  ...[0.1, 0.3, 0.6].map(v => ({ name: 'pan' + v, frames: 13, pan: v })),
];

async function encode(pixels: Uint8Array<ArrayBuffer>): Promise<string> {
  const stream = new Blob([pixels]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 65536) binary += String.fromCharCode(...bytes.subarray(i, i + 65536));
  return btoa(binary);
}

/** `open` and `sky` are history.ts's, passed in so this module does not import it back. */
export async function motion(width: number, mode: Mode, output: CanvasRenderingContext2D, open: typeof Open, sky: number): Promise<void> {
  progress(width + ' · ' + mode + ' · motion');
  const h = height(width), half = 4 * h / width, row = Math.floor(h / 4), pixel = 8 / width;
  // The occluder (the mover plane, 0.64 by 0.8 units) centred on the rail row, from x = −1.
  const y = half - (row + 0.5) * 2 * half / h, x0 = -1;
  const layer = await open(width, mode, 'both');
  const out: Record<string, { first: number; x0: number; halfWidth: number; speed: number; rows: string[] }> = {};
  let errors = 0, late = 0;
  try {
    const { scene, views, engine, other } = layer;
    const occluder = scene.spawn(1, { visibility: sky });
    scene.setPosition(occluder, 100, y, 0.5);
    layer.step(0);
    for (const s of stimuli) {
      const rows: string[] = [];
      views!.cut(0); views!.cut(1);
      for (let f = 0; f < SETTLE + s.frames; f++) {
        await new Promise(requestAnimationFrame);
        const t = Math.max(0, f - SETTLE);
        const gone = s.occluder === undefined || (s.name === 'reveal' && f >= SETTLE);
        scene.setPosition(occluder, gone ? 100 : x0 + t * s.occluder! * pixel, y, 0.5);
        const at = (s.pan ?? 0) * t * pixel;
        lookAt(other, at, 0, 3, at, 0, 0);
        layer.step(f);
        errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
        if (f >= SETTLE - 1) {
          output.drawImage(layer.canvas, 0, 0);
          const line = output.getImageData(0, row, width, 1).data, green = new Uint8Array(width);
          for (let p = 0; p < width; p++) green[p] = line[p * 4 + 1];
          rows.push(await encode(green));
        }
      }
      out[s.name] = { first: SETTLE - 1, x0, halfWidth: 0.32, speed: s.occluder ?? s.pan ?? 0, rows };
    }
    lookAt(other, 0, 0, 3, 0, 0, 0);
  } finally { layer.gpu.close(); destroy(layer.engine, layer.canvas); }
  const all = (harness.stats.motion ??= {}) as Record<string, unknown>;
  all[mode] = out;
  check(mode + ' motion sequences', errors === 0 && late === 0 && Object.keys(out).length === stimuli.length, { errors, late, width });
}
