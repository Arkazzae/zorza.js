// The overlay, loaded on its own by openOverlay. Plain DOM and one 2D canvas; it reads a trace and writes nothing to it
// but `paused`.
import { addDiagnosticPanel } from './diag-panel.ts';
import type { Diagnostics } from './diagnostics.ts';
import type { FrameDebugger } from './frame-debugger.ts';
import { addFramePanel } from './frame-panel.ts';
import { findSpike, nearbyOrdinary, statistics, type Summary } from './statistics.ts';
import { TRACE_MARKS, type Trace, type TraceFrame, type TraceMark } from './trace.ts';

/** Options of `openOverlay`. */
export interface OverlayOptions {
  /** Where the panel goes. @default document.body */
  parent?: HTMLElement;
  /** Frame budget in milliseconds for the missed count and the track scale; 17 leaves room for the jitter of 60 Hz callbacks. @default 17 */
  budgetMs?: number;
  /** A row that costs more pauses the trace. `Infinity` never pauses. @default 1.5 × budgetMs */
  spikeMs?: number;
  /** Redraw period in milliseconds. @default 250 */
  refreshMs?: number;
  /** A frame debugger of the same engine: adds buttons that record a frame and step through its passes and draws. */
  frames?: FrameDebugger;
  /** The diagnostic views of the same engine: adds a button per view that shows the next frame as a heat map. */
  diagnostics?: Diagnostics;
}

/** The open overlay. */
export interface Overlay {
  readonly element: HTMLElement;
  /** Row the panel compares, or -1. */
  readonly selected: number;
  /** Looks for a spike and redraws now. */
  refresh(): void;
  /** Stops adding frames and compares the row at `index`. */
  pause(index?: number): void;
  resume(): void;
  /** Removes the panel and lets the trace record. A second call does nothing. */
  destroy(): void;
}

const WIDTH = 480, TRACK = 36, MARKS = 20;
const COLOURS: Record<TraceMark, string> = {
  cut: '#ffffff', resolution: '#e8c547', queuePressure: '#ff6b5e', compilation: '#d17bff', upload: '#5ec8ff', historyReset: '#8fdf7a',
};

const ms = (v: number | null | undefined): string => (v === null || v === undefined ? 'missing' : v.toFixed(2));

type Read = [string, (f: TraceFrame) => string];

/** The comparison of two rows, one series a line, nothing summed. */
export function compareText(spike: TraceFrame, ordinary: TraceFrame | null): string {
  const rows: Read[] = [
    ['frame', f => String(f.frame)], ['view', f => String(f.view)], ['interval', f => ms(f.intervalMs)], ['caller', f => ms(f.callerMs)],
    ...(Object.keys(spike.cpuMs) as (keyof TraceFrame['cpuMs'])[]).map((k): Read => ['cpu ' + k, f => ms(f.cpuMs[k])]),
    ['gpu span', f => ms(f.gpuMs)],
    ...Object.keys({ ...spike.spans, ...ordinary?.spans }).map((k): Read => ['span ' + k, f => ms(f.spans[k])]),
    ['draw calls', f => String(f.drawCalls)], ['marks', f => f.marks.join(' ') || '-'],
  ];
  const lines = [''.padEnd(16) + 'selected'.padStart(14) + 'ordinary'.padStart(14)];
  for (const [name, read] of rows) lines.push(name.padEnd(16) + read(spike).padStart(14) + (ordinary ? read(ordinary) : 'none').padStart(14));
  return lines.join('\n');
}

