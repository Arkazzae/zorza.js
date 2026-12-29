// Spatial audio maths and the listener.
//
// Conventions follow the engine (ARCHITECTURE §2): right-handed, +Y up,
// −Z forward, metres. Web Audio uses the same frame, so camera vectors go to
// the AudioListener unchanged.
//
// The formulas below are the Web Audio specification's (PannerNode distance
// models, sound cones, equal-power azimuth). They serve three purposes: the
// cheap 'stereo' mode (a StereoPannerNode and a gain instead of a PannerNode),
// audibility estimates for virtualisation and stealing, and tests.

import type { DistanceModel } from './types.ts';

export const MODEL_LINEAR = 0;
export const MODEL_INVERSE = 1;
export const MODEL_EXPONENTIAL = 2;

export function distanceModelIndex(m: DistanceModel | undefined): number {
  return m === 'linear' ? MODEL_LINEAR : m === 'exponential' ? MODEL_EXPONENTIAL : MODEL_INVERSE;
}

export function distanceGain(model: number, d: number, ref: number, max: number, rolloff: number): number {
  if (model === MODEL_LINEAR) {
    const dd = d < ref ? ref : d > max ? max : d;
    const r = rolloff > 1 ? 1 : rolloff < 0 ? 0 : rolloff;
    return max > ref ? 1 - (r * (dd - ref)) / (max - ref) : 1;
  }
  const dd = d < ref ? ref : d;
  if (ref <= 0) return 1;
  if (model === MODEL_EXPONENTIAL) return Math.pow(dd / ref, -rolloff);
  return ref / (ref + rolloff * (dd - ref));
}

/** What coneAt() reads of a source, and where it writes: a voice, as far as its cone goes. */
export interface ConeSource {
  x: number; y: number; z: number;
  ox: number; oy: number; oz: number;
  coneInner: number; coneOuter: number; coneOuterGain: number;
  coneFactor: number;
}

/**
 * Writes s.coneFactor, the cone gain (spec) of a source heard at `l`. Angles in degrees. Objects in and a field out:
 * fifteen fractions passed to a call V8 does not inline would be boxed for each listener and frame.
 */
export function coneAt(s: ConeSource, l: Float64Array): void {
  const ox = s.ox, oy = s.oy, oz = s.oz, inner = s.coneInner, outer = s.coneOuter, outerGain = s.coneOuterGain;
  s.coneFactor = 1;
  const ol = Math.sqrt(ox * ox + oy * oy + oz * oz);
  if (ol === 0 || (inner >= 360 && outer >= 360)) return;
  let dx = l[0]! - s.x, dy = l[1]! - s.y, dz = l[2]! - s.z;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dl === 0) return;
  dx /= dl; dy /= dl; dz /= dl;
  const c = (dx * ox + dy * oy + dz * oz) / ol;
  const angle = (Math.acos(c < -1 ? -1 : c > 1 ? 1 : c) * 180) / Math.PI;
  const absInner = Math.abs(inner) / 2, absOuter = Math.abs(outer) / 2;
  if (angle <= absInner) return;
  if (angle >= absOuter) { s.coneFactor = outerGain; return; }
  const x = (angle - absInner) / (absOuter - absInner);
  s.coneFactor = (1 - x) + outerGain * x;
}

/** coneAt() with plain numbers: source at (sx,sy,sz) with orientation (ox,oy,oz), listener at (lx,ly,lz). */
export function coneGain(sx: number, sy: number, sz: number, ox: number, oy: number, oz: number,
  lx: number, ly: number, lz: number, inner: number, outer: number, outerGain: number): number {
  const s = { x: sx, y: sy, z: sz, ox, oy, oz, coneInner: inner, coneOuter: outer, coneOuterGain: outerGain, coneFactor: 1 };
  coneAt(s, Float64Array.of(lx, ly, lz));
  return s.coneFactor;
}

/** One event per param at `t`: earlier writes at the same (frozen) time are replaced. */
export function setAt(param: AudioParam, value: number, t: number): void {
  param.cancelScheduledValues(t);
  param.setValueAtTime(value, t);
}

/** Listener frame, kept orthonormal. */
export class Listener {
  readonly position = new Float64Array(3);
  readonly forward = new Float64Array([0, 0, -1]);
  readonly up = new Float64Array([0, 1, 0]);
  readonly right = new Float64Array([1, 0, 0]);
  /** Bumped on every change, so voices can skip work when nothing moved. */
  version = 0;

