/** Chrome's sampled JS heap estimates, including objects collected during the sample. */
export interface HeapProfileNode {
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number; readonly columnNumber: number };
  readonly selfSize: number;
  readonly children: readonly HeapProfileNode[];
}

const engineSource = /\/(?:src|shaders)\//;

export function summarizeHeapSamples(root: HeapProfileNode) {
  const engineStacks: { bytes: number; stack: string[] }[] = [];
  let engineBytes = 0, controlBytes = 0, otherBytes = 0;
  function visit(node: HeapProfileNode, parent: readonly string[], inEngine: boolean, inControl: boolean): void {
    const { callFrame: frame } = node;
    const source = frame.url.replace(/^https?:\/\/[^/]+\//, '/');
    const stack = [...parent, `${frame.functionName || '(anonymous)'} ${source}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`.trim()];
    const control = inControl || frame.functionName === 'zorzaAllocationSamplingControl';
    const engine = inEngine || engineSource.test(source);
    if (node.selfSize > 0) {
      if (control) controlBytes += node.selfSize;
      else if (engine) {
        engineBytes += node.selfSize;
        engineStacks.push({ bytes: node.selfSize, stack });
      } else otherBytes += node.selfSize;
    }
    for (const child of node.children) visit(child, stack, engine, control);
  }
  visit(root, [], false, false);
  return { engineBytes, controlBytes, otherBytes, engineStacks: engineStacks.sort((a, b) => b.bytes - a.bytes) };
}
