// Measures the length limits and finds the patterns to cut that docs/development/writing-docs.md sets for the pages
// under docs/start, docs/guides and docs/reference/api. readability.test.ts runs it over the tree and compares the
// result with readability-allowances.json.
//
// One reader serves every check. Fenced code, HTML comments and headings are not text. A paragraph is a run of
// non-blank lines that are not table rows; each list item starts its own. Blockquote markers are stripped and a callout
// line (`> [!NOTE]`) is not text. An inline code span counts as one word, and a link or image counts as its text.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const LIMITS = { paragraphWords: 80, cellChars: 200, sentenceWords: 40 } as const;
export const SCOPE = ['docs/start', 'docs/guides', 'docs/reference/api'] as const;
const MOVED = '<!-- moved -->';

export type Kind = 'paragraph' | 'cell' | 'sentence';
/** A paragraph, table cell or sentence: the 1-based line where it starts and its length in words or characters. */
export interface Measure { kind: Kind; line: number; length: number }
/** A pattern to cut: the 1-based line where the match starts and the matched text. */
export interface Hit { line: number; text: string }

const LIMIT: Record<Kind, number> = { paragraph: LIMITS.paragraphWords, cell: LIMITS.cellChars, sentence: LIMITS.sentenceWords };
const UNIT: Record<Kind, string> = { paragraph: 'words', cell: 'characters', sentence: 'words' };
export const KEY = { paragraph: 'paragraphs', cell: 'cells', sentence: 'sentences' } as const;
type Key = (typeof KEY)[Kind];
const KINDS: Kind[] = ['paragraph', 'cell', 'sentence'];

// A code span: a run of backticks, then text without a blank line, closed by a run of the same length.
const CODE_SPAN = /(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])+?)(?<!`)\1(?!`)/g;
// A link or image: [text](url) or [text](url "title"); the URL may hold one level of parentheses.
const LINK = /(!?)\[((?:[^[\]\\]|\\.)*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/g;
// Stand-ins of one character each, so a masked text keeps every offset of the original.
const CODE = '\uE000';
const OPEN = '\uE001';

const blank = (s: string): string => s.replace(/[^\n]/g, ' ');

/**
 * The lines of a page with fenced code blanked (fences open and close as in site-manifest.test.ts: three or more
 * backticks or tildes, closed by the same character at least as many times) and, unless kept, HTML comments too.
 * Line i of the result is line i + 1 of the page.
 */
export function readableLines(markdown: string, keepComments = false): string[] {
  let fence: string | null = null;
  const lines = markdown.split(/\r?\n/).map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return '';
    }
    if (marker) {
      fence = marker;
      return '';
    }
    return line;
  });
  if (keepComments) return lines;
  return lines.join('\n').replace(/<!--[\s\S]*?-->/g, blank).split('\n');
}

/**
 * Inline code and link syntax replaced, keeping every offset. For counting, a code span becomes one word set apart by
 * spaces and a link keeps a mark where it opens (a sentence may start there); its URL becomes spaces. For the word
 * patterns (`prose`), code spans and link URLs become spaces.
 */
export function maskInline(text: string, prose = false): string {
  const coded = text.replace(CODE_SPAN, (m) => (prose ? blank(m) : ` ${CODE}${blank(m.slice(2))}`));
  return coded.replace(LINK, (m, bang: string, label: string) => {
    const head = prose ? ' '.repeat(bang.length + 1) : ' '.repeat(bang.length) + OPEN;
    return head + label + blank(m.slice(head.length + label.length));
  });
}

/** A cell's text with each link outside code reduced to its text. */
function linkText(cell: string): string {
  let out = '';
  let last = 0;
  for (const m of cell.matchAll(CODE_SPAN)) {
    out += cell.slice(last, m.index).replace(LINK, (_m, _bang: string, label: string) => label) + m[0];
    last = m.index + m[0].length;
  }
  return out + cell.slice(last).replace(LINK, (_m, _bang: string, label: string) => label);
}

/** Cells of a table row, split on `|` that is not escaped as `\|`. */
export function rowCells(row: string): string[] {
  const t = row.trim();
  const parts = t.split(/(?<!\\)\|/);
  parts.shift();
  if (/(?<!\\)\|$/.test(t) && parts.length > 1) parts.pop();
  return parts;
}

interface Paragraph { line: number; depth: number; text: string; starts: number[] }

/**
 * The paragraphs and table cells of a page. A paragraph keeps its first line, its blockquote depth, its text with the
 * list and quote markers removed, and the offset in that text where each of its lines starts.
 */
