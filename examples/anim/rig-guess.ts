// Finds the joints the animation demos need in an unknown rig: arm chains for
// IK, a neck/head chain and eyes for look-at, dangling chains for spring
// bones, and the joint where the upper body starts. Names are matched by
// common words (any case, any separator); when nothing matches, the guess
// falls back to the shape of the hierarchy. URL parameters override every guess.

import type { Skeleton } from '../../src/anim/index.ts';

const WORDS_END = /(hand|wrist|palm)/;
const WORDS_LIMB_SKIP = /(finger|thumb|index|middle|ring|pinky|little|toe|twist|roll|skin|helper|ik|pole|target)/;
/** Matched against whole name tokens (split at separators and case changes), so 'forearm' is not an 'ear'. */
const WORDS_SPRING_LIKE = /^(tail|hair|pony|ponytail|braid|mane|beard|ear|ears|cape|cloth|skirt|towel|strap|chain|rope|tentacle|antenna|wing|sleeve|scarf|tie|tassel|plait|whisker)s?$/;
const WORDS_SPRING_SKIP = /(hand|finger|thumb|index|middle|ring|pinky|little|foot|toe|eye|jaw|tongue|teeth|spine|neck|head|arm|leg|thigh|shin|calf|knee|elbow|shoulder|clavicle|hip|pelvis|root|prop|weapon)/;

/** Lower-case word tokens of a joint name: 'TailBone.L' → ['tail', 'bone', 'l']. */
function tokens(name: string): string[] {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter((t) => t.length > 0);
}

function lower(skel: Skeleton, j: number): string {
  return skel.names[j].toLowerCase();
}

/** Side of a joint from its name: 1 left, −1 right, 0 unknown. */
export function sideOf(name: string): number {
  const n = name.toLowerCase();
  if (/(^|[^a-z])(l|left)([^a-z]|$)|left/.test(n)) return 1;
  if (/(^|[^a-z])(r|right)([^a-z]|$)|right/.test(n)) return -1;
  return 0;
}

function childrenOf(skel: Skeleton): number[][] {
  const c: number[][] = Array.from({ length: skel.jointCount }, () => []);
  for (let j = 0; j < skel.jointCount; j++) if (skel.parents[j] >= 0) c[skel.parents[j]].push(j);
  return c;
}

function boneLength(skel: Skeleton, j: number): number {
  const p = skel.parents[j];
  if (p < 0) return 0;
  const m = skel.restModel;
  return Math.hypot(m[j * 12 + 3] - m[p * 12 + 3], m[j * 12 + 7] - m[p * 12 + 7], m[j * 12 + 11] - m[p * 12 + 11]);
}

/** Nearest ancestor of j at a different rest position (−1 if none). */
function ancestorAway(skel: Skeleton, j: number): number {
  const m = skel.restModel;
  let a = skel.parents[j];
  while (a >= 0 && Math.hypot(m[j * 12 + 3] - m[a * 12 + 3], m[j * 12 + 7] - m[a * 12 + 7], m[j * 12 + 11] - m[a * 12 + 11]) < 1e-4) a = skel.parents[a];
  return a;
}

/** Up to two arm chains [upper, lower, end] (left first when sides are known). */
export function guessArms(skel: Skeleton): [number, number, number][] {
  const found: [number, number, number][] = [];
  for (let j = 0; j < skel.jointCount; j++) {
    const n = lower(skel, j);
    if (!WORDS_END.test(n) || WORDS_LIMB_SKIP.test(n)) continue;
    // Walk up past joints sitting at the same place (zero-length bones).
    const mid = ancestorAway(skel, j);
    if (mid < 0) continue;
    const top = ancestorAway(skel, mid);
    if (top < 0) continue;
    if (found.some((c) => c[2] === j || c[0] === top)) continue;
    found.push([top, mid, j]);
  }
  if (found.length === 0) {
    // Fallback: the last three joints of the two longest root-to-leaf paths that diverge.
    const leaves: { leaf: number; depth: number }[] = [];
    const kids = childrenOf(skel);
    for (let j = 0; j < skel.jointCount; j++) if (kids[j].length === 0 && skel.depth[j] >= 2) leaves.push({ leaf: j, depth: skel.depth[j] });
    leaves.sort((a, b) => b.depth - a.depth);
    for (const { leaf } of leaves) {
      const mid = skel.parents[leaf], top = skel.parents[mid];
      if (top < 0 || found.some((c) => c[0] === top || c[1] === mid)) continue;
      if (found.push([top, mid, leaf]) >= 2) break;
    }
  }
  found.sort((a, b) => sideOf(skel.names[b[2]]) - sideOf(skel.names[a[2]]));
  return found.slice(0, 2);
}

