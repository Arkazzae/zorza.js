import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
export const runtimeIndexFile = new URL('docs/reference/runtime-exports.md', root);

interface RuntimeEntry { specifier: string; symbols: string[]; json: boolean }

/** Resolve the same source entry map used by the package builder and inspect the actual module namespaces. */
export async function runtimeEntries(): Promise<RuntimeEntry[]> {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8')) as { name: string; exports: Record<string, string> };
  return Promise.all(Object.keys(pkg.exports).sort().map(async key => {
    const target = pkg.exports[key];
    if (typeof target !== 'string' || !target.startsWith('./') || !/^\.(?:ts|json)$/.test(target.slice(target.lastIndexOf('.')))) {
      throw new Error(`Unsupported runtime export target for ${key}`);
    }
    const specifier = key === '.' ? pkg.name : pkg.name + key.slice(1);
    const url = new URL(target, root).href;
    const json = target.endsWith('.json');
    const namespace = json ? await import(url, { with: { type: 'json' } }) : await import(url);
    return { specifier, symbols: Object.keys(namespace).sort(), json };
  }));
}

export async function runtimeIndexMarkdown(): Promise<string> {
  const entries = await runtimeEntries();
  const lines = [
    '# Runtime exports',
    '',
    'Importable JavaScript values by package entry. For signatures and types, see the [API reference](api-reference.md).',
    '',
    'Regenerate this index with `node test/tools/api-runtime-index.ts --write`.',
    '',
  ];
  for (const { specifier, symbols, json } of entries) {
    lines.push(`## \`${specifier}\``, '');
    if (json) {
      lines.push('The package manifest is available as the `default` export of a JSON import.', '');
      continue;
    }
    for (let i = 0; i < symbols.length; i += 8) {
      lines.push('- ' + symbols.slice(i, i + 8).map(symbol => `\`${symbol}\``).join(', '));
    }
    lines.push('');
  }
  return lines.join('\n');
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== '--write') throw new Error('Usage: node test/tools/api-runtime-index.ts --write');
  await writeFile(runtimeIndexFile, await runtimeIndexMarkdown());
}