export function blocks(markdown: string): { paragraphs: Paragraph[]; cells: { line: number; text: string }[] } {
  const paragraphs: Paragraph[] = [];
  const cells: { line: number; text: string }[] = [];
  const lines = readableLines(markdown);
  let cur: Paragraph | undefined;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    let depth = 0;
    for (let q = /^ {0,3}>[ \t]?/.exec(line); q; q = /^ {0,3}>[ \t]?/.exec(line)) {
      line = line.slice(q[0].length);
      depth++;
    }
    const item = /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.exec(line);
    const type = !line.trim() || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) || /^ {0,3}\[![A-Za-z]+\][ \t]*$/.test(line)
      || /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line) ? 'none' : /^[ \t]*\|/.test(line) ? 'row' : item ? 'item' : 'line';
    if (type === 'line' && cur && cur.depth === depth) {
      cur.text += '\n';
      cur.starts.push(cur.text.length);
      cur.text += line;
      continue;
    }
    if (cur) paragraphs.push(cur);
    cur = undefined;
    if (type === 'row') {
      if (!/^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?$/.test(line)) {
        for (const cell of rowCells(line)) cells.push({ line: i + 1, text: cell });
      }
    } else if (type !== 'none') {
      cur = { line: i + 1, depth, text: item ? line.slice(item[0].length) : line, starts: [0] };
    }
  }
  if (cur) paragraphs.push(cur);
  return { paragraphs, cells };
}

/** Words of a masked text: whitespace-separated tokens holding a letter, a digit or a code span. */
function words(masked: string): number {
  let n = 0;
  for (const token of masked.split(/\s+/)) if (/[\p{L}\p{N}\uE000]/u.test(token)) n++;
  return n;
}

