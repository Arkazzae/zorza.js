// Comments of the production build's shader text. The WGSL and GLSL of shaders/ are TypeScript strings and templates,
// so their comments would ship: the package (tools/build-package.ts) and the benchmarks' production bundles drop them
// (tools/production.ts). The sources, the dev build and the tests keep them.
//
// A comment goes from its `//` to the end of its line, with the spaces before it. It stays unless its line ends inside
// the same string or template part (a `${…}` or the string's end may follow on the same line). Shader edits find their
// place by text (shaders/edit-text.ts), and every string of shaders/ loses its comments alike, so an anchor there still
// matches its base; a comment also stays where an anchor could not follow: when a string of comments alone holds it
// (an anchor on a comment line), or a string of src/, which keeps its text. The newline stays, so every line of the
// module keeps its number.
import ts from 'typescript';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

interface Comment { start: number; end: number; text: string }

/** A comment's text as its string reads it: `\'`, `\"`, `` \` ``, `\\` and `\$` unescaped. */
const cooked = (raw: string): string => raw.replace(/\\(['"`\\$])/g, '$1').trim();

/** The raw text of each string and template part of a module, by source position (between its delimiters). */
function literalParts(sf: ts.SourceFile): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push({ start: n.getStart(sf) + 1, end: n.getEnd() - 1 });
    else if (ts.isTemplateExpression(n)) {
      // head `…${, middle }…${, tail }…`
      out.push({ start: n.head.getStart(sf) + 1, end: n.head.getEnd() - 2 });
      for (const { literal } of n.templateSpans) out.push({ start: literal.getStart(sf) + 1, end: literal.getEnd() - (ts.isTemplateTail(literal) ? 1 : 2) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // A nested template lies between outer template parts visited above. Strip in source order.
  return out.sort((a, b) => a.start - b.start);
}

/** The comments of `code`'s strings and templates whose line ends inside their part. */
function comments(code: string, file: string): Comment[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: Comment[] = [];
  for (const { start: s, end: e } of literalParts(sf)) {
    const raw = code.slice(s, e);
    let i = 0;
    while ((i = raw.indexOf('//', i)) >= 0) {
      // A line ends at a newline or at the escape `\n`; any other escape is skipped whole.
      let end = -1;
      for (let k = i; k < raw.length; k++) {
        if (raw[k] === '\n') { end = k; break; }
        if (raw[k] === '\\') { if (raw[k + 1] === 'n') { end = k; break; } k++; }
      }
      if (end < 0) break; // its line goes on past the part: it stays
      let start = i;
      while (start > 0 && (raw[start - 1] === ' ' || raw[start - 1] === '\t')) start--;
      out.push({ start: s + start, end: s + end, text: cooked(raw.slice(i, end)) });
      i = end;
    }
  }
  return out;
}

/** What keeps a comment of shader text: the comments of strings that hold nothing else, and src/'s strings. */
export interface CommentIndex {
  /** Each comment of a string of comments alone (an edit's anchor on a comment line), as it reads. */
  readonly anchors: readonly string[];
  /** Each string of src/ that holds a `//`, as it reads. */
  readonly outside: readonly string[];
}

/** `root`'s CommentIndex: its src/ and shaders/ (TypeScript, or a type-stripped build's JavaScript, whose strings are the same). */
export function commentIndex(root: string): CommentIndex {
  const anchors: string[] = [], outside: string[] = [];
  const walk = (dir: string, top: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) { walk(path, top); continue; }
      if (!/\.[jt]s$/.test(e.name) || e.name.endsWith('.d.ts')) continue;
      const code = readFileSync(path, 'utf8');
      if (!code.includes('//')) continue;
      const visit = (n: ts.Node): void => {
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && n.text.includes('//')) {
          if (top === 'src') outside.push(n.text);
          // A line that is a comment with a word in it: a bare `//` (a URL's, say) names no line.
          const lines = n.text.split('\n').map((l) => l.trim()).filter(Boolean);
          if (lines.every((l) => l.startsWith('//'))) anchors.push(...lines.filter((l) => /^\/\/\s*\S/.test(l)));
        }
        ts.forEachChild(n, visit);
      };
      visit(ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
    }
  };
  walk(join(root, 'src'), 'src');
  walk(join(root, 'shaders'), 'shaders');
  return { anchors, outside };
}

/** `code` (a module of shaders/) without the comments of its shader text; `index`: commentIndex of its tree. */
export function stripShaderComments(code: string, file: string, index: CommentIndex): string {
  const found = comments(code, file);
  if (found.length === 0) return code;
  const keep = (text: string): boolean => index.anchors.some((a) => text.includes(a)) || index.outside.some((t) => t.includes(text));
  let out = '', at = 0;
  for (const c of found) {
    if (keep(c.text)) continue;
    out += code.slice(at, c.start);
    at = c.end;
  }
  return out + code.slice(at);
}
