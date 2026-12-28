// The per-axis half of attachments.ts (ARCHITECTURE §15): a table with rows of kind 1 (stretch-capable children)
// resolves here. The rule is that file's head comment. Loaded with a scene that has a stretch store
// (engine.ts createScene, attachments.ts useStretchAttachments), so a game without per-axis scale never downloads it.

import { composeOffset, ensureSlots, parentWorld, writeChild, writeJointWorld, type Attachments, type StretchAttachments } from './attachments.ts';
import { markChanged, markDirty, markStretchDirty, mirrorOf, setMirrored, STRETCH_FLOATS, TRANSFORM_FLOATS, type DynamicSet } from '../render/dynamic-draws.ts';

/** Ratios of a parent without a per-axis scale. */
const ONE_RATIOS = new Float64Array([1, 1, 1, 0]);
/** Columns whose normalised dot product is above this are counted as sheared. */
const SHEAR_EPSILON = 1e-9;

/**
 * The child's world (out[o..o+8): position, word 3, rotation) and ratios (outR[ro..ro+4)) of a row whose offset (ow at
 * oo: px py pz s qx qy qz qw, with t.offsetAxes of `row`) hangs below a parent frame with a per-axis scale: world pw at
 * po and ratios pr at pro. The rule of attachments.ts's head comment; returns true when the true transform has shear.
 */
function stretchCompose(
  t: Attachments, row: number, pw: ArrayLike<number>, po: number, pr: ArrayLike<number>, pro: number,
  ow: ArrayLike<number>, oo: number, out: Float64Array, o: number, outR: Float64Array, ro: number,
): boolean {
  const px = pw[po], py = pw[po + 1], pz = pw[po + 2], u = pw[po + 3], qx = pw[po + 4], qy = pw[po + 5], qz = pw[po + 6], qw = pw[po + 7];
  const rx = pr[pro], ry = pr[pro + 1], rz = pr[pro + 2];
  const ox = ow[oo], oy = ow[oo + 1], oz = ow[oo + 2], os = ow[oo + 3], ax = ow[oo + 4], ay = ow[oo + 5], az = ow[oo + 6], aw = ow[oo + 7];
  const fa = t.offsetAxes, f4 = row * 4, fx = fa[f4], fy = fa[f4 + 1], fz = fa[f4 + 2];
  // Position: the offset point through the parent's per-axis scale, rotation and translation (exact).
  const ex = rx * ox, ey = ry * oy, ez = rz * oz;
  const cx = 2 * (qy * ez - qz * ey), cy = 2 * (qz * ex - qx * ez), cz = 2 * (qx * ey - qy * ex);
  out[o] = px + u * (ex + qw * cx + (qy * cz - qz * cy));
  out[o + 1] = py + u * (ey + qw * cy + (qz * cx - qx * cz));
  out[o + 2] = pz + u * (ez + qw * cz + (qx * cy - qy * cx));
  // Rotation: the offset's mirrored through the parent's negative axes (D R D, D = the signs: its quaternion is the
  // offset's with x, y, z times the cofactor of D), then the parent's.
  const sx = rx < 0 ? -1 : 1, sy = ry < 0 ? -1 : 1, sz = rz < 0 ? -1 : 1;
  const mx = sy * sz * ax, my = sx * sz * ay, mz = sx * sy * az;
  out[o + 4] = qw * mx + qx * aw + qy * mz - qz * my;
  out[o + 5] = qw * my - qx * mz + qy * aw + qz * mx;
  out[o + 6] = qw * mz + qx * my - qy * mx + qz * aw;
  out[o + 7] = qw * aw - qx * mx - qy * my - qz * mz;
  // Columns of the offset's rotation, through the parent's ratios: their lengths are the child's axis lengths.
  const c00 = (1 - 2 * (ay * ay + az * az)) * rx, c01 = 2 * (ax * ay + aw * az) * ry, c02 = 2 * (ax * az - aw * ay) * rz;
  const c10 = 2 * (ax * ay - aw * az) * rx, c11 = (1 - 2 * (ax * ax + az * az)) * ry, c12 = 2 * (ay * az + aw * ax) * rz;
  const c20 = 2 * (ax * az + aw * ay) * rx, c21 = 2 * (ay * az - aw * ax) * ry, c22 = (1 - 2 * (ax * ax + ay * ay)) * rz;
  const n0 = Math.sqrt(c00 * c00 + c01 * c01 + c02 * c02), n1 = Math.sqrt(c10 * c10 + c11 * c11 + c12 * c12), n2 = Math.sqrt(c20 * c20 + c21 * c21 + c22 * c22);
  const k = u * (os < 0 ? -os : os);
  const l0 = k * (fx < 0 ? -fx : fx) * n0, l1 = k * (fy < 0 ? -fy : fy) * n1, l2 = k * (fz < 0 ? -fz : fz) * n2;
  const most = l0 >= l1 ? (l0 >= l2 ? l0 : l2) : l1 >= l2 ? l1 : l2, inv = most > 0 ? 1 / most : 0;
  // Signs: the parent's on the axis of the same index, the offset's factor's and its uniform scale's.
  const g = os < 0 ? -1 : 1;
  out[o + 3] = most;
  outR[ro] = (most > 0 ? l0 * inv : 1) * sx * (fx < 0 ? -1 : 1) * g;
  outR[ro + 1] = (most > 0 ? l1 * inv : 1) * sy * (fy < 0 ? -1 : 1) * g;
  outR[ro + 2] = (most > 0 ? l2 * inv : 1) * sz * (fz < 0 ? -1 : 1) * g;
  outR[ro + 3] = 0;
  // Shear: the parent's scale makes two of the offset's axes no longer perpendicular.
  const d01 = c00 * c10 + c01 * c11 + c02 * c12, d02 = c00 * c20 + c01 * c21 + c02 * c22, d12 = c10 * c20 + c11 * c21 + c12 * c22;
  return (d01 < 0 ? -d01 : d01) > SHEAR_EPSILON * n0 * n1 || (d02 < 0 ? -d02 : d02) > SHEAR_EPSILON * n0 * n2
    || (d12 < 0 ? -d12 : d12) > SHEAR_EPSILON * n1 * n2;
}