// A sentence ends at . ? or ! followed by whitespace and an uppercase letter, a digit, a quote, a link or a code span.
const SENTENCE_END = /[.?!](?=\s+[\p{Lu}0-9"'\u201C\u2018(\uE000\uE001])/gu;

/** Every paragraph, cell and sentence of a page with its start line and length. */
export function measure(markdown: string): Measure[] {
  const out: Measure[] = [];
  const { paragraphs, cells } = blocks(markdown);
  for (const p of paragraphs) {
    const masked = maskInline(p.text);
    const lineAt = (offset: number): number => {
      let i = 0;
      while (i + 1 < p.starts.length && p.starts[i + 1]! <= offset) i++;
      return p.line + i;
    };
    out.push({ kind: 'paragraph', line: p.line, length: words(masked) });
    let start = 0;
    const ends = [...masked.matchAll(SENTENCE_END)].map((m) => m.index + 1);
    ends.push(masked.length);
    for (const end of ends) {
      const sentence = masked.slice(start, end);
      const n = words(sentence);
      if (n) out.push({ kind: 'sentence', line: lineAt(start + sentence.search(/\S/)), length: n });
      start = end;
    }
  }
  for (const c of cells) out.push({ kind: 'cell', line: c.line, length: [...linkText(c.text).trim()].length });
  return out.sort((a, b) => a.line - b.line || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
}

/** The paragraphs, cells and sentences of a page that are over their limit. */
export const overLimit = (markdown: string): Measure[] => measure(markdown).filter((m) => m.length > LIMIT[m.kind]);

/** `docs/x.md:12: paragraph of 94 words (limit 80)` */
export const describe = (file: string, m: Measure): string =>
  `${file}:${m.line}: ${m.kind} of ${m.length} ${UNIT[m.kind]} (limit ${LIMIT[m.kind]})`;

const word = (body: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`, 'giu');
const APOS = "['’]";

/** Patterns to cut, matched on prose: fenced code, inline code spans and link URLs removed. */
export const PROSE_PATTERNS: readonly RegExp[] = [
  // Praise.
  word('leverage[sd]?|leveraging|seamless(?:ly)?|delve[sd]?|delving|tapestry|empower(?:s|ed|ing)?|streamline[sd]?'
    + '|streamlining|pivotal|testament|vibrant|intricate|powerful|crucial|game-changing|cutting(?:-|\\s+)edge'
    + '|state-of-the-art|state\\s+of\\s+the\\s+art|blazing\\s+fast|blazingly\\s+fast|blazing-fast'
    + '|lightning(?:-|\\s+)fast|revolutionary|revolutioni[sz]e[sd]?|effortless(?:ly)?'),
  // Ease.
  word('simply|easily|straightforward(?:ly)?'),
  // Announcing and closing.
  word(`in\\s+this\\s+(?:guide|page|section|tutorial|article),?\\s+(?:we${APOS}ll|we\\s+will|you${APOS}ll|you\\s+will)`),
  word(`(?:it${APOS}s|it\\s+is)\\s+(?:important|worth)\\s+(?:to\\s+note|noting)`),
  word(`let${APOS}s|in\\s+summary|in\\s+conclusion|to\\s+sum\\s+up`),
  word('as\\s+(?:mentioned|discussed|noted|described|explained)\\s+(?:above|earlier|previously|before)'),
  // Leftovers.
  word('I\\s+hope\\s+this\\s+helps|as\\s+an\\s+AI|large\\s+language\\s+model|let\\s+me\\s+know|TODO'),
  // Emoji.
  /\p{Extended_Pictographic}/gu,
];
/** Leftovers matched on the raw page, link URLs and code included. */
export const RAW_PATTERNS: readonly RegExp[] = [/utm_source=|oaicite|contentReference|turn0search/gi];

const lineOf = (text: string, offset: number): number => {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

/** Every match of a pattern to cut on a page, in line order. HTML comments count as prose here. */
export function patternHits(markdown: string): Hit[] {
  const prose = maskInline(readableLines(markdown, true).join('\n'), true);
  const raw = markdown.replace(/\r\n/g, '\n');
  const hits: Hit[] = [];
  const scan = (text: string, patterns: readonly RegExp[]): void => {
    for (const re of patterns) {
      for (const m of text.matchAll(re)) hits.push({ line: lineOf(text, m.index), text: m[0].replace(/\s+/g, ' ') });
    }
  };
  scan(prose, PROSE_PATTERNS);
  scan(raw, RAW_PATTERNS);
  return hits.sort((a, b) => a.line - b.line);
}

export interface PageAllowance { paragraphs?: number; cells?: number; sentences?: number; inFlight?: string }
export interface Allowances {
  limits: { paragraphWords: number; cellChars: number; sentenceWords: number };
  pages: Record<string, PageAllowance>;
}

const countsOf = (items: readonly Measure[]): Record<Key, number> => ({
  paragraphs: items.filter((m) => m.kind === 'paragraph').length,
  cells: items.filter((m) => m.kind === 'cell').length,
  sentences: items.filter((m) => m.kind === 'sentence').length,
});

/**
 * Compares the over-limit items of every page in scope (`measured`, keyed `docs/...md`) with the allowances. A page
 * not listed may have none. A listed page must have exactly its counts, a missing key meaning 0. A page in flight on a
 * lane branch is only reported, in `notes`, and may not exist yet.
 */
export function checkAllowances(measured: ReadonlyMap<string, readonly Measure[]>, allowances: Allowances):
  { failures: string[]; notes: string[] } {
  const failures: string[] = [];
  const notes: string[] = [];
  for (const [page, entry] of Object.entries(allowances.pages)) {
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'inFlight') {
        if (typeof value !== 'string' || !value.trim()) failures.push(`${page}: "inFlight" names the lane branch that changes the page`);
      } else if (!(Object.values(KEY) as string[]).includes(key)) {
        failures.push(`${page}: unknown key "${key}"`);
      } else if (!Number.isInteger(value) || (value as number) < 1) {
        failures.push(`${page}: "${key}" is ${String(value)}; a count is a positive integer, and 0 is written by removing the key`);
      }
    }
    const items = measured.get(page);
    const have = countsOf(items ?? []);
    if (entry.inFlight !== undefined) {
      const counts = Object.values(KEY).map((k) => `${k} ${have[k]} (base ${entry[k] ?? 0})`).join(', ');
      notes.push(`${page} (in flight on ${entry.inFlight}): ${items ? counts : 'not in the tree'}`);
      continue;
    }
    if (!items) {
      failures.push(`${page} is not a page under ${SCOPE.join(', ')}, or it has moved; remove its entry`);
      continue;
    }
    if (!Object.values(KEY).some((k) => (entry[k] ?? 0) > 0)) {
      failures.push(`${page}: the entry allows nothing; remove it`);
      continue;
    }
    for (const kind of KINDS) {
      const key = KEY[kind];
      const allowed = entry[key] ?? 0;
      if (have[key] > allowed) {
        const list = items.filter((m) => m.kind === kind).map((m) => `  ${describe(page, m)}`);
        failures.push(`${page}: ${have[key]} ${key} over the limit, ${allowed} allowed:\n${list.join('\n')}`);
      } else if (have[key] < allowed) {
        const tail = have[key] === 0 ? ' (remove the key, and the page when no key is left)' : '';
        failures.push(`lower ${page} "${key}" from ${allowed} to ${have[key]}${tail}`);
      }
    }
  }
  for (const [page, items] of measured) {
    if (allowances.pages[page] || !items.length) continue;
    failures.push(items.map((m) => describe(page, m)).join('\n'));
  }
  return { failures, notes };
}

/** The pages in scope as `docs/...md`, sorted, without the moved stubs. Reads the tree under `root`. */
export function scopePages(root: string): string[] {
  const out: string[] = [];
  for (const area of SCOPE) {
    for (const entry of readdirSync(join(root, area), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = join(entry.parentPath, entry.name);
      if (readFileSync(file, 'utf8').split(/\r?\n/, 1)[0] === MOVED) continue;
      out.push(relative(root, file).split(sep).join('/'));
    }
  }
  return out.sort();
}

/** Every page in scope with its over-limit items and pattern hits. Reads the tree under `root`. */
export function measureTree(root: string): Map<string, { items: Measure[]; hits: Hit[] }> {
  const out = new Map<string, { items: Measure[]; hits: Hit[] }>();
  for (const page of scopePages(root)) {
    const markdown = readFileSync(join(root, page), 'utf8');
    out.set(page, { items: overLimit(markdown), hits: patternHits(markdown) });
  }
  return out;
}
