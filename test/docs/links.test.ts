// Every relative link of the pages (docs/**, and the .md files at the root) leads to a file that exists and, with #…
// into a .md file, to a heading of it (GitHub's slug rule, a repeated heading gets -1, -2, …) or to an <a id=…>.
// Links and headings inside code fences do not count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readableLines } from './readability.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** GitHub's anchor for a heading: its text without link targets and punctuation, lower case, spaces as hyphens. */
export function slug(heading: string): string {
  return heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
}

/** The anchors a page answers to. */
export function anchors(markdown: string): Set<string> {
  const found = new Set<string>(), seen = new Map<string, number>();
  for (const line of readableLines(markdown)) {
    const heading = /^ {0,3}#{1,6} +(.*?)(?: +#+)? *$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const base = slug(heading), n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    found.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const m of readableLines(markdown).join('\n').matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) found.add(m[1]!);
  return found;
}

/** The targets of a page's inline links and images, and of its reference definitions, with their 1-based lines. */
export function links(markdown: string): { line: number; target: string }[] {
  const found: { line: number; target: string }[] = [];
  readableLines(markdown).forEach((line, i) => {
    const text = line.replace(/(`+)(?:(?!\1).)+\1/g, 'code');
    for (const m of text.matchAll(/\]\(\s*<?([^()\s>]*(?:\([^()\s]*\)[^()\s>]*)*)|^ {0,3}\[[^\]^]+\]:\s*<?([^\s>]+)/g)) {
      found.push({ line: i + 1, target: (m[1] ?? m[2])! });
    }
  });
  return found;
}

/** The broken links of `pages` (paths from `root`), each as `page:line: link: why`. */
function broken(root: string, pages: readonly string[], read: (path: string) => string | undefined): string[] {
  const cached = new Map<string, Set<string>>();
  const failures: string[] = [];
  for (const page of pages) {
    for (const { line, target } of links(read(page)!)) {
      // A scheme (https:, mailto:) leaves the tree.
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [path = '', anchor] = target.split('#', 2);
      const file = path === '' ? page : relative(root, join(root, dirname(page), decodeURI(path)));
      const fail = (why: string): void => { failures.push(`${page}:${line}: ${target}: ${why}`); };
      const text = file.endsWith('.md') ? read(file) : undefined;
      if (text === undefined && (file.endsWith('.md') || !existsSync(join(root, file)))) { fail('no such file'); continue; }
      if (anchor === undefined || anchor === '' || text === undefined) continue;
      let known = cached.get(file);
      if (known === undefined) cached.set(file, known = anchors(text));
      if (!known.has(decodeURIComponent(anchor).toLowerCase()) && !known.has(anchor)) fail('no such heading');
    }
  }
  return failures;
}

test('headings give GitHub anchors, repeats are numbered, and fenced headings give none', () => {
  const found = anchors('# A `b.c()` [d](e.md)!\n## Two words\n## Two words\n```\n# fenced\n```\n<a id="Here"></a>\n### Zażółć – x\n');
  assert.deepEqual([...found], ['a-bc-d', 'two-words', 'two-words-1', 'zażółć--x', 'Here']);
});

test('a link to a missing file or heading is reported with its page, line and target', () => {
  const pages: Record<string, string> = {
    'docs/a.md': '# A\n[ok](b.md#b) [own](#a) [out](https://x.y/#z) `[code](gone.md)`\n```\n[fenced](gone.md)\n```\n[gone](c.md) [head](b.md#none)\n[ref]: ./b.md#nor\n',
    'docs/b.md': '# B\n',
  };
  assert.deepEqual(broken(ROOT, ['docs/a.md'], (p) => pages[p]), [
    'docs/a.md:6: c.md: no such file', 'docs/a.md:6: b.md#none: no such heading', 'docs/a.md:7: ./b.md#nor: no such heading',
  ]);
});

test('every relative link in the docs leads to a file and a heading that exist', () => {
  const pages = [
    ...readdirSync(join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md')).map((f) => `docs/${f.replaceAll('\\', '/')}`),
    ...readdirSync(ROOT).filter((f) => f.endsWith('.md')),
  ].sort();
  const texts = new Map<string, string | undefined>();
  const failures = broken(ROOT, pages, (path) => {
    if (!texts.has(path)) texts.set(path, existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), 'utf8') : undefined);
    return texts.get(path);
  });
  assert.ok(failures.length === 0, `\n${failures.length} broken link(s):\n${failures.join('\n')}`);
});
