// The overlay's diagnostic views: a button per view that records the next frame and shows it as a heat map, with what
// it counts under it.
import { DIAGNOSTICS, type DiagnosticImage, type DiagnosticKind } from './diag-types.ts';
import type { Diagnostics, DiagnosticView } from './diagnostics.ts';

/** Blue to red over 0 to 1. */
const ramp = (t: number): [number, number, number] => [
  Math.round(255 * Math.min(1, Math.max(0, 2 * t - 0.5))),
  Math.round(255 * Math.max(0, 1 - Math.abs(2 * t - 1))),
  Math.round(255 * Math.min(1, Math.max(0, 1.5 - 2 * t))),
];

/**
 * RGBA pixels of a diagnostic picture, scaled to its largest value, which is returned. Where there is no value the
 * pixel is transparent; where `motion` has no history it is white.
 */
export function heatPixels(image: Pick<DiagnosticImage, 'values' | 'rejected'>): { pixels: Uint8ClampedArray<ArrayBuffer>; max: number } {
  const { values, rejected } = image, pixels = new Uint8ClampedArray(values.length * 4);
  let max = 0;
  for (const v of values) if (v > max) max = v;
  for (let p = 0; p < values.length; p++) {
    const v = values[p];
    if (rejected?.[p]) pixels.fill(255, p * 4, p * 4 + 4);
    else if (!Number.isNaN(v)) pixels.set([...ramp(max > 0 ? v / max : 0), 255], p * 4);
  }
  return { pixels, max };
}

/** Adds the buttons and the picture to `parent`. */
export function addDiagnosticPanel(parent: HTMLElement, diagnostics: Diagnostics): () => void {
  const doc = parent.ownerDocument;
  const canvas = doc.createElement('canvas'), text = doc.createElement('pre');
  canvas.setAttribute('style', 'display:block;width:100%;image-rendering:pixelated;background:#000');
  canvas.width = canvas.height = 0;
  text.setAttribute('style', 'white-space:pre-wrap;max-width:480px');
  let open: DiagnosticView | null = null, live = true;

  const show = ([image]: DiagnosticImage[]): void => {
    const { pixels, max } = heatPixels(image);
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d')?.putImageData(new ImageData(pixels, image.width, image.height), 0, 0);
    const lines = [`${image.kind}, view ${image.view}: blue 0 to red ${Number(max.toFixed(3))} ${image.unit}`, image.counts];
    if (image.history) lines.push(`history: ${image.history.reset ? `reset (${image.history.reason})` : 'kept'}; white pixels have none`);
    for (const p of image.pipelines ?? []) lines.push(`${p.value}  ${p.label}`);
    for (const why of image.unavailable) lines.push(`unavailable: ${why}`);
    text.textContent = lines.join('\n');
  };

  for (const kind of Object.keys(DIAGNOSTICS) as DiagnosticKind[]) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = kind;
    button.addEventListener('click', () => {
      text.textContent = `${kind}: compiling, then the next frame`;
      diagnostics.open(kind).then(async (view) => {
        if (!live) { view.close(); return; }
        open?.close();
        open = view;
        show(await view.next());
      }).catch((error: unknown) => { text.textContent = error instanceof Error ? error.message : String(error); });
    });
    parent.appendChild(button);
  }
  parent.append(canvas, text);
  return () => {
    live = false;
    open?.close();
    open = null;
  };
}
