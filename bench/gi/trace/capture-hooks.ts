// Module hook for probe-data.ts: wraps the GI producers so that every grid a bake or update leaves is recorded.
export async function load(url: string, context: object, next: (url: string, context: object) => Promise<{ source?: unknown }>): Promise<{ source?: unknown }> {
  const result = await next(url, context);
  if (!url.endsWith('/src/gi/index.ts')) return result;
  const source = String(result.source)
    .replace('export function createDiffuseGi(', 'function createDiffuseGiUnwrapped(')
    .replace('export function createDynamicDiffuseGi(', 'function createDynamicDiffuseGiUnwrapped(');
  return {
    ...result,
    source: `${source}
export function createDiffuseGi(options: DiffuseGiOptions): DiffuseGi {
  return (globalThis as any).captureGi(createDiffuseGiUnwrapped(options));
}
export function createDynamicDiffuseGi(options: DynamicDiffuseGiOptions): DynamicDiffuseGi {
  return (globalThis as any).captureGi(createDynamicDiffuseGiUnwrapped(options));
}
`,
  };
}
