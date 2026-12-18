// The page bench/load-glb/chrome.ts opens, once per measurement, in a fresh browser context.
//   ?mode=worker   loadGlb(file) as a game writes it (its own module worker), then pack.content()
//   ?mode=inline   loadGlb(file, { worker: false }): packing on the calling thread, then pack.content()
//   ?mode=chunks   only the lazy code the worker path loads on the page's thread (the pool's module and what it imports)
//   ?mode=open     openPack of the same file packed beforehand (<file>.bin), then pack.content()
// &file= the .glb, &compress=bc for compress: ['bc']. A 1 ms timer watches the main thread; each gap is kept with its
// start and end, and a phase's stall is its longest gap that overlaps it (Chrome clamps such timers to about 4 ms, so a
// gap under 5 ms means no stall). window.__done gives the result.
import { openPack } from '../../src/asset/pack-reader.ts';
import { loadGlb } from '../../src/pack/load-glb.ts';

const q = new URLSearchParams(location.search);
const mode = q.get('mode') ?? 'worker', file = q.get('file') ?? 'room.glb', compress = q.get('compress');
const pack = compress ? { compress: [compress as 'bc'] } : {};

interface Result { total: number; phases: Record<string, { ms: number; stall: number }>; toc: string }

async function main(): Promise<Result> {
  await new Promise((r) => setTimeout(r, 100));
  if (mode === 'worker') console.warn = (...args) => { throw new Error(args.join(' ')); };
  const gaps: [number, number][] = [];
  let last = performance.now();
  const timer = setInterval(() => { const t = performance.now(); gaps.push([last, t]); last = t; }, 1);
  const marks: [string, number, number][] = [];
  const phase = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const value = await run();
    marks.push([name, t0, performance.now()]);
    return value;
  };
  const t0 = performance.now();
  let toc = '';
  if (mode === 'chunks') {
    await phase('chunks', () => import('../../src/pack/workers.ts'));
  } else if (mode === 'open') {
    const bytes = new Uint8Array(await (await fetch(`${file}.bin`)).arrayBuffer());
    const opened = await phase('open', () => openPack(bytes));
    await phase('content', () => opened.content());
    toc = JSON.stringify(opened.toc);
  } else {
    const model = await phase('load', () => loadGlb(file, { worker: mode === 'inline' ? false : undefined, pack }));
    await phase('content', () => model.pack.content());
    toc = JSON.stringify(model.pack.toc);
  }
  const total = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 20));
  clearInterval(timer);
  const phases: Result['phases'] = {};
  for (const [name, a, b] of [...marks, ['all', t0, t0 + total] as [string, number, number]]) {
    let stall = 0;
    for (const [s, e] of gaps) if (e > a && s < b) stall = Math.max(stall, e - s);
    phases[name] = { ms: b - a, stall };
  }
  return { total, phases, toc };
}
(window as unknown as { __done: Promise<unknown> }).__done = main();
