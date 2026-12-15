// The same error can reach the console, the page's message list and a counter.
// Keep distinct messages and the largest count, including repeated messages in one list.
export function gpuErrorReport(...sources: unknown[]): { count: number; messages: string[] } {
  const messages = new Set<string>();
  let count = 0;
  for (const source of sources) {
    if (typeof source === 'number') count = Math.max(count, source);
    if (Array.isArray(source)) {
      count = Math.max(count, source.length);
      for (const message of source) messages.add(String(message));
    }
  }
  return { count: Math.max(count, messages.size), messages: [...messages] };
}