  set(px: number, py: number, pz: number, fx: number, fy: number, fz: number, ux: number, uy: number, uz: number): void {
    const p = this.position, f = this.forward, u = this.up, r = this.right;
    p[0] = px; p[1] = py; p[2] = pz;
    let fl = Math.sqrt(fx * fx + fy * fy + fz * fz);
    if (fl === 0) { fx = 0; fy = 0; fz = -1; fl = 1; }
    f[0] = fx / fl; f[1] = fy / fl; f[2] = fz / fl;
    // right = forward × up
    let rx = f[1] * uz - f[2] * uy, ry = f[2] * ux - f[0] * uz, rz = f[0] * uy - f[1] * ux;
    let rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rl < 1e-9) {
      // up parallel to forward: pick any perpendicular
      rx = f[2]; ry = 0; rz = -f[0]; rl = Math.sqrt(rx * rx + rz * rz) || 1;
      if (rl < 1e-9) { rx = 1; ry = 0; rz = 0; rl = 1; }
    }
    r[0] = rx / rl; r[1] = ry / rl; r[2] = rz / rl;
    // up = right × forward
    u[0] = r[1] * f[2] - r[2] * f[1]; u[1] = r[2] * f[0] - r[0] * f[2]; u[2] = r[0] * f[1] - r[1] * f[0];
    this.version++;
  }

  /** From a world-to-view matrix (column-major, as src/scene-contract/camera.ts writes it). */
  setFromView(m: ArrayLike<number>): void {
    // Rows of the rotation part are the camera axes in world space.
    const rx = m[0], ry = m[4], rz = m[8];
    const ux = m[1], uy = m[5], uz = m[9];
    const bx = m[2], by = m[6], bz = m[10];
    const tx = m[12], ty = m[13], tz = m[14];
    // position = −Rᵀ t
    const px = -(rx * tx + ux * ty + bx * tz);
    const py = -(ry * tx + uy * ty + by * tz);
    const pz = -(rz * tx + uz * ty + bz * tz);
    this.set(px, py, pz, -bx, -by, -bz, ux, uy, uz);
  }

  /** Results of locate(): distance to the source and its equal-power pan. */
  lastDistance = 0.5;
  lastPan = 0.5;

  /** Distance from the listener. */
  distance(x: number, y: number, z: number): number {
    this.locate(x, y, z);
    return this.lastDistance;
  }

  /**
   * Equal-power pan in −1..1 that a StereoPannerNode needs to reproduce a
   * PannerNode('equalpower') with a mono input (spec azimuth, folded front/back).
   */
  pan(x: number, y: number, z: number): number {
    this.locate(x, y, z);
    return this.lastPan;
  }

  private readonly point = { x: 0.5, y: 0.5, z: 0.5 };

  /** Writes lastDistance and lastPan for a source at (x, y, z). */
  locate(x: number, y: number, z: number): void {
    const q = this.point;
    q.x = x; q.y = y; q.z = z;
    this.locateAt(q);
  }

  /**
   * locate() for an object with x, y, z: the per-frame form, since doubles
   * passed to a call V8 does not inline are boxed and an object reference is not.
   */
  locateAt(o: { x: number; y: number; z: number }): void {
    const p = this.position, f = this.forward, r = this.right, u = this.up;
    let sx = o.x - p[0], sy = o.y - p[1], sz = o.z - p[2];
    const len = Math.sqrt(sx * sx + sy * sy + sz * sz);
    this.lastDistance = len;
    if (len === 0) { this.lastPan = 0; return; }
    sx /= len; sy /= len; sz /= len;
    const upProj = sx * u[0] + sy * u[1] + sz * u[2];
    let px = sx - upProj * u[0], py = sy - upProj * u[1], pz = sz - upProj * u[2];
    const pl = Math.sqrt(px * px + py * py + pz * pz);
    if (pl < 1e-12) { this.lastPan = 0; return; }
    px /= pl; py /= pl; pz /= pl;
    const cr = px * r[0] + py * r[1] + pz * r[2];
    let azimuth = (Math.acos(cr < -1 ? -1 : cr > 1 ? 1 : cr) * 180) / Math.PI;
    const frontBack = px * f[0] + py * f[1] + pz * f[2];
    if (frontBack < 0) azimuth = 360 - azimuth;
    if (azimuth >= 0 && azimuth <= 270) azimuth = 90 - azimuth; else azimuth = 450 - azimuth;
    if (azimuth < -90) azimuth = -180 - azimuth; else if (azimuth > 90) azimuth = 180 - azimuth;
    this.lastPan = azimuth / 90;
  }

  /** Writes the frame into an AudioListener (AudioParams, or the legacy setters on old Firefox/Safari). */
  apply(l: AudioListener, now: number): void {
    const p = this.position, f = this.forward, u = this.up;
    const anyL = l as AudioListener & { setPosition?: (x: number, y: number, z: number) => void; setOrientation?: (...a: number[]) => void };
    if (l.positionX) {
      // cancel first: while the context is not rendering, currentTime is frozen
      // and repeated sets at the same time would pile up in the timeline.
      setAt(l.positionX, p[0], now); setAt(l.positionY, p[1], now); setAt(l.positionZ, p[2], now);
      setAt(l.forwardX, f[0], now); setAt(l.forwardY, f[1], now); setAt(l.forwardZ, f[2], now);
      setAt(l.upX, u[0], now); setAt(l.upY, u[1], now); setAt(l.upZ, u[2], now);
    } else {
      anyL.setPosition?.(p[0], p[1], p[2]);
      anyL.setOrientation?.(f[0], f[1], f[2], u[0], u[1], u[2]);
    }
  }
}
