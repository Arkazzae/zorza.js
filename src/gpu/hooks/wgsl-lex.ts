// The lexer of the portable WGSL subset (RFC 20 rung 1): a hook's text as tokens with their line and column. Where
// names the hook, the line and the column in every EngineError that the check (wgsl-subset.ts) throws.

import { fail } from '../../core/assert.ts';
import type { Pos } from './wgsl-types.ts';

// ---------------------------------------------------------------------------
// Errors

export class Where {
  readonly hook: string;
  readonly env: boolean;
  constructor(hook: string, env: boolean) { this.hook = hook; this.env = env; }
  at(pos: Pos, message: string): never {
    fail(`hook ${this.hook}${this.env ? ' (environment)' : ''}: ${pos.line}:${pos.col}: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Lexer

export interface Token { readonly t: 'id' | 'num' | 'op' | 'eof'; readonly v: string; readonly pos: Pos }

const OPS = [
  '<<=', '>>=', '->', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '(', ')', '{', '}', '[', ']', ',', ';', ':', '.', '@', '=', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '_',
];

export function lex(src: string, where: Where): Token[] {
  const out: Token[] = [];
  let i = 0, line = 1, col = 1;
  const adv = (n: number): void => {
    for (let k = 0; k < n; k++) {
      if (src[i] === '\n') { line++; col = 1; } else col++;
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { adv(1); continue; }
    if (src.startsWith('//', i)) { while (i < src.length && src[i] !== '\n') adv(1); continue; }
    if (src.startsWith('/*', i)) {
      const at = { line, col };
      let depth = 0;
      do {
        if (src.startsWith('/*', i)) { depth++; adv(2); } else if (src.startsWith('*/', i)) { depth--; adv(2); } else if (i >= src.length) where.at(at, 'unterminated comment'); else adv(1);
      } while (depth > 0);
      continue;
    }
    const pos = { line, col };
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 256));
    if (id !== null && !(id[0] === '_' && id[0].length === 1)) { out.push({ t: 'id', v: id[0], pos }); adv(id[0].length); continue; }
    const num = /^(0[xX][0-9a-fA-F]+[iu]?|(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?[fhiu]?)/.exec(src.slice(i, i + 64));
    if (num !== null && /[0-9.]/.test(c) && !(c === '.' && !/\d/.test(src[i + 1] ?? ''))) { out.push({ t: 'num', v: num[0], pos }); adv(num[0].length); continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op === undefined) where.at(pos, `unexpected character '${c}'`);
    out.push({ t: 'op', v: op, pos });
    adv(op.length);
  }
  out.push({ t: 'eof', v: '', pos: { line, col } });
  return out;
}