/**
 * Resolves a row of kind 1 from its parent frame (world pw at po, ratios pr at pro) into out / outR. A joint parent's
 * joint is a TRS in the parent slot's space (writeJointWorld from an identity slot, its scale the RMS of its columns as
 * for every joint parent), composed with the offset there, and the result hangs below the slot's per-axis scale.
 */
function resolveStretchRow(
  t: Attachments, row: number, pw: ArrayLike<number>, po: number, pr: ArrayLike<number>, pro: number,
  out: Float64Array, o: number, outR: Float64Array, ro: number,
): boolean {
  const src = t.source[row];
  if (src === null) return stretchCompose(t, row, pw, po, pr, pro, t.offset, row * 8, out, o, outR, ro);
  const c = t.jointScratch, m = src.model, j = t.joint[row] * 12;
  c[8] = m[j + 3]; c[9] = m[j + 7]; c[10] = m[j + 11];
  writeJointWorld(c, 0, 0, 0, 0, 1, 0, 0, 0, 1, m[j], m[j + 1], m[j + 2], m[j + 4], m[j + 5], m[j + 6], m[j + 8], m[j + 9], m[j + 10]);
  composeOffset(t, row, c, 0, c, 12);
  return stretchCompose(t, row, pw, po, pr, pro, c, 12, out, o, outR, ro);
}

/** The ratios of an unattached parent slot p: its own when it is stretch-capable, else 1. */
function slotRatios(dyn: DynamicSet, p: number): ArrayLike<number> {
  const st = dyn.st;
  return st !== null && st.capable[p] !== 0 ? st.ratios : ONE_RATIOS;
}

/** The start of slot p's ratios in slotRatios(dyn, p). */
function slotRatioOffset(dyn: DynamicSet, p: number): number {
  const st = dyn.st;
  return st !== null && st.capable[p] !== 0 ? p * STRETCH_FLOATS : 0;
}

/**
 * resolveAttachments for a table with rows of kind 1 (stretch-capable children): the same walk, with the ratio ranges of
 * the bulk path among the parent moves; rows of kind 0 are composed as resolveAttachments composes them, rows of kind 1
 * by resolveStretchRow, which also writes their child's ratios (and moves its items when the mirror flips).
 */
