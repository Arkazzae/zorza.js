import type { HeapProfiler, Runtime } from 'node:inspector';

const root = new URL('../../', import.meta.url).href;
// What the protocol sends and Node's typings leave out: node ids, and the samples that name them.
type ProfileNode = HeapProfiler.SamplingHeapProfileNode & { readonly id: number };
type Samples = { readonly samples: readonly { readonly size: number; readonly nodeId: number }[] };

function where(frame: Runtime.CallFrame): string {
  const name = frame.functionName || '(anonymous)';
  if (!frame.url) return `${name} (native)`;
  const file = frame.url.startsWith(root) ? frame.url.slice(root.length) : frame.url;
  return `${name} ${file}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
}

/**
 * Where a sampling heap profile's bytes were allocated within the frames `inside` selects (a frame it selects and all
 * it called): a line for each allocating stack, largest first, naming the function that was running, its caller, how
 * many samples it took and the largest. The profiler records functions, not lines: each is named with the line it
 * starts on, and optimised code under the function it was inlined into, which may also fold several objects into one
 * allocation. Sampled every byte, each allocation is a sample of its own size: a steady run of small ones points at a
 * value boxed or built on every call, a few large ones of odd sizes at V8's own work (code compiled or installed,
 * feedback allocated) charged to whichever function was running. Empty when nothing was allocated there.
 */
export function sampledSites(
  profile: HeapProfiler.SamplingHeapProfile, inside: (frame: Runtime.CallFrame) => boolean, limit = 6,
): string {
  const objects = new Map<number, { count: number; largest: number }>();
  for (const { nodeId, size } of (profile as HeapProfiler.SamplingHeapProfile & Samples).samples) {
    const seen = objects.get(nodeId);
    if (!seen) objects.set(nodeId, { count: 1, largest: size });
    else { seen.count++; seen.largest = Math.max(seen.largest, size); }
  }
  const sites: { node: ProfileNode; caller: Runtime.CallFrame | null }[] = [];
  const walk = (node: ProfileNode, caller: Runtime.CallFrame | null, active: boolean): void => {
    const here = active || inside(node.callFrame);
    if (here && node.selfSize > 0) sites.push({ node, caller });
    for (const child of node.children) walk(child as ProfileNode, node.callFrame, here);
  };
  walk(profile.head as ProfileNode, null, false);
  sites.sort((a, b) => b.node.selfSize - a.node.selfSize);
  const lines = sites.slice(0, limit).map(({ node, caller }) => {
    const { count, largest } = objects.get(node.id) ?? { count: 0, largest: 0 };
    const from = caller ? `, called from ${where(caller)}` : '';
    return `\n  ${node.selfSize} B in ${count} sample(s), largest ${largest} B: ${where(node.callFrame)}${from}`;
  });
  const rest = sites.slice(limit);
  const more = rest.reduce((sum, site) => sum + site.node.selfSize, 0);
  if (rest.length) lines.push(`\n  and ${more} B at ${rest.length} more stack(s)`);
  return lines.length ? `, by the function running (at the line it starts on):${lines.join('')}` : '';
}
