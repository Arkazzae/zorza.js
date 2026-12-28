// Contact constraints: sequential impulses with substepping, extended to 3D.
// Each manifold becomes one constraint with
//   · non-penetration rows for its points, solved as a block through the
//     points' effective-mass matrix (rigid, with speculative bias for gaps;
//     soft springs in 'soft' mode),
//   · 2D Coulomb friction at the manifold centroid, clamped to μ·ΣN,
//   · twist friction about the normal, limited by μ·Σ(Nᵢ·armᵢ) + spinning·ΣN,
//   · optional rolling resistance on the two tangent axes, limited by rolling·ΣN.
// Per fixed step: prepare once; per substep: warm start, velocity passes
// ('soft' mode: biased passes, integrate, unbiased relax passes; 'ngs' mode:
// rigid passes, then integrate); after the substeps, 'ngs' mode projects
// positions; then restitution and store.
//
// Separation inside a step is tracked without re-running collision: the
// narrow-phase separation plus the Jacobian times the bodies' accumulated
// displacement (dp, dθ) since the step began.

import { SINGULAR, tangentBasis } from './math.ts';
import { MS, M_COUNT, M_FX, M_NX, M_POINTS, M_RX, M_TWIST, PS, P_IMPULSE, P_SEP, P_SPEED, P_TOTAL, P_X, type BodyStore, type ContactStore } from './store.ts';

// Constraint layout (stride CS).
const C_N = 0, C_T1 = 3, C_T2 = 6;
const C_MU = 9, C_REST = 10, C_ROLL = 11, C_SPIN = 12, C_COUNT = 13;
const C_MSCALE = 14, C_BRATE = 15, C_ISCALE = 16;
const C_MAN = 17, C_MBN = 20;
const C_RAT1 = 23, C_RAT2 = 26, C_RBT1 = 29, C_RBT2 = 32;
const C_IAT1R = 35, C_IAT2R = 38, C_IBT1R = 41, C_IBT2R = 44;
const C_MAT1 = 47, C_MAT2 = 50, C_MBT1 = 53, C_MBT2 = 56;
const C_KT = 59, C_LT1 = 62, C_LT2 = 63;
const C_IAN = 64, C_IBN = 67, C_TMASS = 70, C_LTW = 71;
const C_IAT1 = 72, C_IAT2 = 75, C_IBT1 = 78, C_IBT2 = 81, C_KR = 84, C_LR1 = 87, C_LR2 = 88;
/** 4×4 normal effective-mass matrix of the manifold, row-major. */
const C_K = 89;
/** Largest lever arm of the manifold's points about either centre of mass. */
const C_RMAX = 105;
/**
 * Stage stamp of the per-point stage values below (2·stage + useBias). The
 * bodies' displacement is fixed during the velocity passes of a stage, so
 * each point's separation, bias and scaled mass are computed on the
 * constraint's first visit in the stage and reused by the later passes.
 */
const C_STAGE = 106;
const C_POINTS = 107;
const Q_RNA = 0, Q_RNB = 3, Q_IARNA = 6, Q_IBRNB = 9, Q_MASS = 12, Q_SEP = 13, Q_RELV = 14, Q_L = 15, Q_LWS = 16, Q_MAXL = 17, Q_ARM = 18, Q_TOTAL = 19;
/** Impulse the support pass added this substep (taken back by unsupport()). */
const Q_LS = 20;
/** Stage values: separation, bias, effective mass × mass scale, impulse scale. */
const Q_S = 21, Q_BIAS = 22, Q_MM = 23, Q_IS = 24;
const CPS = 25;
export const CS = C_POINTS + 4 * CPS;

/**
 * Work counters (World.counters, cumulative since the world was made; not
 * simulation state): narrow-phase pair calls, constraints (manifolds)
 * prepared, constraint visits in the velocity passes, velocity passes.
 */
export const COUNT_NARROW = 0, COUNT_CONSTRAINTS = 1, COUNT_VISITS = 2, COUNT_PASSES = 3, COUNT_SIZE = 4;

export interface Softness { biasRate: number; massScale: number; impulseScale: number }

/** makeSoft's inputs (hertz, damping ratio, step), in an array: doubles passed to a call that is not inlined are boxed. */
export const softIn = new Float64Array(3);

/** Implicit Euler step of a spring with unit effective mass, from softIn. */
export function makeSoft(out: Softness): Softness {
  const hertz = softIn[0], zeta = softIn[1], h = softIn[2];
  const frequency = 2 * Math.PI * hertz;
  const stiffness = frequency * frequency;
  const drag = 2 * zeta * frequency + h * stiffness;
  out.biasRate = hertz === 0 ? 0 : stiffness / drag;
  const resistance = h * drag;
  out.impulseScale = hertz === 0 ? 0 : 1 / (1 + resistance);
  out.massScale = hertz === 0 ? 1 : resistance / (1 + resistance);
  return out;
}

const basis = new Float64Array(6);
const VN = new Float64Array(4);
const BI = new Float64Array(4);
const DL = new Float64Array(4);
const KU = new Float64Array(16);

// Solver parameters, set once per step (doubles are passed through this
// array rather than as call arguments, which V8 would box).
export const P_H = 0, P_INVH = 1, P_SLOP = 2, P_MAXPUSH = 3, P_BLEND = 4, P_TOL = 5, P_BETA = 6, P_MAXCORR = 7,
  P_HERTZ = 8, P_ZETA = 9, P_BAUMGARTE = 10, P_REST_THRESHOLD = 11, P_RIGID = 12, P_UPX = 13, P_UPY = 14, P_UPZ = 15;

export class ContactSolver {
  readonly prm = new Float64Array(16);
  /** Largest velocity change of the last solve() pass. */
  readonly res = new Float64Array(1);
  capacity: number;
  data: Float64Array;
  /** bodyA, bodyB, manifold per constraint. */
  idx: Int32Array;
  count = 0;
  /** Projected Gauss–Seidel sweeps over a manifold's normal rows per pass. */
  sweeps = 4;
  /** Constraints visited by the last solve() call. */
  visited = 0;
  /** Current stage (see beginStage); stamps the per-point stage values. */
  private stage = 0;
  /**
   * Work counters, cumulative, owned by the world (World.counters): COUNT_*
   * indices below. Not simulation state.
   */
  work: Float64Array = new Float64Array(COUNT_SIZE);
  private readonly soft: Softness = { biasRate: 0, massScale: 1, impulseScale: 0 };
  private readonly softStatic: Softness = { biasRate: 0, massScale: 1, impulseScale: 0 };

  constructor(capacity: number) {
    this.capacity = capacity;
    this.data = new Float64Array(capacity * CS);
    this.idx = new Int32Array(capacity * 3);
  }

  /** Follows the manifold pool when it grows (scratch only: rebuilt every step). */
  resize(capacity: number): void {
    if (capacity === this.capacity) return;
    this.capacity = capacity;
    this.data = new Float64Array(capacity * CS);
    this.idx = new Int32Array(capacity * 3);
  }

  private prepareSoftness(): void {
    const P = this.prm;
    const h = P[P_H], hertz = P[P_HERTZ], zeta = P[P_ZETA], baumgarte = P[P_BAUMGARTE];
    if (hertz > 0) {
      const contactHertz = Math.min(hertz, 0.25 / h);
      softIn[0] = contactHertz; softIn[1] = zeta; softIn[2] = h;
      makeSoft(this.soft);
      softIn[0] = 2 * contactHertz;
      makeSoft(this.softStatic);
      // 'rigid' mode keeps these coefficients for the push-out only (rows
      // are rigid inside the slop band, see solve()).
    } else {
      // Rigid rows; penetration is removed at a fixed fraction per substep.
      this.soft.biasRate = baumgarte / h; this.soft.massScale = 1; this.soft.impulseScale = 0;
      this.softStatic.biasRate = baumgarte / h; this.softStatic.massScale = 1; this.softStatic.impulseScale = 0;
    }
  }

