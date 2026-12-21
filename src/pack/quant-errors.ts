// What quantizeStreams (asset/vertex-streams.ts) loses, measured by decoding the bytes it wrote. The packer reports
// it and warns about clamped values; a mesh built in code does not read it, so this stays out of the runtime.

import {
  VERTEX_OFFSET_COLOR, VERTEX_OFFSET_NORMAL_TANGENT, VERTEX_OFFSET_POSITION, VERTEX_OFFSET_UV, dequantizeUnorm16,
  octDecodeSnorm16, vertexStrideOf,
} from '../asset/pack-format.ts';
import type { VertexLayoutName } from '../asset/pack-format.ts';
import { UV1_OFFSET, UV1_SCALE } from '../asset/vertex-streams.ts';
import type { QuantRanges, VertexStreams } from '../asset/vertex-streams.ts';

/** Largest quantisation errors seen. */
export interface QuantErrors {
  /** Max per-axis position error, metres. */
  position: number;
  /** Max normal angle error, degrees. */
  normalDeg: number;
  /** Max tangent angle error, degrees. */
  tangentDeg: number;
  /** Max per-component uv0 error, UV units. */
  uv0: number;
  /** The same per axis, [u, v]: a texture tiled along one axis multiplies only that one. */
  uv0Axis: [number, number];
  /** Max per-component uv1 error, UV units (includes clamping to [0, 1]). */
  uv1: number;
  /** uv1 components outside [0, 1], clamped. */
  uv1Clamped: number;
  /** Max per-channel COLOR_0 error after 8-bit quantisation, linear units (includes clamping to [0, 1]). */
  color: number;
  /** COLOR_0 components outside [0, 1], clamped. */
  colorClamped: number;
}

export function emptyErrors(): QuantErrors {
  return { position: 0, normalDeg: 0, tangentDeg: 0, uv0: 0, uv0Axis: [0, 0], uv1: 0, uv1Clamped: 0, color: 0, colorClamped: 0 };
}

const DEG = 180 / Math.PI;

function angleDeg(ax: number, ay: number, az: number, b: number[]): number {
  const l = Math.hypot(ax, ay, az);
  if (!(l > 0)) return 0;
  const c = (ax * b[0] + ay * b[1] + az * b[2]) / l;
  return Math.acos(c > 1 ? 1 : c < -1 ? -1 : c) * DEG;
}

/** Adds to `errors` those of `bytes`, which quantizeStreams made of `s` with the same layout, ranges and `colors`. */
export function measureQuantization(
  bytes: Uint8Array, s: VertexStreams, layout: VertexLayoutName, r: QuantRanges, errors: QuantErrors, colors = false,
): void {
  const stride = vertexStrideOf(layout);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = [0, 0, 0];
  const t = s.tangent;
  for (let v = 0; v < s.count; v++) {
    const o = v * stride;
    for (let c = 0; c < 3; c++) {
      const q = dv.getUint16(o + VERTEX_OFFSET_POSITION + c * 2, true);
      const e = Math.abs(dequantizeUnorm16(q, r.positionOffset[c], r.positionScale[c]) - s.position[v * 3 + c]);
      if (e > errors.position) errors.position = e;
    }
    const at = o + VERTEX_OFFSET_NORMAL_TANGENT;
    octDecodeSnorm16(dv.getInt16(at, true), dv.getInt16(at + 2, true), dec);
    const en = angleDeg(s.normal[v * 3], s.normal[v * 3 + 1], s.normal[v * 3 + 2], dec);
    if (en > errors.normalDeg) errors.normalDeg = en;
    if (t) {
      octDecodeSnorm16(dv.getInt16(at + 4, true), dv.getInt16(at + 6, true), dec);
      const et = angleDeg(t[v * 4], t[v * 4 + 1], t[v * 4 + 2], dec);
      if (et > errors.tangentDeg) errors.tangentDeg = et;
    }
    if (s.uv0) {
      for (let c = 0; c < 2; c++) {
        const q = dv.getUint16(o + VERTEX_OFFSET_UV + c * 2, true);
        const e = Math.abs(dequantizeUnorm16(q, r.uv0Offset[c], r.uv0Scale[c]) - s.uv0[v * 2 + c]);
        if (e > errors.uv0) errors.uv0 = e;
        if (e > errors.uv0Axis[c]) errors.uv0Axis[c] = e;
      }
    }
    if (s.uv1 && !colors) {
      for (let c = 0; c < 2; c++) {
        const value = s.uv1[v * 2 + c];
        if (value < 0 || value > 1) errors.uv1Clamped++;
        const q = dv.getUint16(o + VERTEX_OFFSET_UV + 4 + c * 2, true);
        const e = Math.abs(dequantizeUnorm16(q, UV1_OFFSET[c], UV1_SCALE[c]) - value);
        if (e > errors.uv1) errors.uv1 = e;
      }
    }
    if (colors && s.color) {
      for (let c = 0; c < 4; c++) {
        const value = s.color[v * 4 + c];
        if (value < 0 || value > 1) errors.colorClamped++;
        const e = Math.abs(bytes[o + VERTEX_OFFSET_COLOR + c] / 255 - value);
        if (e > errors.color) errors.color = e;
      }
    }
  }
}
