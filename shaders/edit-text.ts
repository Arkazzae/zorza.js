// Shader variants edit a base text through anchors with known counts, keeping all other text intact.
import { EngineError } from '../src/core/assert.ts';

type Count = number | readonly [number, number];
type RegexReplacement = string | ((match: string, ...groups: string[]) => string);
export type ShaderEdit =
  | readonly [anchor: string, replacement: string, occurrences: Count]
  | readonly [anchor: RegExp, replacement: RegexReplacement, occurrences: Count];

/** All matches of a regular expression must be counted, including with anchors written without the global flag. */
function global(anchor: RegExp): RegExp {
  return new RegExp(anchor.source, anchor.global ? anchor.flags : anchor.flags + 'g');
}

/** Counts literal occurrences without treating them as regular expressions. */
export function countShaderAnchor(text: string, anchor: string): number {
  return text.split(anchor).length - 1;
}

/** Applies each counted edit in order. String-anchor replacements are literal. */
export function editText(text: string, edits: readonly ShaderEdit[], what: string): string {
  for (const [anchor, replacement, count] of edits) {
    const pattern = typeof anchor === 'string' ? null : global(anchor);
    const parts = typeof anchor === 'string' ? text.split(anchor) : null;
    const matches = parts === null ? (text.match(pattern!)?.length ?? 0) : parts.length - 1;
    const min = typeof count === 'number' ? count : count[0], max = typeof count === 'number' ? count : count[1];
    if (matches < min || matches > max) {
      throw new EngineError(`${what}: an edit expects ${min === max ? min : `${min}–${max}`} of ${typeof anchor === 'string' ? JSON.stringify(anchor) : anchor}, the text has ${matches}`);
    }
    if (parts !== null) text = parts.join(replacement as string);
    else if (typeof replacement === 'string') text = text.replace(pattern!, replacement);
    else text = text.replace(pattern!, replacement);
  }
  return text;
}
