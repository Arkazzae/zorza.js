// The two optional material families of the second feature word, joined: the KHR lobes (lobes.ts, bits below
// STATE_BITS_FIRST) and the material states (material-states.ts, from it). A scene build or an edit that meets a
// material of one puts it in materials.ts `optional`; with both, each call goes to the family whose bits the word has.
// A family once used stays for the life of the process, as other scenes' pipelines still compile from it.
import { optional } from './materials.ts';
import type { LOBES } from './lobes.ts';
import { STATE_BITS_FIRST } from './state-layout.ts';

export type MaterialFamily = typeof LOBES;

let lobes: MaterialFamily | undefined, states: MaterialFamily | undefined;

const lower = (word2: number): number => word2 & ((1 << STATE_BITS_FIRST) - 1);
const upper = (word2: number): number => word2 >>> STATE_BITS_FIRST;

/** The two as one. Every part is called through its object, whose text functions a later load sets. */
function join(a: MaterialFamily, b: MaterialFamily): MaterialFamily {
  return {
    ...a,
    features: m => a.features(m) | b.features(m),
    check: (m, where, count) => { a.check(m, where, count); b.check(m, where, count); },
    uv: m => a.uv(m),
    pack: (data, n, i, m, uv, place) => { a.pack(data, n, i, m, uv, place); b.pack(data, n, i, m, uv, place); },
    // A set keys a material while one family is loaded and an edit keys it again after the other joined: a family adds
    // to the key only for its own materials (b.key is empty without its maps, a.key never is).
    key: m => (a.features(m) !== 0 ? a.key(m) : '') + b.key(m),
    samplers: word2 => a.samplers(lower(word2)) + b.samplers(word2),
    group: word2 => (lower(word2) !== 0 ? a.group(lower(word2)) : 0) | b.group(word2),
    bindings: group => [...a.bindings(group), ...b.bindings(group)],
    entries: (...args) => [...a.entries(...args), ...b.entries(...args)],
    textured: word2 => a.textured(lower(word2)) || b.textured(word2),
    regions: features2Of => Math.max(a.regions(features2Of), b.regions(features2Of)),
    wgsl: (text, word2) => {
      const base = lower(word2) !== 0 ? a.wgsl!(text, lower(word2)) : text;
      return upper(word2) !== 0 ? b.wgsl!(base, word2) : base;
    },
    glsl: (fragment, word2, multisampled) => {
      const base = lower(word2) !== 0 ? a.glsl!(fragment, lower(word2)) : fragment;
      return upper(word2) !== 0 ? b.glsl!(base, word2, multisampled) : base;
    },
    ownSpace: m => b.ownSpace!(m),
    render: b.render,
    vertex: (text, word2) => b.vertex?.(text, word2) ?? text,
    bind: (gl, program) => { a.bind?.(gl, program); b.bind?.(gl, program); },
    glMaps: (...args) => {
      const own = b.glMaps?.(...args) ?? null, under = lower(a.features(args[0])) !== 0 ? a.glMaps?.(...args) ?? null : null;
      return own === null ? under : own.map((t, k) => t ?? under?.[k] ?? null);
    },
  };
}

function publish(): void {
  optional.m = lobes !== undefined && states !== undefined ? join(lobes, states) : lobes ?? states;
}

/** Puts the KHR lobes (lobes.ts LOBES) in `optional`. */
export function useLobes(family: MaterialFamily): void {
  lobes = family;
  publish();
}

/** Puts the material states (material-states.ts STATES) in `optional`. */
export function useStates(family: MaterialFamily): void {
  states = family;
  publish();
}

/** Whether a scene build of this process has used the material states, so that their texts are loaded. */
export const statesInUse = (): boolean => states !== undefined;
