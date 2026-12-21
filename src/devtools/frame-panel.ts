// The overlay's browser of a recorded frame: a button that records the next frame, two pairs of buttons that step
// through passes and draws, and one block of text. Everything it shows is read from the plain record.
import type { FrameDebugger } from './frame-debugger.ts';
import type { FrameAttachment, FrameDraw, FrameRecording, FrameResource } from './frame-record.ts';

const resource = (r: FrameResource): string => [
  r.binding === undefined ? '' : `${r.binding}:`, r.kind, r.label || '(no label)', r.format ?? '',
  r.width === undefined ? '' : `${r.width}x${r.height}`, (r.samples ?? 1) > 1 ? `${r.samples}x MSAA` : '',
  r.bytes === undefined ? '' : `${r.bytes} B`, r.unavailable === undefined ? '' : `(unavailable: ${r.unavailable})`,
].filter(Boolean).join(' ');

const output = (a: FrameAttachment): string =>
  `  ${a.slot.padEnd(7)}${resource(a)}${a.loadOp === undefined ? '' : ` ${a.loadOp}/${a.storeOp}`}${a.resolve ? ` -> ${resource(a.resolve)}` : ''}`;

const count = (v: number | null): string => (v === null ? 'unknown' : String(v));

function drawLines(d: FrameDraw): string[] {
  const o = d.object;
  const lines = [
    `draw ${d.index}: ${d.call}, ${d.vertexCount === null ? `${count(d.indexCount)} indices` : `${d.vertexCount} vertices`}, `
      + `${count(d.instanceCount)} instances from ${count(d.firstInstance)} (${d.bundle === null ? d.source : `${d.source} ${d.bundle}`})`,
    `not batched with the draw before: ${d.batchBreak ?? 'first draw'}`,
    o === null ? 'object   unknown' : `object   ${o.mesh ?? 'unknown mesh'}${o.submesh === null ? '' : ` submesh ${o.submesh}`}`
      + `${o.static === null ? '' : o.static ? ' static' : ' instanced'}${o.slots === null ? '' : ` slots ${o.slots.join(',')}`}`,
    `material ${o === null || o.materials.length === 0 ? 'unknown' : o.materials.join(' or ')}`,
    `pipeline ${d.pipeline.label ?? 'unknown'}: ${d.pipeline.features === null ? 'features unknown' : d.pipeline.features.join(', ') || 'no features'}`,
    `vertex   ${d.vertexBuffers.join(', ') || '-'}`, `index    ${d.indexBuffer ?? '-'}`,
  ];
  for (const b of d.bindings) {
    lines.push(`group ${b.group} ${b.label}`.trimEnd() + (b.unavailable === undefined ? '' : ` (unavailable: ${b.unavailable})`));
    for (const e of b.entries ?? []) lines.push(`  ${resource(e)}`);
  }
  for (const why of d.unavailable) lines.push(`unavailable: ${why}`);
  return lines;
}

/** One pass of a recorded frame, and one of its draws, as text. */
export function frameText(r: FrameRecording, pass: number, draw: number): string {
  const t = r.totals;
  const lines = [
    `${r.backend} frame ${r.frame}: ${t.passes} passes, ${t.draws} draws, ${t.sceneDraws} scene draws`
      + `${t.engineDrawCalls === null ? '' : ` (engine: ${t.engineDrawCalls})`}${t.complete ? '' : ', incomplete'}`,
  ];
  for (const why of r.unavailable) lines.push(`unavailable: ${why}`);
  const p = r.passes[pass];
  if (p === undefined) return lines.join('\n');
  lines.push('', `pass ${p.index + 1}/${r.passes.length}: ${p.label || '(no label)'} (${p.type}${p.main ? ', main' : ''}), view ${p.view}, ${p.draws.length} draws`);
  for (const a of p.color) lines.push(output(a));
  if (p.depth !== null) lines.push(output(p.depth));
  for (const operation of p.operations) lines.push(`  ${operation}`);
  for (const why of p.unavailable) lines.push(`unavailable: ${why}`);
  const d = p.draws[draw];
  if (d !== undefined) lines.push('', ...drawLines(d));
  return lines.join('\n');
}

/** Adds the browser to `parent`. */
export function addFramePanel(parent: HTMLElement, frames: FrameDebugger): void {
  const doc = parent.ownerDocument;
  const text = doc.createElement('pre');
  let recording: FrameRecording | null = null, pass = 0, draw = 0;
  const show = (): void => { if (recording !== null) text.textContent = frameText(recording, pass, draw); };
  const button = (name: string, press: () => void): HTMLButtonElement => {
    const out = doc.createElement('button');
    out.type = 'button';
    out.textContent = name;
    out.addEventListener('click', press);
    return out;
  };
  const step = (passes: number, draws: number): void => {
    if (recording === null) return;
    const last = (n: number, of: number): number => Math.max(0, Math.min(n, of - 1));
    pass = last(pass + passes, recording.passes.length);
    draw = passes === 0 ? last(draw + draws, recording.passes[pass]?.draws.length ?? 0) : 0;
    show();
  };
  const record = button('Record frame', () => {
    text.textContent = 'waiting for the next frame';
    frames.next().then(
      (capture) => {
        recording = capture.recording;
        // The first pass of the scene, which is what is looked for.
        pass = Math.max(0, recording.passes.findIndex(p => p.main));
        draw = 0;
        show();
      },
      (error: unknown) => { text.textContent = error instanceof Error ? error.message : String(error); },
    );
  });
  parent.append(record, button('Pass -', () => step(-1, 0)), button('Pass +', () => step(1, 0)),
    button('Draw -', () => step(0, -1)), button('Draw +', () => step(0, 1)), text);
}
