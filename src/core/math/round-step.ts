// Rounding to quantisation steps, shared by the asset packer (src/asset/pack-format.ts quantizePositionUnorm16) and the
// renderer's vertex encoder (src/render/vertex-layout.ts), so both give coincident vertices one code.
//
// Deterministic (tools/check-architecture.ts DETERMINISTIC, as pack-format.ts is): only × and ÷, which IEEE 754
// rounds correctly, and Math.round, which ECMA-262 specifies exactly, so the Node packer and every browser's encoder
// agree bit for bit.

/**
 * Rounds `x` (in steps) to the nearest step, as Math.round does, except that a value within a rounding error of a half
 * step (|x − (k + ½)| below 5e-10 step) rounds as the half step does, up. A generator's seam column computed at the full
 * turn lands about 1e-17 from the first column (sin 2π is not 0), and the middle of a symmetric box is a half step:
 * with plain rounding the two columns took neighbouring codes, a crack that a shadow caster drawing only its front faces
 * lets light through.
 */
export function roundStep(x: number): number {
  return Math.round(Math.round(x * 1e9) / 1e9);
}