function resolveStretched(t: Attachments, dyn: DynamicSet): void {
  t.visited = 0; t.resolved = 0; t.sheared = 0;
  let any = t.dirtyRows > 0 || dyn.parentMoves > 0;
  dyn.parentMoves = 0;
  if (t.count === 0) return;
  const st = dyn.st!;
  const rf = dyn.rangeFirst, re = dyn.rangeEnd, sf = st.rangeFirst, se = st.rangeEnd;
  if (!any && re > rf && rf <= t.parentMax && re > t.parentMin) any = true;
  if (!any && se > sf && sf <= t.parentMax && se > t.parentMin) any = true;
  const owners = t.owners, seen = t.ownerSeen;
  for (let i = 0; i < owners.length; i++) {
    const v = owners[i].version;
    if (v !== seen[i]) { seen[i] = v; any = true; }
  }
  if (!any) return;
  ensureSlots(t, dyn.capacity);
  const order = t.order, parent = t.parent, child = t.child, rowDirty = t.dirty, dirty = dyn.dirty, src = t.source, rowSeen = t.seen;
  const rowOf = t.rowOf, world = t.world, ratios = t.worldRatios, kind = t.kind, n = t.count;
  let resolved = 0, sheared = 0;
  for (let k = 0; k < n; k++) {
    const row = order[k], p = parent[row], s = src[row];
    if (rowDirty[row] === 0 && dirty[p] === 0 && !(p >= rf && p < re) && !(p >= sf && p < se) && (s === null || s.version === rowSeen[row])) continue;
    rowDirty[row] = 0;
    if (s !== null) rowSeen[row] = s.version;
    const pr = rowOf[p], b = row * 8;
    if (kind[row] === 0) {
      // A child that cannot be stretched has a parent that cannot either: today's composition.
      parentWorld(t, dyn, row, t.chain, 64, pr >= 0 ? world : null, pr * 8);
      composeOffset(t, row, t.chain, 64, world, b);
    } else if (pr >= 0) {
      if (resolveStretchRow(t, row, world, pr * 8, ratios, pr * 4, world, b, ratios, row * 4)) sheared++;
    } else if (resolveStretchRow(t, row, dyn.transforms, p * TRANSFORM_FLOATS, slotRatios(dyn, p), slotRatioOffset(dyn, p), world, b, ratios, row * 4)) {
      sheared++;
    }
    const c = child[row], o = c * TRANSFORM_FLOATS, tr = dyn.transforms;
    tr[o] = world[b]; tr[o + 1] = world[b + 1]; tr[o + 2] = world[b + 2]; tr[o + 3] = world[b + 3];
    tr[o + 4] = world[b + 4]; tr[o + 5] = world[b + 5]; tr[o + 6] = world[b + 6]; tr[o + 7] = world[b + 7];
    if (kind[row] !== 0) setSlotRatios(dyn, c, ratios, row * 4);
    markDirty(dyn, c);
    resolved++;
  }
  t.dirtyRows = 0;
  dyn.parentMoves = 0;
  t.visited = n;
  t.resolved = resolved;
  t.sheared = sheared;
}

/** refreshChain for a table with rows of kind 1: each level composed by its kind's rule, ratios carried down the chain. */
function refreshChainStretched(t: Attachments, dyn: DynamicSet, row: number, out?: Float64Array): void {
  const rows = t.chainRows, chain = t.chain, cr = t.chainRatios;
  let n = 0;
  for (let r = row; r >= 0; r = t.parent[r] < t.slotCapacity ? t.rowOf[t.parent[r]] : -1) rows[n++] = r;
  for (let i = n - 1; i >= 0; i--) {
    const r = rows[i], o = (n - 1 - i) * 8, ro = (n - 1 - i) * 4;
    if (t.kind[r] === 0) {
      parentWorld(t, dyn, r, chain, 64, i === n - 1 ? null : chain, o - 8);
      composeOffset(t, r, chain, 64, chain, o);
      cr[ro] = 1; cr[ro + 1] = 1; cr[ro + 2] = 1; cr[ro + 3] = 0;
    } else if (i === n - 1) {
      const p = t.parent[r];
      resolveStretchRow(t, r, dyn.transforms, p * TRANSFORM_FLOATS, slotRatios(dyn, p), slotRatioOffset(dyn, p), chain, o, cr, ro);
    } else {
      resolveStretchRow(t, r, chain, o - 8, cr, ro - 4, chain, o, cr, ro);
    }
  }
  const w = t.world, b = row * 8, o = (n - 1) * 8, ro = (n - 1) * 4;
  if (out) {
    for (let k = 0; k < 8; k++) out[k] = chain[o + k];
    for (let k = 0; k < 3; k++) out[8 + k] = cr[ro + k];
    return;
  }
  for (let k = 0; k < 8; k++) w[b + k] = chain[o + k];
  for (let k = 0; k < 4; k++) t.worldRatios[row * 4 + k] = cr[ro + k];
  writeChild(t, dyn, row);
  if (t.kind[row] !== 0) setSlotRatios(dyn, t.child[row], cr, ro);
}

