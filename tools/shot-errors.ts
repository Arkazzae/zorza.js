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

// Chrome's own WebGL errors reach the log as warnings, and the draw or call they name did nothing.
const GL_ERROR = /WebGL: (INVALID|OUT_OF_MEMORY)|GL_INVALID|GL_OUT_OF_MEMORY/;
// Not the page's. Chrome 158 asks for the link status of a program that was deleted while it compiled (a load that
// failed or was cancelled) once the driver is done with it. A page's own query of a deleted program never gets there:
// Chrome refuses it as "attempt to use a deleted object".
const GL_BROWSER = /GL_INVALID_VALUE: glGetProgramiv: Program object expected/;

/** The WebGL errors among a page's console lines: any of them fails its run. */
export function webglErrors(lines: readonly string[]): string[] {
  return lines.filter(line => GL_ERROR.test(line) && !GL_BROWSER.test(line));
}