/** Shows `trace` in a panel. */
export function openOverlay(trace: Trace, options: OverlayOptions = {}): Overlay {
  const parent = options.parent ?? document.body, doc = parent.ownerDocument;
  const budget = options.budgetMs ?? 17, spike = options.spikeMs ?? budget * 1.5;
  const element = doc.createElement('div'), button = doc.createElement('button');
  const summary = doc.createElement('pre'), canvas = doc.createElement('canvas'), detail = doc.createElement('pre');
  element.setAttribute('style', 'position:fixed;right:8px;bottom:8px;z-index:2147483647;max-width:calc(100% - 16px);'
    + 'max-height:80%;overflow:auto;padding:8px;background:#10161cee;color:#e6ecf0;font:11px/1.4 ui-monospace,monospace');
  canvas.setAttribute('style', 'display:block;width:100%');
  canvas.width = WIDTH;
  button.type = 'button';
  element.append(button, summary, canvas, detail);
  if (options.frames) addFramePanel(element, options.frames);
  const closeViews = options.diagnostics ? addDiagnosticPanel(element, options.diagnostics) : null;
  parent.appendChild(element);

  let selected = -1, open = true, checked = 0;

  const draw = (rows: readonly TraceFrame[]): void => {
    const tracks: [string, (f: TraceFrame) => number | null][] = [
      ['interval', f => f.intervalMs], ['caller', f => f.callerMs], ['cpu', f => f.cpuMs.total], ['gpu', f => f.gpuMs],
      ...[...new Set(rows.flatMap(f => Object.keys(f.spans)))]
        .map((n): [string, (f: TraceFrame) => number | null] => [n, f => f.spans[n] ?? null]),
    ];
    canvas.height = MARKS + tracks.length * TRACK;
    const g = canvas.getContext('2d');
    if (!g) return;
    const step = WIDTH / trace.capacity, bar = Math.max(1, step - 0.5);
    rows.forEach((f, i) => {
      const x = i * step;
      if (i === selected) { g.fillStyle = '#ffffff33'; g.fillRect(x, 0, bar, canvas.height); }
      for (const mark of f.marks) { g.fillStyle = COLOURS[mark]; g.fillRect(x, TRACE_MARKS.indexOf(mark) * 3, bar, 3); }
      tracks.forEach(([, read], t) => {
        const value = read(f), base = MARKS + (t + 1) * TRACK - 2;
        // A grey tick below the baseline: not measured, which a flat bar would not tell apart from free.
        if (value === null) { g.fillStyle = '#55606b'; g.fillRect(x, base, bar, 2); return; }
        // Twice the budget fills a track below its name.
        const h = Math.max(1, Math.min(1, value / (2 * budget)) * (TRACK - 14));
        g.fillStyle = value > budget ? '#ff8a65' : '#8fdfc5';
        g.fillRect(x, base - h, bar, h);
      });
    });
    g.font = '10px monospace';
    g.fillStyle = '#e6ecf0';
    tracks.forEach(([name], t) => g.fillText(name, 2, MARKS + t * TRACK + 10));
  };

  const show = (): void => {
    const rows = trace.frames();
    const stats = statistics(rows, budget);
    const line = (name: string, s: Summary): string =>
      `${name.padEnd(9)}p50 ${ms(s.p50)}  p95 ${ms(s.p95)}  p99 ${ms(s.p99)}  worst ${ms(s.worst)}  missed ${s.missed ?? '-'}/${s.count}`;
    summary.textContent = [line('interval', stats.interval), line('caller', stats.caller), line('cpu', stats.cpu.total), line('gpu', stats.gpu)].join('\n');
    button.textContent = trace.paused ? 'Resume' : 'Pause';
    const chosen = rows[selected];
    const other = chosen ? nearbyOrdinary(rows, selected, budget) : -1;
    detail.textContent = chosen ? compareText(chosen, other < 0 ? null : rows[other]) : '';
    draw(rows);
  };

  const overlay: Overlay = {
    element,
    get selected() { return selected; },
    refresh() {
      if (!open) return;
      if (!trace.paused && spike < Infinity) {
        const rows = trace.frames();
        // Only rows since the last look, so resuming does not stop on the same spike again.
        const from = rows.findIndex(f => f.frame > checked);
        const hit = from < 0 ? -1 : findSpike(rows, spike, from);
        if (hit >= 0) { trace.paused = true; selected = hit; }
        if (rows.length) checked = rows[rows.length - 1].frame;
      }
      show();
    },
    pause(index = trace.length - 1) {
      trace.paused = true;
      selected = index;
      show();
    },
    resume() {
      trace.paused = false;
      selected = -1;
      show();
    },
    destroy() {
      if (!open) return;
      open = false;
      clearInterval(timer);
      closeViews?.();
      trace.paused = false;
      element.remove();
    },
  };
  button.addEventListener('click', () => (trace.paused ? overlay.resume() : overlay.pause()));
  canvas.addEventListener('click', (event) => {
    const box = canvas.getBoundingClientRect();
    const index = Math.floor((event.clientX - box.left) / box.width * trace.capacity);
    if (index >= 0 && index < trace.length) overlay.pause(index);
  });
  trace.instrumentation.add('overlay');
  const timer = setInterval(() => overlay.refresh(), options.refreshMs ?? 250);
  overlay.refresh();
  return overlay;
}
