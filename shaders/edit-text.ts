// Shader variants made by editing a base text, so the base stays exactly as written: each edit names an anchor, its
// replacement and how often the anchor occurs, and a base that no longer matches fails at module load, not on the GPU.

/** `text` with each [anchor, replacement, occurrences] of `edits` made; fails unless every anchor occurs as listed. */
import { EngineError } from '../src/core/assert.ts';
export function editText(text: string, edits: readonly (readonly [string, string, number])[], what: string): string {
  for (const [anchor, replacement, count] of edits) {
    const parts = text.split(anchor);
    if (parts.length !== count + 1) {
      throw new EngineError(`${what}: an edit expects ${count} of ${JSON.stringify(anchor)}, the text has ${parts.length - 1}`);
    }
    text = parts.join(replacement);
  }
  return text;
}
