// The lines of a GLSL text an #ifdef-aware reading keeps, and the samplers it declares, for counting a program's
// sampler budget in tests (gl-glass.test.ts, gl-hooks.test.ts).

import assert from 'node:assert/strict';

/** The lines of a GLSL text its #if/#ifdef/#ifndef/#elif/#else/#endif keep, given the text's own #defines. */
export function preprocess(text: string): string[] {
  const defined = new Set<string>(), values = new Map<string, string>();
  const kept: string[] = [];
  // Each open block: whether its branch is live, and whether a branch of it was taken.
  const stack: { live: boolean; taken: boolean; parent: boolean }[] = [];
  const live = () => stack.every(b => b.live);
  const evaluate = (cond: string): boolean => {
    const js = cond.replace(/defined\((\w+)\)/g, (_, n: string) => String(defined.has(n))).replace(/\b([A-Z_][A-Z0-9_]*)\b/g, (n: string) => values.get(n) ?? '0');
    return Boolean(new Function(`return (${js});`)());
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#ifdef (\w+)/))) { const v = defined.has(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#ifndef (\w+)/))) { const v = !defined.has(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#if (.+)/))) { const v = evaluate(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#elif (.+)/))) { const b = stack.at(-1)!; const v = !b.taken && evaluate(m[1]); b.live = v; b.taken ||= v; continue; }
    if (t.startsWith('#else')) { const b = stack.at(-1)!; b.live = !b.taken; b.taken = true; continue; }
    if (t.startsWith('#endif')) { stack.pop(); continue; }
    if (!live()) continue;
    if ((m = t.match(/^#define (\w+)(?: (.+))?/))) { defined.add(m[1]); if (m[2] !== undefined) values.set(m[1], m[2]); continue; }
    kept.push(line);
  }
  assert.equal(stack.length, 0, 'balanced blocks');
  return kept;
}

export const samplersOf = (lines: string[]): string[] => lines.flatMap(l => l.match(/^uniform (?:highp |mediump |lowp )?u?sampler\w+ (\w+);/)?.[1] ?? []);