  /** Builds constraints for the manifolds listed in `manifolds[0..n)`. */
  prepare(B: BodyStore, K: ContactStore, manifolds: Int32Array, n: number): void {
    if (n === 0) { this.count = 0; return; }
    this.prepareSoftness();
    const d = this.data, idx = this.idx;
    const M = K.mdata;
    const pos = B.pos, vel = B.vel, mv = B.invMassVec, iw = B.invInertiaWorld;
    if (n > this.capacity) n = this.capacity;
    this.count = n;
    this.work[COUNT_CONSTRAINTS] += n;
    for (let c = 0; c < n; c++) {
      const m = manifolds[c];
      const k = K.mowner[m];
      const iA = K.bodyA[k], iB = K.bodyB[k];
      idx[3 * c] = iA; idx[3 * c + 1] = iB; idx[3 * c + 2] = m;
      const o = c * CS, mo = m * MS;
      const nx = M[mo + M_NX], ny = M[mo + M_NX + 1], nz = M[mo + M_NX + 2];
      d[o + C_N] = nx; d[o + C_N + 1] = ny; d[o + C_N + 2] = nz;
      tangentBasis(basis, 0, d, o + C_N);
      const t1x = basis[0], t1y = basis[1], t1z = basis[2], t2x = basis[3], t2y = basis[4], t2z = basis[5];
      d[o + C_T1] = t1x; d[o + C_T1 + 1] = t1y; d[o + C_T1 + 2] = t1z;
      d[o + C_T2] = t2x; d[o + C_T2 + 1] = t2y; d[o + C_T2 + 2] = t2z;
      const ka = 4 * k;
      d[o + C_MU] = K.material[ka];
      d[o + C_REST] = K.material[ka + 1];
      d[o + C_ROLL] = K.material[ka + 2];
      d[o + C_SPIN] = K.material[ka + 3];
      const count = M[mo + M_COUNT];
      d[o + C_COUNT] = count;
      d[o + C_STAGE] = -1;
      const max = mv[3 * iA], may = mv[3 * iA + 1], maz = mv[3 * iA + 2];
      const mbx = mv[3 * iB], mby = mv[3 * iB + 1], mbz = mv[3 * iB + 2];
      const a0 = iw[6 * iA], a1 = iw[6 * iA + 1], a2 = iw[6 * iA + 2], a3 = iw[6 * iA + 3], a4 = iw[6 * iA + 4], a5 = iw[6 * iA + 5];
      const b0 = iw[6 * iB], b1 = iw[6 * iB + 1], b2 = iw[6 * iB + 2], b3 = iw[6 * iB + 3], b4 = iw[6 * iB + 4], b5 = iw[6 * iB + 5];
      const staticA = max === 0 && may === 0 && maz === 0 && a0 === 0 && a1 === 0 && a2 === 0;
      const staticB = mbx === 0 && mby === 0 && mbz === 0 && b0 === 0 && b1 === 0 && b2 === 0;
      const s = staticA || staticB ? this.softStatic : this.soft;
      d[o + C_MSCALE] = s.massScale; d[o + C_BRATE] = s.biasRate; d[o + C_ISCALE] = s.impulseScale;
      d[o + C_MAN] = max * nx; d[o + C_MAN + 1] = may * ny; d[o + C_MAN + 2] = maz * nz;
      d[o + C_MBN] = mbx * nx; d[o + C_MBN + 1] = mby * ny; d[o + C_MBN + 2] = mbz * nz;
      const linN = nx * nx * (max + mbx) + ny * ny * (may + mby) + nz * nz * (maz + mbz);
      const xA = pos[3 * iA], yA = pos[3 * iA + 1], zA = pos[3 * iA + 2];
      const xB = pos[3 * iB], yB = pos[3 * iB + 1], zB = pos[3 * iB + 2];
      const vAx = vel[6 * iA], vAy = vel[6 * iA + 1], vAz = vel[6 * iA + 2], wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5];
      const vBx = vel[6 * iB], vBy = vel[6 * iB + 1], vBz = vel[6 * iB + 2], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      // Centroid of the points: friction anchor.
      let cx = 0, cy = 0, cz = 0;
      for (let j = 0; j < count; j++) {
        const p = mo + M_POINTS + j * PS;
        cx += M[p]; cy += M[p + 1]; cz += M[p + 2];
      }
      const inv = count > 0 ? 1 / count : 0;
      cx *= inv; cy *= inv; cz *= inv;
      let rmax2 = 0;
      for (let j = 0; j < count; j++) {
        const p = mo + M_POINTS + j * PS;
        const q = o + C_POINTS + j * CPS;
        const px = M[p + P_X], py = M[p + P_X + 1], pz = M[p + P_X + 2];
        const rax = px - xA, ray = py - yA, raz = pz - zA;
        const rbx = px - xB, rby = py - yB, rbz = pz - zB;
        const nax = ray * nz - raz * ny, nay = raz * nx - rax * nz, naz = rax * ny - ray * nx;
        const nbx = rby * nz - rbz * ny, nby = rbz * nx - rbx * nz, nbz = rbx * ny - rby * nx;
        const iax = a0 * nax + a3 * nay + a4 * naz, iay = a3 * nax + a1 * nay + a5 * naz, iaz = a4 * nax + a5 * nay + a2 * naz;
        const ibx = b0 * nbx + b3 * nby + b4 * nbz, iby = b3 * nbx + b1 * nby + b5 * nbz, ibz = b4 * nbx + b5 * nby + b2 * nbz;
        d[q + Q_RNA] = nax; d[q + Q_RNA + 1] = nay; d[q + Q_RNA + 2] = naz;
        d[q + Q_RNB] = nbx; d[q + Q_RNB + 1] = nby; d[q + Q_RNB + 2] = nbz;
        d[q + Q_IARNA] = iax; d[q + Q_IARNA + 1] = iay; d[q + Q_IARNA + 2] = iaz;
        d[q + Q_IBRNB] = ibx; d[q + Q_IBRNB + 1] = iby; d[q + Q_IBRNB + 2] = ibz;
        const kn = linN + nax * iax + nay * iay + naz * iaz + nbx * ibx + nby * iby + nbz * ibz;
        d[q + Q_MASS] = kn > 0 ? 1 / kn : 0;
        d[q + Q_SEP] = M[p + P_SEP];
        d[q + Q_RELV] = nx * (vBx - vAx) + ny * (vBy - vAy) + nz * (vBz - vAz) + wBx * nbx + wBy * nby + wBz * nbz - wAx * nax - wAy * nay - wAz * naz;
        d[q + Q_L] = M[p + P_IMPULSE];
        d[q + Q_LWS] = 0;
        d[q + Q_MAXL] = 0;
        d[q + Q_TOTAL] = 0;
        const ex = px - cx, ey = py - cy, ez = pz - cz;
        const en = ex * nx + ey * ny + ez * nz;
        const fx = ex - en * nx, fy = ey - en * ny, fz = ez - en * nz;
        d[q + Q_ARM] = Math.sqrt(fx * fx + fy * fy + fz * fz);
        const ra2 = rax * rax + ray * ray + raz * raz, rb2 = rbx * rbx + rby * rby + rbz * rbz;
        const r2 = ra2 > rb2 ? ra2 : rb2;
        if (r2 > rmax2) rmax2 = r2;
      }
      d[o + C_RMAX] = Math.sqrt(rmax2);
      // Coupling between the normal rows: K_ij = J_i · M⁻¹ · J_jᵀ.
      for (let i = 0; i < count; i++) {
        const qi = o + C_POINTS + i * CPS;
        for (let j = i; j < count; j++) {
          const qj = o + C_POINTS + j * CPS;
          const kij = linN
            + d[qi + Q_RNA] * d[qj + Q_IARNA] + d[qi + Q_RNA + 1] * d[qj + Q_IARNA + 1] + d[qi + Q_RNA + 2] * d[qj + Q_IARNA + 2]
            + d[qi + Q_RNB] * d[qj + Q_IBRNB] + d[qi + Q_RNB + 1] * d[qj + Q_IBRNB + 1] + d[qi + Q_RNB + 2] * d[qj + Q_IBRNB + 2];
          d[o + C_K + 4 * i + j] = kij;
          d[o + C_K + 4 * j + i] = kij;
        }
      }
      // Friction at the centroid.
      const rax = cx - xA, ray = cy - yA, raz = cz - zA;
      const rbx = cx - xB, rby = cy - yB, rbz = cz - zB;
      const a1x = ray * t1z - raz * t1y, a1y = raz * t1x - rax * t1z, a1z = rax * t1y - ray * t1x;
      const a2x = ray * t2z - raz * t2y, a2y = raz * t2x - rax * t2z, a2z = rax * t2y - ray * t2x;
      const b1x = rby * t1z - rbz * t1y, b1y = rbz * t1x - rbx * t1z, b1z = rbx * t1y - rby * t1x;
      const b2x = rby * t2z - rbz * t2y, b2y = rbz * t2x - rbx * t2z, b2z = rbx * t2y - rby * t2x;
      d[o + C_RAT1] = a1x; d[o + C_RAT1 + 1] = a1y; d[o + C_RAT1 + 2] = a1z;
      d[o + C_RAT2] = a2x; d[o + C_RAT2 + 1] = a2y; d[o + C_RAT2 + 2] = a2z;
      d[o + C_RBT1] = b1x; d[o + C_RBT1 + 1] = b1y; d[o + C_RBT1 + 2] = b1z;
      d[o + C_RBT2] = b2x; d[o + C_RBT2 + 1] = b2y; d[o + C_RBT2 + 2] = b2z;
      const ia1x = a0 * a1x + a3 * a1y + a4 * a1z, ia1y = a3 * a1x + a1 * a1y + a5 * a1z, ia1z = a4 * a1x + a5 * a1y + a2 * a1z;
      const ia2x = a0 * a2x + a3 * a2y + a4 * a2z, ia2y = a3 * a2x + a1 * a2y + a5 * a2z, ia2z = a4 * a2x + a5 * a2y + a2 * a2z;
      const ib1x = b0 * b1x + b3 * b1y + b4 * b1z, ib1y = b3 * b1x + b1 * b1y + b5 * b1z, ib1z = b4 * b1x + b5 * b1y + b2 * b1z;
      const ib2x = b0 * b2x + b3 * b2y + b4 * b2z, ib2y = b3 * b2x + b1 * b2y + b5 * b2z, ib2z = b4 * b2x + b5 * b2y + b2 * b2z;
      d[o + C_IAT1R] = ia1x; d[o + C_IAT1R + 1] = ia1y; d[o + C_IAT1R + 2] = ia1z;
      d[o + C_IAT2R] = ia2x; d[o + C_IAT2R + 1] = ia2y; d[o + C_IAT2R + 2] = ia2z;
      d[o + C_IBT1R] = ib1x; d[o + C_IBT1R + 1] = ib1y; d[o + C_IBT1R + 2] = ib1z;
      d[o + C_IBT2R] = ib2x; d[o + C_IBT2R + 1] = ib2y; d[o + C_IBT2R + 2] = ib2z;
      d[o + C_MAT1] = max * t1x; d[o + C_MAT1 + 1] = may * t1y; d[o + C_MAT1 + 2] = maz * t1z;
      d[o + C_MAT2] = max * t2x; d[o + C_MAT2 + 1] = may * t2y; d[o + C_MAT2 + 2] = maz * t2z;
      d[o + C_MBT1] = mbx * t1x; d[o + C_MBT1 + 1] = mby * t1y; d[o + C_MBT1 + 2] = mbz * t1z;
      d[o + C_MBT2] = mbx * t2x; d[o + C_MBT2 + 1] = mby * t2y; d[o + C_MBT2 + 2] = mbz * t2z;
      const k11 = t1x * t1x * (max + mbx) + t1y * t1y * (may + mby) + t1z * t1z * (maz + mbz)
        + a1x * ia1x + a1y * ia1y + a1z * ia1z + b1x * ib1x + b1y * ib1y + b1z * ib1z;
      const k12 = t1x * t2x * (max + mbx) + t1y * t2y * (may + mby) + t1z * t2z * (maz + mbz)
        + a1x * ia2x + a1y * ia2y + a1z * ia2z + b1x * ib2x + b1y * ib2y + b1z * ib2z;
      const k22 = t2x * t2x * (max + mbx) + t2y * t2y * (may + mby) + t2z * t2z * (maz + mbz)
        + a2x * ia2x + a2y * ia2y + a2z * ia2z + b2x * ib2x + b2y * ib2y + b2z * ib2z;
      const det = k11 * k22 - k12 * k12;
      if (det > 0) {
        const id = 1 / det;
        d[o + C_KT] = k22 * id; d[o + C_KT + 1] = -k12 * id; d[o + C_KT + 2] = k11 * id;
      } else {
        d[o + C_KT] = k11 > 0 ? 1 / k11 : 0; d[o + C_KT + 1] = 0; d[o + C_KT + 2] = k22 > 0 ? 1 / k22 : 0;
      }
      const Fx = M[mo + M_FX], Fy = M[mo + M_FX + 1], Fz = M[mo + M_FX + 2];
      d[o + C_LT1] = Fx * t1x + Fy * t1y + Fz * t1z;
      d[o + C_LT2] = Fx * t2x + Fy * t2y + Fz * t2z;
      // Twist about the normal.
      const ianx = a0 * nx + a3 * ny + a4 * nz, iany = a3 * nx + a1 * ny + a5 * nz, ianz = a4 * nx + a5 * ny + a2 * nz;
      const ibnx = b0 * nx + b3 * ny + b4 * nz, ibny = b3 * nx + b1 * ny + b5 * nz, ibnz = b4 * nx + b5 * ny + b2 * nz;
      d[o + C_IAN] = ianx; d[o + C_IAN + 1] = iany; d[o + C_IAN + 2] = ianz;
      d[o + C_IBN] = ibnx; d[o + C_IBN + 1] = ibny; d[o + C_IBN + 2] = ibnz;
      const kt = nx * (ianx + ibnx) + ny * (iany + ibny) + nz * (ianz + ibnz);
      d[o + C_TMASS] = kt > 0 ? 1 / kt : 0;
      d[o + C_LTW] = M[mo + M_TWIST];
      // Rolling resistance on the tangent axes.
      if (d[o + C_ROLL] > 0) {
        const p1x = a0 * t1x + a3 * t1y + a4 * t1z, p1y = a3 * t1x + a1 * t1y + a5 * t1z, p1z = a4 * t1x + a5 * t1y + a2 * t1z;
        const p2x = a0 * t2x + a3 * t2y + a4 * t2z, p2y = a3 * t2x + a1 * t2y + a5 * t2z, p2z = a4 * t2x + a5 * t2y + a2 * t2z;
        const q1x = b0 * t1x + b3 * t1y + b4 * t1z, q1y = b3 * t1x + b1 * t1y + b5 * t1z, q1z = b4 * t1x + b5 * t1y + b2 * t1z;
        const q2x = b0 * t2x + b3 * t2y + b4 * t2z, q2y = b3 * t2x + b1 * t2y + b5 * t2z, q2z = b4 * t2x + b5 * t2y + b2 * t2z;
        d[o + C_IAT1] = p1x; d[o + C_IAT1 + 1] = p1y; d[o + C_IAT1 + 2] = p1z;
        d[o + C_IAT2] = p2x; d[o + C_IAT2 + 1] = p2y; d[o + C_IAT2 + 2] = p2z;
        d[o + C_IBT1] = q1x; d[o + C_IBT1 + 1] = q1y; d[o + C_IBT1 + 2] = q1z;
        d[o + C_IBT2] = q2x; d[o + C_IBT2 + 1] = q2y; d[o + C_IBT2 + 2] = q2z;
        const r11 = t1x * (p1x + q1x) + t1y * (p1y + q1y) + t1z * (p1z + q1z);
        const r12 = t1x * (p2x + q2x) + t1y * (p2y + q2y) + t1z * (p2z + q2z);
        const r22 = t2x * (p2x + q2x) + t2y * (p2y + q2y) + t2z * (p2z + q2z);
        const rd = r11 * r22 - r12 * r12;
        if (rd > SINGULAR * (r11 * r22)) { const id = 1 / rd; d[o + C_KR] = r22 * id; d[o + C_KR + 1] = -r12 * id; d[o + C_KR + 2] = r11 * id; }
        else {
          // A locked axis leaves at most one rolling direction. R⁺ = R / trace(R)² for rank one.
          const trace = r11 + r22, scale = trace > 0 ? 1 / (trace * trace) : 0;
          d[o + C_KR] = r11 * scale; d[o + C_KR + 1] = r12 * scale; d[o + C_KR + 2] = r22 * scale;
        }
        const Rx = M[mo + M_RX], Ry = M[mo + M_RX + 1], Rz = M[mo + M_RX + 2];
        d[o + C_LR1] = Rx * t1x + Ry * t1y + Rz * t1z;
        d[o + C_LR2] = Rx * t2x + Ry * t2y + Rz * t2z;
      } else {
        d[o + C_LR1] = 0; d[o + C_LR2] = 0;
      }
    }
  }

  /**
   * Applies last substep's impulses. Records the warm-start impulse the soft
   * rows exempt from their leak: the manifold's mean (meanShare) or each
   * point's own value.
   */
  warmStart(B: BodyStore, meanShare: boolean): void {
    const d = this.data, idx = this.idx, vel = B.vel;
    for (let c = 0; c < this.count; c++) {
      const o = c * CS;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      let vAx = vel[6 * iA], vAy = vel[6 * iA + 1], vAz = vel[6 * iA + 2], wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5];
      let vBx = vel[6 * iB], vBy = vel[6 * iB + 1], vBz = vel[6 * iB + 2], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      const count = d[o + C_COUNT];
      let mean = 0;
      if (meanShare) {
        for (let j = 0; j < count; j++) mean += d[o + C_POINTS + j * CPS + Q_L];
        mean /= count;
      }
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const l = d[q + Q_L];
        d[q + Q_LWS] = meanShare ? mean : l;
        vAx -= d[o + C_MAN] * l; vAy -= d[o + C_MAN + 1] * l; vAz -= d[o + C_MAN + 2] * l;
        wAx -= d[q + Q_IARNA] * l; wAy -= d[q + Q_IARNA + 1] * l; wAz -= d[q + Q_IARNA + 2] * l;
        vBx += d[o + C_MBN] * l; vBy += d[o + C_MBN + 1] * l; vBz += d[o + C_MBN + 2] * l;
        wBx += d[q + Q_IBRNB] * l; wBy += d[q + Q_IBRNB + 1] * l; wBz += d[q + Q_IBRNB + 2] * l;
      }
      const l1 = d[o + C_LT1], l2 = d[o + C_LT2];
      vAx -= d[o + C_MAT1] * l1 + d[o + C_MAT2] * l2; vAy -= d[o + C_MAT1 + 1] * l1 + d[o + C_MAT2 + 1] * l2; vAz -= d[o + C_MAT1 + 2] * l1 + d[o + C_MAT2 + 2] * l2;
      wAx -= d[o + C_IAT1R] * l1 + d[o + C_IAT2R] * l2; wAy -= d[o + C_IAT1R + 1] * l1 + d[o + C_IAT2R + 1] * l2; wAz -= d[o + C_IAT1R + 2] * l1 + d[o + C_IAT2R + 2] * l2;
      vBx += d[o + C_MBT1] * l1 + d[o + C_MBT2] * l2; vBy += d[o + C_MBT1 + 1] * l1 + d[o + C_MBT2 + 1] * l2; vBz += d[o + C_MBT1 + 2] * l1 + d[o + C_MBT2 + 2] * l2;
      wBx += d[o + C_IBT1R] * l1 + d[o + C_IBT2R] * l2; wBy += d[o + C_IBT1R + 1] * l1 + d[o + C_IBT2R + 1] * l2; wBz += d[o + C_IBT1R + 2] * l1 + d[o + C_IBT2R + 2] * l2;
      const lt = d[o + C_LTW];
      wAx -= d[o + C_IAN] * lt; wAy -= d[o + C_IAN + 1] * lt; wAz -= d[o + C_IAN + 2] * lt;
      wBx += d[o + C_IBN] * lt; wBy += d[o + C_IBN + 1] * lt; wBz += d[o + C_IBN + 2] * lt;
      const r1 = d[o + C_LR1], r2 = d[o + C_LR2];
      if (r1 !== 0 || r2 !== 0) {
        wAx -= d[o + C_IAT1] * r1 + d[o + C_IAT2] * r2; wAy -= d[o + C_IAT1 + 1] * r1 + d[o + C_IAT2 + 1] * r2; wAz -= d[o + C_IAT1 + 2] * r1 + d[o + C_IAT2 + 2] * r2;
        wBx += d[o + C_IBT1] * r1 + d[o + C_IBT2] * r2; wBy += d[o + C_IBT1 + 1] * r1 + d[o + C_IBT2 + 1] * r2; wBz += d[o + C_IBT1 + 2] * r1 + d[o + C_IBT2 + 2] * r2;
      }
      vel[6 * iA] = vAx; vel[6 * iA + 1] = vAy; vel[6 * iA + 2] = vAz; vel[6 * iA + 3] = wAx; vel[6 * iA + 4] = wAy; vel[6 * iA + 5] = wAz;
      vel[6 * iB] = vBx; vel[6 * iB + 1] = vBy; vel[6 * iB + 2] = vBz; vel[6 * iB + 3] = wBx; vel[6 * iB + 4] = wBy; vel[6 * iB + 5] = wBz;
    }
  }

  /**
   * Starts a stage: a run of velocity passes during which the bodies'
   * displacement (B.delta) does not change. Call before each such run.
   */
  beginStage(): void { this.stage++; }

  /**
   * Separation, bias and scaled mass of constraint c's points for the current
   * stage (they depend on the displacement only), into Q_S, Q_BIAS, Q_MM, Q_IS.
   * Marks bodies whose contact is pushed out (useBias).
   */
  private stageValues(c: number, delta: Float64Array, useBias: boolean): void {
    const d = this.data, idx = this.idx, P = this.prm;
    const invH = P[P_INVH], slop = P[P_SLOP], maxPush = P[P_MAXPUSH];
    const rigidRows = P[P_RIGID] !== 0;
    const pushMark = this.pushMark;
    const o = c * CS;
    const iA = idx[3 * c], iB = idx[3 * c + 1];
    d[o + C_STAGE] = 2 * this.stage + (useBias ? 1 : 0);
    const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
    const dpx = delta[6 * iB] - delta[6 * iA], dpy = delta[6 * iB + 1] - delta[6 * iA + 1], dpz = delta[6 * iB + 2] - delta[6 * iA + 2];
    const dAx = delta[6 * iA + 3], dAy = delta[6 * iA + 4], dAz = delta[6 * iA + 5];
    const dBx = delta[6 * iB + 3], dBy = delta[6 * iB + 4], dBz = delta[6 * iB + 5];
    const dpn = dpx * nx + dpy * ny + dpz * nz;
    const mScale = d[o + C_MSCALE], bRate = d[o + C_BRATE], iScale = d[o + C_ISCALE];
    const count = d[o + C_COUNT];
    for (let j = 0; j < count; j++) {
      const q = o + C_POINTS + j * CPS;
      const s = d[q + Q_SEP] + dpn + dBx * d[q + Q_RNB] + dBy * d[q + Q_RNB + 1] + dBz * d[q + Q_RNB + 2] - dAx * d[q + Q_RNA] - dAy * d[q + Q_RNA + 1] - dAz * d[q + Q_RNA + 2];
      let bias = 0, ms = 1, is = 0;
      if (s > 0) {
        bias = s * invH;
      } else if (useBias) {
        const sb = s + slop;
        if (sb < 0) {
          // Overlap beyond the slop is pushed out softly (mass-scaled spring:
          // well conditioned at large mass ratios); within the slop the row is rigid.
          bias = bRate * sb; if (bias < -maxPush) bias = -maxPush;
          if (bias < 0) { pushMark[iA] = 1; pushMark[iB] = 1; }
          ms = mScale; is = rigidRows ? 0 : iScale;
        } else if (!rigidRows) { ms = mScale; is = iScale; }
      }
      d[q + Q_S] = s; d[q + Q_BIAS] = bias; d[q + Q_MM] = d[q + Q_MASS] * ms; d[q + Q_IS] = is;
    }
  }

  /**
   * One Gauss–Seidel pass. With `useBias`, applies soft position correction. With `accumulate`, adds this
   * substep's impulses to the totals reported in events.
   */
  solve(B: BodyStore, useBias: boolean, accumulate: boolean, reverse: boolean, active: Uint8Array | null, changed: Uint8Array | null): void {
    const d = this.data, idx = this.idx, vel = B.vel, delta = B.delta, P = this.prm;
    const blend = P[P_BLEND], tol = P[P_TOL];
    const nc = this.count;
    const stamp = 2 * this.stage + (useBias ? 1 : 0);
    let maxDv = 0, visited = 0;
    for (let ci = 0; ci < nc; ci++) {
      const c = reverse ? nc - 1 - ci : ci;
      const o = c * CS;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      // Later relax passes only revisit constraints next to bodies that changed.
      if (active !== null && active[iA] === 0 && active[iB] === 0) continue;
      visited++;
      if (d[o + C_STAGE] !== stamp) this.stageValues(c, delta, useBias);
      let vAx = vel[6 * iA], vAy = vel[6 * iA + 1], vAz = vel[6 * iA + 2], wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5];
      let vBx = vel[6 * iB], vBy = vel[6 * iB + 1], vBz = vel[6 * iB + 2], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      const v0Ax = vAx, v0Ay = vAy, v0Az = vAz, w0Ax = wAx, w0Ay = wAy, w0Az = wAz;
      const v0Bx = vBx, v0By = vBy, v0Bz = vBz, w0Bx = wBx, w0By = wBy, w0Bz = wBz;
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const manx = d[o + C_MAN], many = d[o + C_MAN + 1], manz = d[o + C_MAN + 2];
      const mbnx = d[o + C_MBN], mbny = d[o + C_MBN + 1], mbnz = d[o + C_MBN + 2];
      const count = d[o + C_COUNT];
      // Normal rows as a block: velocities at the points once, then a few
      // projected Gauss–Seidel sweeps on the point velocities through K, so
      // the impulse split between points does not depend on solve order.
      const lin = nx * (vBx - vAx) + ny * (vBy - vAy) + nz * (vBz - vAz);
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const vn0 = lin + wBx * d[q + Q_RNB] + wBy * d[q + Q_RNB + 1] + wBz * d[q + Q_RNB + 2] - wAx * d[q + Q_RNA] - wAy * d[q + Q_RNA + 1] - wAz * d[q + Q_RNA + 2];
        VN[j] = vn0;
      }
      const sweeps = count === 1 ? 1 : this.sweeps;
      if (count === 4) {
        // Four points (a face): the block sweeps in registers. Slot a holds
        // point p_a (reversed for reverse passes), so the arithmetic is that
        // of the general loop below.
        const p0 = reverse ? 3 : 0, p1 = reverse ? 2 : 1, p2 = reverse ? 1 : 2, p3 = reverse ? 0 : 3;
        const q0 = o + C_POINTS + p0 * CPS, q1 = o + C_POINTS + p1 * CPS, q2 = o + C_POINTS + p2 * CPS, q3 = o + C_POINTS + p3 * CPS;
        const kb = o + C_K;
        const k00 = d[kb + 5 * p0], k11 = d[kb + 5 * p1], k22 = d[kb + 5 * p2], k33 = d[kb + 5 * p3];
        const k01 = d[kb + 4 * p0 + p1], k02 = d[kb + 4 * p0 + p2], k03 = d[kb + 4 * p0 + p3];
        const k12 = d[kb + 4 * p1 + p2], k13 = d[kb + 4 * p1 + p3], k23 = d[kb + 4 * p2 + p3];
        const m0 = d[q0 + Q_MM], m1 = d[q1 + Q_MM], m2 = d[q2 + Q_MM], m3 = d[q3 + Q_MM];
        const b0 = d[q0 + Q_BIAS], b1 = d[q1 + Q_BIAS], b2 = d[q2 + Q_BIAS], b3 = d[q3 + Q_BIAS];
        const s0 = d[q0 + Q_IS], s1 = d[q1 + Q_IS], s2 = d[q2 + Q_IS], s3 = d[q3 + Q_IS];
        const w0 = blend * d[q0 + Q_LWS], w1 = blend * d[q1 + Q_LWS], w2 = blend * d[q2 + Q_LWS], w3 = blend * d[q3 + Q_LWS];
        let v0 = VN[p0], v1 = VN[p1], v2 = VN[p2], v3 = VN[p3];
        let l0 = d[q0 + Q_L], l1 = d[q1 + Q_L], l2 = d[q2 + Q_L], l3 = d[q3 + Q_L];
        let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
        if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0) {
          // Rigid rows (no impulse leak): the leak term is an exact zero
          // (accumulated impulses are never −0), so it is left out.
          for (let it = 0; it < sweeps; it++) {
            let nl = l0 - m0 * (v0 + b0);
            if (nl < 0) nl = 0;
            let dl = nl - l0;
            if (dl !== 0) { l0 = nl; a0 += dl; v0 += k00 * dl; v1 += k01 * dl; v2 += k02 * dl; v3 += k03 * dl; }
            nl = l1 - m1 * (v1 + b1);
            if (nl < 0) nl = 0;
            dl = nl - l1;
            if (dl !== 0) { l1 = nl; a1 += dl; v0 += k01 * dl; v1 += k11 * dl; v2 += k12 * dl; v3 += k13 * dl; }
            nl = l2 - m2 * (v2 + b2);
            if (nl < 0) nl = 0;
            dl = nl - l2;
            if (dl !== 0) { l2 = nl; a2 += dl; v0 += k02 * dl; v1 += k12 * dl; v2 += k22 * dl; v3 += k23 * dl; }
            nl = l3 - m3 * (v3 + b3);
            if (nl < 0) nl = 0;
            dl = nl - l3;
            if (dl !== 0) { l3 = nl; a3 += dl; v0 += k03 * dl; v1 += k13 * dl; v2 += k23 * dl; v3 += k33 * dl; }
          }
        } else for (let it = 0; it < sweeps; it++) {
          let nl = l0 - m0 * (v0 + b0) - s0 * (l0 - w0);
          if (nl < 0) nl = 0;
          let dl = nl - l0;
          if (dl !== 0) { l0 = nl; a0 += dl; v0 += k00 * dl; v1 += k01 * dl; v2 += k02 * dl; v3 += k03 * dl; }
          nl = l1 - m1 * (v1 + b1) - s1 * (l1 - w1);
          if (nl < 0) nl = 0;
          dl = nl - l1;
          if (dl !== 0) { l1 = nl; a1 += dl; v0 += k01 * dl; v1 += k11 * dl; v2 += k12 * dl; v3 += k13 * dl; }
          nl = l2 - m2 * (v2 + b2) - s2 * (l2 - w2);
          if (nl < 0) nl = 0;
          dl = nl - l2;
          if (dl !== 0) { l2 = nl; a2 += dl; v0 += k02 * dl; v1 += k12 * dl; v2 += k22 * dl; v3 += k23 * dl; }
          nl = l3 - m3 * (v3 + b3) - s3 * (l3 - w3);
          if (nl < 0) nl = 0;
          dl = nl - l3;
          if (dl !== 0) { l3 = nl; a3 += dl; v0 += k03 * dl; v1 += k13 * dl; v2 += k23 * dl; v3 += k33 * dl; }
        }
        d[q0 + Q_L] = l0; d[q1 + Q_L] = l1; d[q2 + Q_L] = l2; d[q3 + Q_L] = l3;
        DL[p0] = a0; DL[p1] = a1; DL[p2] = a2; DL[p3] = a3;
      } else if (count === 1) {
        // One point: one sweep.
        const q = o + C_POINTS;
        const l = d[q + Q_L], is = d[q + Q_IS];
        let nl = is === 0 ? l - d[q + Q_MM] * (VN[0] + d[q + Q_BIAS]) : l - d[q + Q_MM] * (VN[0] + d[q + Q_BIAS]) - is * (l - blend * d[q + Q_LWS]);
        if (nl < 0) nl = 0;
        const dl = nl - l;
        if (dl !== 0) d[q + Q_L] = nl;
        DL[0] = dl === 0 ? 0 : dl;
      } else {
        for (let j = 0; j < count; j++) DL[j] = 0;
        for (let it = 0; it < sweeps; it++) {
          for (let ji = 0; ji < count; ji++) {
            const j = reverse ? count - 1 - ji : ji;
            const q = o + C_POINTS + j * CPS;
            const l = d[q + Q_L];
            let nl = l - d[q + Q_MM] * (VN[j] + d[q + Q_BIAS]) - d[q + Q_IS] * (l - blend * d[q + Q_LWS]);
            if (nl < 0) nl = 0;
            const dl = nl - l;
            if (dl === 0) continue;
            d[q + Q_L] = nl;
            DL[j] += dl;
            const kr = o + C_K + 4 * j;
            for (let k = 0; k < count; k++) VN[k] += d[kr + k] * dl;
          }
        }
      }
      let total = 0, armTotal = 0;
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const dl = DL[j];
        if (dl !== 0) {
          vAx -= manx * dl; vAy -= many * dl; vAz -= manz * dl;
          wAx -= d[q + Q_IARNA] * dl; wAy -= d[q + Q_IARNA + 1] * dl; wAz -= d[q + Q_IARNA + 2] * dl;
          vBx += mbnx * dl; vBy += mbny * dl; vBz += mbnz * dl;
          wBx += d[q + Q_IBRNB] * dl; wBy += d[q + Q_IBRNB + 1] * dl; wBz += d[q + Q_IBRNB + 2] * dl;
          if (dl > d[q + Q_MAXL]) d[q + Q_MAXL] = dl;
        }
        const nl = d[q + Q_L];
        total += nl;
        armTotal += nl * d[q + Q_ARM];
        if (accumulate) d[q + Q_TOTAL] += nl;
      }
      // Friction at the centroid, Coulomb disc.
      const mu = d[o + C_MU];
      {
        const t1x = d[o + C_T1], t1y = d[o + C_T1 + 1], t1z = d[o + C_T1 + 2];
        const t2x = d[o + C_T2], t2y = d[o + C_T2 + 1], t2z = d[o + C_T2 + 2];
        const dvx = vBx - vAx, dvy = vBy - vAy, dvz = vBz - vAz;
        const vt1 = t1x * dvx + t1y * dvy + t1z * dvz
          + wBx * d[o + C_RBT1] + wBy * d[o + C_RBT1 + 1] + wBz * d[o + C_RBT1 + 2]
          - wAx * d[o + C_RAT1] - wAy * d[o + C_RAT1 + 1] - wAz * d[o + C_RAT1 + 2];
        const vt2 = t2x * dvx + t2y * dvy + t2z * dvz
          + wBx * d[o + C_RBT2] + wBy * d[o + C_RBT2 + 1] + wBz * d[o + C_RBT2 + 2]
          - wAx * d[o + C_RAT2] - wAy * d[o + C_RAT2 + 1] - wAz * d[o + C_RAT2 + 2];
        const l1 = d[o + C_LT1], l2 = d[o + C_LT2];
        let n1 = l1 - (d[o + C_KT] * vt1 + d[o + C_KT + 1] * vt2);
        let n2 = l2 - (d[o + C_KT + 1] * vt1 + d[o + C_KT + 2] * vt2);
        const maxF = mu * total;
        const ll = n1 * n1 + n2 * n2;
        if (ll > maxF * maxF) {
          const sc = ll > 0 ? maxF / Math.sqrt(ll) : 0;
          n1 *= sc; n2 *= sc;
        }
        const d1 = n1 - l1, d2 = n2 - l2;
        d[o + C_LT1] = n1; d[o + C_LT2] = n2;
        vAx -= d[o + C_MAT1] * d1 + d[o + C_MAT2] * d2; vAy -= d[o + C_MAT1 + 1] * d1 + d[o + C_MAT2 + 1] * d2; vAz -= d[o + C_MAT1 + 2] * d1 + d[o + C_MAT2 + 2] * d2;
        wAx -= d[o + C_IAT1R] * d1 + d[o + C_IAT2R] * d2; wAy -= d[o + C_IAT1R + 1] * d1 + d[o + C_IAT2R + 1] * d2; wAz -= d[o + C_IAT1R + 2] * d1 + d[o + C_IAT2R + 2] * d2;
        vBx += d[o + C_MBT1] * d1 + d[o + C_MBT2] * d2; vBy += d[o + C_MBT1 + 1] * d1 + d[o + C_MBT2 + 1] * d2; vBz += d[o + C_MBT1 + 2] * d1 + d[o + C_MBT2 + 2] * d2;
        wBx += d[o + C_IBT1R] * d1 + d[o + C_IBT2R] * d2; wBy += d[o + C_IBT1R + 1] * d1 + d[o + C_IBT2R + 1] * d2; wBz += d[o + C_IBT1R + 2] * d1 + d[o + C_IBT2R + 2] * d2;
      }
      // Twist friction.
      {
        const vtw = nx * (wBx - wAx) + ny * (wBy - wAy) + nz * (wBz - wAz);
        const l = d[o + C_LTW];
        const lim = mu * armTotal + d[o + C_SPIN] * total;
        let nl = l - d[o + C_TMASS] * vtw;
        if (nl > lim) nl = lim; else if (nl < -lim) nl = -lim;
        const dl = nl - l;
        d[o + C_LTW] = nl;
        wAx -= d[o + C_IAN] * dl; wAy -= d[o + C_IAN + 1] * dl; wAz -= d[o + C_IAN + 2] * dl;
        wBx += d[o + C_IBN] * dl; wBy += d[o + C_IBN + 1] * dl; wBz += d[o + C_IBN + 2] * dl;
      }
      const roll = d[o + C_ROLL];
      if (roll > 0) {
        const t1x = d[o + C_T1], t1y = d[o + C_T1 + 1], t1z = d[o + C_T1 + 2];
        const t2x = d[o + C_T2], t2y = d[o + C_T2 + 1], t2z = d[o + C_T2 + 2];
        const dwx = wBx - wAx, dwy = wBy - wAy, dwz = wBz - wAz;
        const v1 = t1x * dwx + t1y * dwy + t1z * dwz, v2 = t2x * dwx + t2y * dwy + t2z * dwz;
        const l1 = d[o + C_LR1], l2 = d[o + C_LR2];
        let n1 = l1 - (d[o + C_KR] * v1 + d[o + C_KR + 1] * v2);
        let n2 = l2 - (d[o + C_KR + 1] * v1 + d[o + C_KR + 2] * v2);
        const maxR = roll * total;
        const ll = n1 * n1 + n2 * n2;
        if (ll > maxR * maxR) { const sc = ll > 0 ? maxR / Math.sqrt(ll) : 0; n1 *= sc; n2 *= sc; }
        const d1 = n1 - l1, d2 = n2 - l2;
        d[o + C_LR1] = n1; d[o + C_LR2] = n2;
        wAx -= d[o + C_IAT1] * d1 + d[o + C_IAT2] * d2; wAy -= d[o + C_IAT1 + 1] * d1 + d[o + C_IAT2 + 1] * d2; wAz -= d[o + C_IAT1 + 2] * d1 + d[o + C_IAT2 + 2] * d2;
        wBx += d[o + C_IBT1] * d1 + d[o + C_IBT2] * d2; wBy += d[o + C_IBT1 + 1] * d1 + d[o + C_IBT2 + 1] * d2; wBz += d[o + C_IBT1 + 2] * d1 + d[o + C_IBT2 + 2] * d2;
      }
      // Largest velocity change this constraint caused at its contact region.
      const rm = d[o + C_RMAX];
      let ca = Math.abs(vAx - v0Ax) + Math.abs(vAy - v0Ay) + Math.abs(vAz - v0Az) + rm * (Math.abs(wAx - w0Ax) + Math.abs(wAy - w0Ay) + Math.abs(wAz - w0Az));
      let cb = Math.abs(vBx - v0Bx) + Math.abs(vBy - v0By) + Math.abs(vBz - v0Bz) + rm * (Math.abs(wBx - w0Bx) + Math.abs(wBy - w0By) + Math.abs(wBz - w0Bz));
      if (ca > maxDv) maxDv = ca;
      if (cb > maxDv) maxDv = cb;
      if (changed !== null) { if (ca > tol) changed[iA] = 1; if (cb > tol) changed[iB] = 1; }
      void ca; void cb;
      vel[6 * iA] = vAx; vel[6 * iA + 1] = vAy; vel[6 * iA + 2] = vAz; vel[6 * iA + 3] = wAx; vel[6 * iA + 4] = wAy; vel[6 * iA + 5] = wAz;
      vel[6 * iB] = vBx; vel[6 * iB + 1] = vBy; vel[6 * iB + 2] = vBz; vel[6 * iB + 3] = wBx; vel[6 * iB + 4] = wBy; vel[6 * iB + 5] = wBz;
    }
    this.visited = visited;
    this.work[COUNT_VISITS] += visited;
    this.work[COUNT_PASSES]++;
    this.res[0] = maxDv;
  }

  /**
   * Nonlinear Gauss–Seidel position projection: pushes
   * penetrating points apart by moving the bodies directly, without adding
   * velocity. Corrections go into the step displacement (so later rows see
   * them) and into `corr` for applying to the poses afterwards.
   */
  positionSolve(B: BodyStore, corr: Float64Array): void {
    const d = this.data, idx = this.idx, delta = B.delta, P = this.prm;
    const slop = P[P_SLOP], beta = P[P_BETA], maxCorrection = P[P_MAXCORR];
    let worst = 0;
    for (let c = 0; c < this.count; c++) {
      const o = c * CS;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const count = d[o + C_COUNT];
      const dpn = nx * (delta[6 * iB] - delta[6 * iA]) + ny * (delta[6 * iB + 1] - delta[6 * iA + 1]) + nz * (delta[6 * iB + 2] - delta[6 * iA + 2]);
      const dAx = delta[6 * iA + 3], dAy = delta[6 * iA + 4], dAz = delta[6 * iA + 5];
      const dBx = delta[6 * iB + 3], dBy = delta[6 * iB + 4], dBz = delta[6 * iB + 5];
      // Target change of separation per point; solved as a block through K so
      // the push does not tilt the bodies depending on point order.
      let any = false;
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const s = d[q + Q_SEP] + dpn
          + dBx * d[q + Q_RNB] + dBy * d[q + Q_RNB + 1] + dBz * d[q + Q_RNB + 2]
          - dAx * d[q + Q_RNA] - dAy * d[q + Q_RNA + 1] - dAz * d[q + Q_RNA + 2];
        VN[j] = s;
        // Required change of separation: push penetrating points out by a
        // fraction of the error; points with a gap may close up to that gap.
        let C = s + slop;
        if (C < 0) {
          any = true;
          if (-C > worst) worst = -C;
          C *= beta;
          if (C < -maxCorrection) C = -maxCorrection;
        }
        BI[j] = -C;
        DL[j] = 0;
      }
      if (!any) continue;
      // Projected GS on Δs = K·P ≥ target (P ≥ 0 per point).
      const sweeps = count === 1 ? 1 : this.sweeps;
      for (let it = 0; it < sweeps; it++) {
        for (let j = 0; j < count; j++) {
          const q = o + C_POINTS + j * CPS;
          let ds = 0;
          for (let k = 0; k < count; k++) ds += d[o + C_K + 4 * j + k] * DL[k];
          const need = BI[j] - ds;
          let np = DL[j] + need * d[q + Q_MASS];
          if (np < 0) np = 0;
          DL[j] = np;
        }
      }
      let pax = 0, pay = 0, paz = 0, pbx = 0, pby = 0, pbz = 0, rax = 0, ray = 0, raz = 0, rbx = 0, rby = 0, rbz = 0;
      for (let j = 0; j < count; j++) {
        const P = DL[j];
        if (P === 0) continue;
        const q = o + C_POINTS + j * CPS;
        pax += d[o + C_MAN] * P; pay += d[o + C_MAN + 1] * P; paz += d[o + C_MAN + 2] * P;
        pbx += d[o + C_MBN] * P; pby += d[o + C_MBN + 1] * P; pbz += d[o + C_MBN + 2] * P;
        rax += d[q + Q_IARNA] * P; ray += d[q + Q_IARNA + 1] * P; raz += d[q + Q_IARNA + 2] * P;
        rbx += d[q + Q_IBRNB] * P; rby += d[q + Q_IBRNB + 1] * P; rbz += d[q + Q_IBRNB + 2] * P;
      }
      delta[6 * iA] -= pax; delta[6 * iA + 1] -= pay; delta[6 * iA + 2] -= paz;
      delta[6 * iA + 3] -= rax; delta[6 * iA + 4] -= ray; delta[6 * iA + 5] -= raz;
      delta[6 * iB] += pbx; delta[6 * iB + 1] += pby; delta[6 * iB + 2] += pbz;
      delta[6 * iB + 3] += rbx; delta[6 * iB + 4] += rby; delta[6 * iB + 5] += rbz;
      corr[6 * iA] -= pax; corr[6 * iA + 1] -= pay; corr[6 * iA + 2] -= paz;
      corr[6 * iA + 3] -= rax; corr[6 * iA + 4] -= ray; corr[6 * iA + 5] -= raz;
      corr[6 * iB] += pbx; corr[6 * iB + 1] += pby; corr[6 * iB + 2] += pbz;
      corr[6 * iB + 3] += rbx; corr[6 * iB + 4] += rby; corr[6 * iB + 5] += rbz;
    }
    this.res[0] = worst;
  }

  /** Per body: set when a biased pass pushed one of its contacts out (owned by the world). */
  pushMark: Uint8Array = new Uint8Array(0);
  /** Body masses (0 for static), owned by the world. */
  massOf: Float64Array = new Float64Array(0);
  /** Constraint indices in support order (lowest supporting contacts first). */
  shockOrder = new Int32Array(0);
  /** Per constraint: 1 when body A supports body B, −1 when B supports A, 0 when not a support. */
  shockDir = new Int8Array(0);
  shockCount = 0;
  /** Support constraints the last support pass pushed, in support order (unsupport walks them back). */
  private supported = new Int32Array(0);
  private supportedCount = 0;

  /**
   * Orders the constraints for the support pass: contacts whose normal points
   * up (against gravity, within ~60°) between a body nearer the ground (lower
   * support level) and one further away, sorted by the lower body's level.
   * `level` is 0 for immovable bodies and −1 for bodies not resting on one;
   * the up direction comes from prm[P_UPX..P_UPZ].
   */
  buildSupportOrder(level: Int32Array, maxLevel: number, bucket: Int32Array, thickness: Float64Array): void {
    const n = this.count, d = this.data, idx = this.idx, P = this.prm;
    const ux = P[P_UPX], uy = P[P_UPY], uz = P[P_UPZ];
    if (this.shockOrder.length < this.capacity) { this.shockOrder = new Int32Array(this.capacity); this.shockDir = new Int8Array(this.capacity); this.supported = new Int32Array(this.capacity); }
    const order = this.shockOrder, dir = this.shockDir;
    // Counting sort by level (bucket has maxLevel + 2 slots).
    bucket.fill(0, 0, maxLevel + 2);
    for (let c = 0; c < n; c++) {
      dir[c] = 0;
      const ia = idx[3 * c], ib = idx[3 * c + 1];
      const la = level[ia], lb = level[ib];
      if (la < 0 || lb < 0 || la === lb) continue;
      const o = c * CS;
      // Deeply overlapping pairs are being pushed apart; supporting them would
      // hand the push on to the bodies above as real velocity.
      let minSep = 0;
      for (let j = 0; j < d[o + C_COUNT]; j++) { const sj = d[o + C_POINTS + j * CPS + Q_SEP]; if (sj < minSep) minSep = sj; }
      const ta = thickness[ia], tb = thickness[ib];
      if (minSep < -0.1 * (ta < tb ? ta : tb)) continue;
      // The lower body is treated as immovable: only valid when it is not the
      // lighter one (a heavy body on a light one is left to the coupled passes).
      const ma = this.massOf[ia], mb = this.massOf[ib];
      if (la < lb ? mb > ma * 1.5 && ma > 0 : ma > mb * 1.5 && mb > 0) continue;
      const un = d[o + C_N] * ux + d[o + C_N + 1] * uy + d[o + C_N + 2] * uz;
      if (la < lb && un > 0.5) { dir[c] = 1; bucket[la + 1]++; }
      else if (lb < la && un < -0.5) { dir[c] = -1; bucket[lb + 1]++; }
    }
    for (let l = 1; l <= maxLevel + 1; l++) bucket[l] += bucket[l - 1];
    let total = 0;
    for (let c = 0; c < n; c++) {
      if (dir[c] === 0) continue;
      const l = dir[c] > 0 ? level[idx[3 * c]] : level[idx[3 * c + 1]];
      order[bucket[l]++] = c;
      total++;
    }
    this.shockCount = total;
  }

  /**
   * Support (shock propagation) pass: walking up from the ground, each
   * supporting contact stops whatever approach velocity remains at its points
   * by pushing only the upper body, as if the body below were immovable. A
   * rigid stack then cannot sink however tall it is or however light its
   * upper bodies are. The impulses are added to the accumulated ones, so the
   * next substep warm-starts with them on both bodies.
   */
  supportPass(B: BodyStore, undo: boolean): void {
    const d = this.data, idx = this.idx, vel = B.vel, delta = B.delta, P = this.prm;
    const invH = P[P_INVH];
    const order = this.shockOrder, dirs = this.shockDir;
    if (undo) { this.unsupport(B); return; }
    // The biased passes just run left each point's separation in Q_S (same displacement).
    const stamp = 2 * this.stage + 1;
    const supported = this.supported;
    let ns = 0;
    for (let si = 0; si < this.shockCount; si++) {
      const c = order[si];
      const o = c * CS;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      const upperIsB = dirs[c] > 0;
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const count = d[o + C_COUNT];
      if (d[o + C_STAGE] !== stamp) this.stageValues(c, delta, true);
      const vAx = vel[6 * iA], vAy = vel[6 * iA + 1], vAz = vel[6 * iA + 2], wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5];
      const vBx = vel[6 * iB], vBy = vel[6 * iB + 1], vBz = vel[6 * iB + 2], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      const vlin = nx * (vBx - vAx) + ny * (vBy - vAy) + nz * (vBz - vAz);
      // Does any point still approach faster than its gap allows? (Most do
      // not; only those constraints are filled in and solved below.)
      let need = false;
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const s = d[q + Q_S];
        const vn = vlin + wBx * d[q + Q_RNB] + wBy * d[q + Q_RNB + 1] + wBz * d[q + Q_RNB + 2] - wAx * d[q + Q_RNA] - wAy * d[q + Q_RNA + 1] - wAz * d[q + Q_RNA + 2];
        // Allowed closing speed: the gap over the substep; none once touching.
        const target = s > 0 ? -s * invH : 0;
        if (vn < target) { need = true; break; }
      }
      if (!need) continue;
      supported[ns++] = c;
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const s = d[q + Q_S];
        const vn = vlin + wBx * d[q + Q_RNB] + wBy * d[q + Q_RNB + 1] + wBz * d[q + Q_RNB + 2] - wAx * d[q + Q_RNA] - wAy * d[q + Q_RNA + 1] - wAz * d[q + Q_RNA + 2];
        BI[j] = s > 0 ? -s * invH : 0; VN[j] = vn; DL[j] = 0;
        d[q + Q_LS] = 0;
      }
      // Effective masses with only the upper body free.
      let lin: number;
      if (upperIsB) lin = nx * d[o + C_MBN] + ny * d[o + C_MBN + 1] + nz * d[o + C_MBN + 2];
      else lin = nx * d[o + C_MAN] + ny * d[o + C_MAN + 1] + nz * d[o + C_MAN + 2];
      const R = upperIsB ? Q_RNB : Q_RNA, IR = upperIsB ? Q_IBRNB : Q_IARNA;
      for (let i = 0; i < count; i++) {
        const qi = o + C_POINTS + i * CPS;
        for (let j = 0; j < count; j++) {
          const qj = o + C_POINTS + j * CPS;
          KU[4 * i + j] = lin + d[qi + R] * d[qj + IR] + d[qi + R + 1] * d[qj + IR + 1] + d[qi + R + 2] * d[qj + IR + 2];
        }
      }
      const sweeps = count === 1 ? 1 : this.sweeps;
      for (let it = 0; it < sweeps; it++) {
        for (let j = 0; j < count; j++) {
          const kjj = KU[5 * j];
          if (!(kjj > 0)) continue;
          // Only add impulse (never pull): Δλ ≥ 0 in total.
          let nl = DL[j] + (BI[j] - VN[j]) / kjj;
          if (nl < 0) nl = 0;
          const dl = nl - DL[j];
          if (dl === 0) continue;
          DL[j] = nl;
          for (let k = 0; k < count; k++) VN[k] += KU[4 * j + k] * dl;
        }
      }
      let px = 0, py = 0, pz = 0, ax = 0, ay = 0, az = 0;
      const lv = upperIsB ? C_MBN : C_MAN;
      for (let j = 0; j < count; j++) {
        const dl = DL[j];
        if (dl === 0) continue;
        const q = o + C_POINTS + j * CPS;
        d[q + Q_L] += dl;
        d[q + Q_LS] = dl;
        px += d[o + lv] * dl; py += d[o + lv + 1] * dl; pz += d[o + lv + 2] * dl;
        ax += d[q + IR] * dl; ay += d[q + IR + 1] * dl; az += d[q + IR + 2] * dl;
      }
      if (upperIsB) {
        vel[6 * iB] = vBx + px; vel[6 * iB + 1] = vBy + py; vel[6 * iB + 2] = vBz + pz;
        vel[6 * iB + 3] = wBx + ax; vel[6 * iB + 4] = wBy + ay; vel[6 * iB + 5] = wBz + az;
      } else {
        vel[6 * iA] = vAx - px; vel[6 * iA + 1] = vAy - py; vel[6 * iA + 2] = vAz - pz;
        vel[6 * iA + 3] = wAx - ax; vel[6 * iA + 4] = wAy - ay; vel[6 * iA + 5] = wAz - az;
      }
    }
    this.supportedCount = ns;
  }

  /**
   * After the relax passes: where a supporting contact now separates, takes
   * back (from the upper body only) the impulse the support pass gave it this
   * substep. Without this, support given against a push that the relax pass
   * then removed would stay behind as upward velocity.
   */
  private unsupport(B: BodyStore): void {
    const d = this.data, idx = this.idx, vel = B.vel;
    const dirs = this.shockDir, supported = this.supported;
    // Only constraints the support pass pushed can hold support impulse (Q_LS).
    for (let si = this.supportedCount - 1; si >= 0; si--) {
      const c = supported[si];
      const o = c * CS;
      const count = d[o + C_COUNT];
      let any = false;
      for (let j = 0; j < count; j++) if (d[o + C_POINTS + j * CPS + Q_LS] > 0) { any = true; break; }
      if (!any) continue;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      const upperIsB = dirs[c] > 0;
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const iu = upperIsB ? iB : iA;
      const lv = upperIsB ? C_MBN : C_MAN;
      const R = upperIsB ? Q_RNB : Q_RNA, IR = upperIsB ? Q_IBRNB : Q_IARNA;
      const sg = upperIsB ? 1 : -1;
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const ls = d[q + Q_LS];
        if (!(ls > 0)) continue;
        const vn = nx * (vel[6 * iB] - vel[6 * iA]) + ny * (vel[6 * iB + 1] - vel[6 * iA + 1]) + nz * (vel[6 * iB + 2] - vel[6 * iA + 2])
          + vel[6 * iB + 3] * d[q + Q_RNB] + vel[6 * iB + 4] * d[q + Q_RNB + 1] + vel[6 * iB + 5] * d[q + Q_RNB + 2]
          - vel[6 * iA + 3] * d[q + Q_RNA] - vel[6 * iA + 4] * d[q + Q_RNA + 1] - vel[6 * iA + 5] * d[q + Q_RNA + 2];
        if (!(vn > 0)) continue;
        const k = nx * d[o + lv] + ny * d[o + lv + 1] + nz * d[o + lv + 2]
          + d[q + R] * d[q + IR] + d[q + R + 1] * d[q + IR + 1] + d[q + R + 2] * d[q + IR + 2];
        if (!(k > 0)) continue;
        let dl = vn / k;
        if (dl > ls) dl = ls;
        d[q + Q_LS] = ls - dl;
        d[q + Q_L] -= dl;
        if (d[q + Q_L] < 0) d[q + Q_L] = 0;
        const o6 = 6 * iu;
        vel[o6] -= sg * d[o + lv] * dl; vel[o6 + 1] -= sg * d[o + lv + 1] * dl; vel[o6 + 2] -= sg * d[o + lv + 2] * dl;
        vel[o6 + 3] -= sg * d[q + IR] * dl; vel[o6 + 4] -= sg * d[q + IR + 1] * dl; vel[o6 + 5] -= sg * d[q + IR + 2] * dl;
      }
    }
  }

  /** Adds the substep's final impulses to the per-step totals reported in events. */
  accumulateTotals(): void {
    const d = this.data;
    for (let c = 0; c < this.count; c++) {
      const o = c * CS, count = d[o + C_COUNT];
      for (let j = 0; j < count; j++) { const q = o + C_POINTS + j * CPS; d[q + Q_TOTAL] += d[q + Q_L]; }
    }
  }

  /** Bounce: drives the normal velocity to −e·(approach speed) where an impact happened. */
  restitution(B: BodyStore): void {
    const d = this.data, idx = this.idx, vel = B.vel, threshold = this.prm[P_REST_THRESHOLD];
    for (let c = 0; c < this.count; c++) {
      const o = c * CS;
      const e = d[o + C_REST];
      if (e === 0) continue;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      let vAx = vel[6 * iA], vAy = vel[6 * iA + 1], vAz = vel[6 * iA + 2], wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5];
      let vBx = vel[6 * iB], vBy = vel[6 * iB + 1], vBz = vel[6 * iB + 2], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const count = d[o + C_COUNT];
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const rv = d[q + Q_RELV];
        if (rv > -threshold || d[q + Q_MAXL] === 0) continue;
        const rnax = d[q + Q_RNA], rnay = d[q + Q_RNA + 1], rnaz = d[q + Q_RNA + 2];
        const rnbx = d[q + Q_RNB], rnby = d[q + Q_RNB + 1], rnbz = d[q + Q_RNB + 2];
        const vn = nx * (vBx - vAx) + ny * (vBy - vAy) + nz * (vBz - vAz)
          + wBx * rnbx + wBy * rnby + wBz * rnbz - wAx * rnax - wAy * rnay - wAz * rnaz;
        const l = d[q + Q_L];
        let nl = l - d[q + Q_MASS] * (vn + e * rv);
        if (nl < 0) nl = 0;
        const dl = nl - l;
        d[q + Q_L] = nl;
        d[q + Q_TOTAL] += dl;
        if (dl > d[q + Q_MAXL]) d[q + Q_MAXL] = dl;
        vAx -= d[o + C_MAN] * dl; vAy -= d[o + C_MAN + 1] * dl; vAz -= d[o + C_MAN + 2] * dl;
        wAx -= d[q + Q_IARNA] * dl; wAy -= d[q + Q_IARNA + 1] * dl; wAz -= d[q + Q_IARNA + 2] * dl;
        vBx += d[o + C_MBN] * dl; vBy += d[o + C_MBN + 1] * dl; vBz += d[o + C_MBN + 2] * dl;
        wBx += d[q + Q_IBRNB] * dl; wBy += d[q + Q_IBRNB + 1] * dl; wBz += d[q + Q_IBRNB + 2] * dl;
      }
      vel[6 * iA] = vAx; vel[6 * iA + 1] = vAy; vel[6 * iA + 2] = vAz; vel[6 * iA + 3] = wAx; vel[6 * iA + 4] = wAy; vel[6 * iA + 5] = wAz;
      vel[6 * iB] = vBx; vel[6 * iB + 1] = vBy; vel[6 * iB + 2] = vBz; vel[6 * iB + 3] = wBx; vel[6 * iB + 4] = wBy; vel[6 * iB + 5] = wBz;
    }
  }

  /**
   * Approach speed for restitution, once per substep after gravity and before
   * warm starting: the fastest closing speed met at a point that is (about to
   * be) in contact during the step. Read from the bodies' velocities between
   * substeps, not inside the passes: there a warm start or a neighbour's
   * impulse moves a light body by metres per second for a moment, and a
   * resting pile would bounce (in a settled pile of 200 discs, 20 to 60
   * points per step crossed the 0.2 m/s threshold at up to 3 m/s).
   */
  trackApproach(B: BodyStore): void {
    const d = this.data, idx = this.idx, vel = B.vel, delta = B.delta, hSub = this.prm[P_H];
    for (let c = 0; c < this.count; c++) {
      const o = c * CS;
      const iA = idx[3 * c], iB = idx[3 * c + 1];
      const nx = d[o + C_N], ny = d[o + C_N + 1], nz = d[o + C_N + 2];
      const lin = nx * (vel[6 * iB] - vel[6 * iA]) + ny * (vel[6 * iB + 1] - vel[6 * iA + 1]) + nz * (vel[6 * iB + 2] - vel[6 * iA + 2]);
      const dpn = nx * (delta[6 * iB] - delta[6 * iA]) + ny * (delta[6 * iB + 1] - delta[6 * iA + 1]) + nz * (delta[6 * iB + 2] - delta[6 * iA + 2]);
      const wAx = vel[6 * iA + 3], wAy = vel[6 * iA + 4], wAz = vel[6 * iA + 5], wBx = vel[6 * iB + 3], wBy = vel[6 * iB + 4], wBz = vel[6 * iB + 5];
      const dAx = delta[6 * iA + 3], dAy = delta[6 * iA + 4], dAz = delta[6 * iA + 5], dBx = delta[6 * iB + 3], dBy = delta[6 * iB + 4], dBz = delta[6 * iB + 5];
      const count = d[o + C_COUNT];
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS;
        const rbx = d[q + Q_RNB], rby = d[q + Q_RNB + 1], rbz = d[q + Q_RNB + 2], rax = d[q + Q_RNA], ray = d[q + Q_RNA + 1], raz = d[q + Q_RNA + 2];
        const vn = lin + wBx * rbx + wBy * rby + wBz * rbz - wAx * rax - wAy * ray - wAz * raz;
        if (!(vn < d[q + Q_RELV])) continue;
        const s = d[q + Q_SEP] + dpn + dBx * rbx + dBy * rby + dBz * rbz - dAx * rax - dAy * ray - dAz * raz;
        if (s + vn * hSub <= 0) d[q + Q_RELV] = vn;
      }
    }
  }

  /** Writes impulses back into the manifolds for warm starting and events. */
  store(K: ContactStore): void {
    const d = this.data, idx = this.idx, M = K.mdata;
    for (let c = 0; c < this.count; c++) {
      const o = c * CS, mo = idx[3 * c + 2] * MS;
      const count = d[o + C_COUNT];
      for (let j = 0; j < count; j++) {
        const q = o + C_POINTS + j * CPS, p = mo + M_POINTS + j * PS;
        M[p + P_IMPULSE] = d[q + Q_L];
        M[p + P_TOTAL] = d[q + Q_TOTAL];
        M[p + P_SPEED] = -d[q + Q_RELV];
      }
      const l1 = d[o + C_LT1], l2 = d[o + C_LT2];
      M[mo + M_FX] = l1 * d[o + C_T1] + l2 * d[o + C_T2];
      M[mo + M_FX + 1] = l1 * d[o + C_T1 + 1] + l2 * d[o + C_T2 + 1];
      M[mo + M_FX + 2] = l1 * d[o + C_T1 + 2] + l2 * d[o + C_T2 + 2];
      M[mo + M_TWIST] = d[o + C_LTW];
      const r1 = d[o + C_LR1], r2 = d[o + C_LR2];
      M[mo + M_RX] = r1 * d[o + C_T1] + r2 * d[o + C_T2];
      M[mo + M_RX + 1] = r1 * d[o + C_T1 + 1] + r2 * d[o + C_T2 + 1];
      M[mo + M_RX + 2] = r1 * d[o + C_T1 + 2] + r2 * d[o + C_T2 + 2];
    }
  }
}