/** A look chain ending at the head: up to three joints (e.g. chest, neck, head). */
export function guessLookChain(skel: Skeleton): number[] {
  let head = -1;
  for (let j = 0; j < skel.jointCount; j++) {
    const n = lower(skel, j);
    if (/head/.test(n) && !/(end|top|tip|nub)/.test(n)) { head = j; break; }
  }
  if (head < 0) {
    for (let j = 0; j < skel.jointCount; j++) if (/neck/.test(lower(skel, j))) { head = j; break; }
  }
  if (head < 0) {
    // Fallback: the highest joint in the rest pose.
    let best = -Infinity;
    for (let j = 0; j < skel.jointCount; j++) if (skel.restModel[j * 12 + 7] > best) { best = skel.restModel[j * 12 + 7]; head = j; }
  }
  const chain = [head];
  for (let a = skel.parents[head]; a >= 0 && chain.length < 3; a = skel.parents[a]) chain.unshift(a);
  return chain;
}

/** Eye joints (names containing "eye"). */
export function guessEyes(skel: Skeleton): number[] {
  const eyes: number[] = [];
  for (let j = 0; j < skel.jointCount; j++) {
    const n = lower(skel, j);
    if (/eye/.test(n) && !/(brow|lid|lash|end|tip)/.test(n)) eyes.push(j);
  }
  return eyes.slice(0, 2);
}

/**
 * Dangling chains for spring bones: runs of joints each with a single child,
 * ending at a leaf, at least two joints long. Chains whose names look like hair,
 * tails or cloth come first; limbs, fingers and the spine are skipped.
 */
export function guessSpringChains(skel: Skeleton, max = 6): number[][] {
  const kids = childrenOf(skel);
  const chains: { joints: number[]; score: number }[] = [];
  for (let leaf = 0; leaf < skel.jointCount; leaf++) {
    if (kids[leaf].length !== 0) continue;
    const joints = [leaf];
    for (let a = skel.parents[leaf]; a >= 0 && kids[a].length === 1 && skel.parents[a] >= 0; a = skel.parents[a]) joints.unshift(a);
    if (joints.length < 2) continue;
    const names = joints.map((j) => lower(skel, j)).join(' ');
    const like = joints.some((j) => tokens(skel.names[j]).some((t) => WORDS_SPRING_LIKE.test(t)));
    if (!like && WORDS_SPRING_SKIP.test(names)) continue;
    if (joints.every((j) => boneLength(skel, j) < 1e-3)) continue;
    chains.push({ joints, score: (like ? 100 : 0) + joints.length });
  }
  chains.sort((a, b) => b.score - a.score || a.joints[0] - b.joints[0]);
  return chains.slice(0, max).map((c) => c.joints);
}

/** First joint of the upper body: a spine/chest joint, else the look chain's first joint. */
export function guessUpperBody(skel: Skeleton): number {
  let best = -1;
  for (let j = 0; j < skel.jointCount; j++) {
    const n = lower(skel, j);
    if (/(spine|chest|torso|abdomen)/.test(n) && (best < 0 || skel.depth[j] < skel.depth[best])) best = j;
  }
  return best >= 0 ? best : guessLookChain(skel)[0];
}

/** Joint indices from a comma-separated URL value (names or indices); null when absent. */
export function jointsParam(skel: Skeleton, value: string | null): number[] | null {
  if (value === null || value.trim() === '') return null;
  return value.split(',').map((s) => {
    const t = s.trim();
    const byName = skel.index.get(t);
    if (byName !== undefined) return byName;
    const k = Number(t);
    if (Number.isInteger(k) && k >= 0 && k < skel.jointCount) return k;
    throw new Error(`no joint '${t}' in the skeleton (have ${skel.names.join(', ')})`);
  });
}

/** Lists separated by ';' of joint lists separated by ','. */
export function chainsParam(skel: Skeleton, value: string | null): number[][] | null {
  if (value === null || value.trim() === '') return null;
  return value.split(';').map((c) => jointsParam(skel, c) as number[]);
}