/**
 * The offset of a new row of kind 1 that keeps its child where it is: stretchCompose inverted. The offset point is the
 * child's position brought into the parent's frame and divided by its ratios (0 across a ratio of 0), the offset
 * rotation the parent's inverse times the child's, mirrored back through the parent's negative axes, and the axis
 * factors the child's axis lengths divided by those the parent's scale gives the offset's axes (signed as the rule
 * signs them); the offset's scale takes the largest. A joint parent's joint is then taken out of it (its TRS inverted).
 * The child's next resolve gives back its transform where the rule is exact, and its axis lengths otherwise.
 */
function keepWorldStretched(t: Attachments, dyn: DynamicSet, row: number): void {
  const p = t.parent[row], c = t.child[row], pr = t.rowOf[p], st = dyn.st!;
  const pw: ArrayLike<number> = pr >= 0 ? t.world : dyn.transforms, po = pr >= 0 ? pr * 8 : p * TRANSFORM_FLOATS;
  const prs: ArrayLike<number> = pr >= 0 ? t.worldRatios : slotRatios(dyn, p), pro = pr >= 0 ? pr * 4 : slotRatioOffset(dyn, p);
  const px = pw[po], py = pw[po + 1], pz = pw[po + 2], u = pw[po + 3], qx = -pw[po + 4], qy = -pw[po + 5], qz = -pw[po + 6], qw = pw[po + 7];
  const rx = prs[pro], ry = prs[pro + 1], rz = prs[pro + 2];
  const tr = dyn.transforms, o = c * TRANSFORM_FLOATS, cr = st.ratios, co = c * STRETCH_FLOATS;
  // The offset point: R⁻¹ (child − parent) / u, divided by the ratios.
  const dx = tr[o] - px, dy = tr[o + 1] - py, dz = tr[o + 2] - pz;
  const vx = 2 * (qy * dz - qz * dy), vy = 2 * (qz * dx - qx * dz), vz = 2 * (qx * dy - qy * dx);
  const iu = u !== 0 ? 1 / u : 0;
  const lx = (dx + qw * vx + (qy * vz - qz * vy)) * iu, ly = (dy + qw * vy + (qz * vx - qx * vz)) * iu, lz = (dz + qw * vz + (qx * vy - qy * vx)) * iu;
  const f = t.offset, b = row * 8;
  f[b] = rx !== 0 ? lx / rx : 0; f[b + 1] = ry !== 0 ? ly / ry : 0; f[b + 2] = rz !== 0 ? lz / rz : 0;
  // The rotation: parent⁻¹ · child, then mirrored back through the parent's negative axes.
  const cx = tr[o + 4], cy = tr[o + 5], cz = tr[o + 6], cw = tr[o + 7];
  const hx = qw * cx + qx * cw + qy * cz - qz * cy, hy = qw * cy - qx * cz + qy * cw + qz * cx;
  const hz = qw * cz + qx * cy - qy * cx + qz * cw, hw = qw * cw - qx * cx - qy * cy - qz * cz;
  const sx = rx < 0 ? -1 : 1, sy = ry < 0 ? -1 : 1, sz = rz < 0 ? -1 : 1;
  const ax = sy * sz * hx, ay = sx * sz * hy, az = sx * sy * hz, aw = hw;
  f[b + 4] = ax; f[b + 5] = ay; f[b + 6] = az; f[b + 7] = aw;
  // The axis factors: the child's axis lengths over those the parent's scale gives the offset's axes.
  const n0 = Math.hypot((1 - 2 * (ay * ay + az * az)) * rx, 2 * (ax * ay + aw * az) * ry, 2 * (ax * az - aw * ay) * rz);
  const n1 = Math.hypot(2 * (ax * ay - aw * az) * rx, (1 - 2 * (ax * ax + az * az)) * ry, 2 * (ay * az + aw * ax) * rz);
  const n2 = Math.hypot(2 * (ax * az + aw * ay) * rx, 2 * (ay * az - aw * ax) * ry, (1 - 2 * (ax * ax + ay * ay)) * rz);
  const uc = tr[o + 3];
  const f0 = u * n0 !== 0 ? uc * cr[co] / (u * n0) * sx : 0;
  const f1 = u * n1 !== 0 ? uc * cr[co + 1] / (u * n1) * sy : 0;
  const f2 = u * n2 !== 0 ? uc * cr[co + 2] / (u * n2) * sz : 0;
  const a0 = f0 < 0 ? -f0 : f0, a1 = f1 < 0 ? -f1 : f1, a2 = f2 < 0 ? -f2 : f2;
  const most = a0 >= a1 ? (a0 >= a2 ? a0 : a2) : a1 >= a2 ? a1 : a2;
  f[b + 3] = most;
  const a = t.offsetAxes, a4 = row * 4;
  a[a4] = most > 0 ? f0 / most : 1; a[a4 + 1] = most > 0 ? f1 / most : 1; a[a4 + 2] = most > 0 ? f2 / most : 1;
  const src = t.source[row];
  if (src === null) return;
  // A joint parent: the offset above is the joint composed with the row's offset; take the joint's TRS out of it.
  const jc = t.jointScratch, m = src.model, j = t.joint[row] * 12;
  jc[8] = m[j + 3]; jc[9] = m[j + 7]; jc[10] = m[j + 11];
  writeJointWorld(jc, 0, 0, 0, 0, 1, 0, 0, 0, 1, m[j], m[j + 1], m[j + 2], m[j + 4], m[j + 5], m[j + 6], m[j + 8], m[j + 9], m[j + 10]);
  const js = jc[3], jx = -jc[4], jy = -jc[5], jz = -jc[6], jw = jc[7];
  const ex = f[b] - jc[0], ey = f[b + 1] - jc[1], ez = f[b + 2] - jc[2];
  const wx = 2 * (jy * ez - jz * ey), wy = 2 * (jz * ex - jx * ez), wz = 2 * (jx * ey - jy * ex);
  const ij = js !== 0 ? 1 / js : 0;
  f[b] = (ex + jw * wx + (jy * wz - jz * wy)) * ij;
  f[b + 1] = (ey + jw * wy + (jz * wx - jx * wz)) * ij;
  f[b + 2] = (ez + jw * wz + (jx * wy - jy * wx)) * ij;
  f[b + 3] *= ij;
  f[b + 4] = jw * ax + jx * aw + jy * az - jz * ay;
  f[b + 5] = jw * ay - jx * az + jy * aw + jz * ax;
  f[b + 6] = jw * az + jx * ay - jy * ax + jz * aw;
  f[b + 7] = jw * aw - jx * ax - jy * ay - jz * az;
}

/** What attachments.ts runs for a table with rows of kind 1. */
export const STRETCH_ATTACHMENTS: StretchAttachments = { resolve: resolveStretched, refreshChain: refreshChainStretched, keepWorld: keepWorldStretched };

/**
 * Ratios of stretch-capable slot h written by the attachment resolver (its world under a stretched parent): queued for
 * upload when they changed, a tracked caster marked changed, the items moved to the other rows when the mirror flips.
 * Pass the source array and offset so a non-inlined call never boxes fractional ratios.
 */
function setSlotRatios(set: DynamicSet, h: number, source: Float64Array, offset: number): void {
  const rx = source[offset], ry = source[offset + 1], rz = source[offset + 2];
  const st = set.st!, r = st.ratios, o = h * STRETCH_FLOATS;
  if (r[o] === Math.fround(rx) && r[o + 1] === Math.fround(ry) && r[o + 2] === Math.fround(rz)) return;
  r[o] = rx; r[o + 1] = ry; r[o + 2] = rz;
  markStretchDirty(st, h);
  if (set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) markChanged(set, h);
  const m = mirrorOf(r, h);
  if (m !== st.mirrored[h]) setMirrored(set, h, m);
}
