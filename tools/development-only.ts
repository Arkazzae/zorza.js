// Development-only regions: whole statements, between a `// development only {` line and its `// } development only`
// line, that only the package's development copy runs (a warning about how the engine is used). tools/production.ts
// blanks them in the production form; tools/error-codes.ts reads no message in them, since no production build has one.
//
// A marker is a line comment alone on its line. Marker text anywhere else (in a string, a template literal, another
// comment, or beside code on its line) is refused, as is a region that is not whole statements: what development and
// production read of a module differs only by the regions, never by where a marker happens to stand.
import ts from 'typescript';

const DEVELOPMENT_OPEN = '// development only {', DEVELOPMENT_CLOSE = '// } development only';

/**
 * The start of every line comment of `code` that begins a line, as TypeScript reads it: none inside a string, a
 * template or a block comment. Each token's leading trivia, every token's (a closing brace's too) once.
 */
function lineComments(sf: ts.SourceFile): Set<number> {
  const code = sf.text, out = new Set<number>();
  const visit = (node: ts.Node): void => {
    for (const r of ts.getLeadingCommentRanges(code, node.pos) ?? []) if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia) out.add(r.pos);
    // Not into a JSDoc comment: its parts lie inside the comment, whose text is no code.
    for (const child of node.getChildren(sf)) if (child.kind < ts.SyntaxKind.FirstJSDocNode || child.kind > ts.SyntaxKind.LastJSDocNode) visit(child);
  };
  visit(sf);
  return out;
}

/** Refuses a region [from, to) of `sf` that cuts a node: one that starts in it and ends past it, or the other way. */
function checkWhole(sf: ts.SourceFile, from: number, to: number, file: string, line: number): void {
  const visit = (node: ts.Node): void => {
    const start = node.getStart(sf), end = node.end;
    if (end <= from || start >= to) return;
    if ((start < from && end > to) || node.kind === ts.SyntaxKind.SourceFile) {
      node.forEachChild(visit);
      return;
    }
    if (start < from || end > to) throw new Error(`${file}:${line}: the development-only region opened here is not whole statements`);
  };
  visit(sf);
}

/**
 * `code` with each development-only region blanked to spaces, its newlines kept, so that every other line and column
 * stays in place. A marker that is not a line comment alone on its line, a region left open, one opened inside
 * another, a close with no region and a region that is not whole statements throw.
 */
export function stripDevelopmentOnly(code: string, file: string): string {
  if (!code.includes(DEVELOPMENT_OPEN) && !code.includes(DEVELOPMENT_CLOSE)) return code;
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const comments = lineComments(sf), regions: [number, number][] = [];
  let open = -1, openLine = 0, at = 0;
  const lines = code.split('\n');
  for (let n = 0; n < lines.length; at += lines[n].length + 1, n++) {
    const line = lines[n];
    if (!line.includes(DEVELOPMENT_OPEN) && !line.includes(DEVELOPMENT_CLOSE)) continue;
    const text = line.trim(), start = at + line.indexOf(text);
    if ((text !== DEVELOPMENT_OPEN && text !== DEVELOPMENT_CLOSE) || !comments.has(start)) {
      throw new Error(`${file}:${n + 1}: a development-only marker must be a line comment alone on its line`);
    }
    if (text === DEVELOPMENT_OPEN) {
      if (open >= 0) throw new Error(`${file}:${openLine}: '${DEVELOPMENT_OPEN}' without its own '${DEVELOPMENT_CLOSE}'`);
      open = start;
      openLine = n + 1;
    } else {
      if (open < 0) throw new Error(`${file}:${n + 1}: '${DEVELOPMENT_CLOSE}' with no '${DEVELOPMENT_OPEN}' before it`);
      regions.push([open, start + DEVELOPMENT_CLOSE.length]);
      checkWhole(sf, open, start + DEVELOPMENT_CLOSE.length, file, openLine);
      open = -1;
    }
  }
  if (open >= 0) throw new Error(`${file}:${openLine}: '${DEVELOPMENT_OPEN}' without its own '${DEVELOPMENT_CLOSE}'`);
  let out = '', from = 0;
  for (const [start, end] of regions) {
    out += code.slice(from, start) + code.slice(start, end).replace(/[^\n]/g, ' ');
    from = end;
  }
  return out + code.slice(from);
}
